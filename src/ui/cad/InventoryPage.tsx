import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightIcon, ArrowUpRightIcon, CheckIcon, ChevronLeftIcon, PackageIcon, PlusIcon, ShoppingCartIcon, Trash2Icon, TruckIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Input } from "@platform/ui/input.tsx";
import { useUndo } from "@platform/ui/undo.tsx";
import { cn } from "@platform/ui/utils.ts";
import { receivedQuantity } from "../../cad/print/bom/listings";
import type { ShoppingItem, ShoppingSummary } from "../../cad/print/bom/types";
import { formatLinePrice, formatUsd } from "../../cad/print/cost";
import { amountOf, amountText, amountWords, byKind, type Stock } from "../../cad/print/inventory/stock";
import { brand } from "../../shared/built";
import { answered, getJson, sendJson } from "@platform/ui/fetch.ts";
import { LoadedSpools, useLoaded } from "./print/Loaded";
import { PrinterConnections } from "./print/PrinterConnections";

/**
 * The person's inventory on a page of its own (/inventory), the same list for
 * every part: what they have on hand, a heading per kind, each line's name
 * and amount edited in place and saved as the box is left, which the line
 * says, and a line removed brought back with Undo (the kit's). The add form
 * keeps its kind, so a drawer of magnets goes in one after another. Above
 * the shelf, what is loaded in the printer, read from it as the page opens
 * (cad/print/printer.ts `LOADED`), and the switch that has the agent color a part in
 * more than one color with it, kept with the inventory: both only where
 * something reads a printer (print's question, bambu's answer). Made for a phone, as the
 * measuring sheet is.
 */

/** Kinds offered before the person has any of their own. */
const KINDS = ["Magnets", "Filament", "Screws", "Nuts", "Heat-set inserts", "Springs", "Bearings"];

const AMOUNT_HELP = "a count, or leave blank if in stock";

/** How long a line says it was saved. */
const SAVED_MS = 2000;

type Inventory = { items: Stock[]; colorsFromPrinter: boolean; printerLan?: boolean };
type Answer = Partial<Inventory> & { ok: boolean; error?: string };

export default function InventoryPage() {
  const queries = useQueryClient();
  const asked = useQuery({ queryKey: ["inventory"], queryFn: () => getJson<Inventory>("/api/inventory") });
  const shopping = useQuery({ queryKey: ["shopping"], queryFn: () => getJson<ShoppingSummary>("/api/shopping") }).data;
  const items = asked.data?.items;
  const [error, setError] = useState<string | null>(null);
  const [busyItem, setBusyItem] = useState<string | null>(null);
  const [shoppingHash, setShoppingHash] = useState(false);
  const shoppingRef = useRef<HTMLElement>(null);
  const printer = useLoaded();

  useEffect(() => {
    const sync = () => setShoppingHash(window.location.hash === "#shopping");
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    if (shoppingHash && shopping && shopping.items.length > 0) {
      shoppingRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [shoppingHash, shopping?.items.length]);

  const orderItem = async (item: ShoppingItem, projectIds: readonly string[]) => {
    setBusyItem(item.name);
    try {
      const r = await sendJson("/api/shopping", { action: "order", part: item.name, projects: projectIds });
      if (!r.ok) throw new Error("failed");
      setError(null);
      await queries.invalidateQueries({ queryKey: ["shopping"] });
    } catch {
      setError(`Could not mark "${item.name}" as ordered.`);
    } finally {
      setBusyItem(null);
    }
  };

  const receiveItem = async (item: ShoppingItem, count: number, projectIds: readonly string[]) => {
    setBusyItem(item.name);
    try {
      const r = await sendJson("/api/shopping", { action: "receive", part: item.name, count, projects: projectIds });
      if (!r.ok) throw new Error("failed");
      setError(null);
      await Promise.all([
        queries.invalidateQueries({ queryKey: ["inventory"] }),
        queries.invalidateQueries({ queryKey: ["on-hand"] }),
        queries.invalidateQueries({ queryKey: ["shopping"] }),
      ]);
    } catch {
      setError(`Could not receive "${item.name}" into inventory.`);
    } finally {
      setBusyItem(null);
    }
  };

  /** Send a change; the inventory it answers with is the one shown. */
  const send = async (request: Promise<Response>): Promise<boolean> => {
    const answer = await answered<Answer | null>(request, null);
    if (!answer?.ok || !answer.items) {
      setError(answer?.error ?? "The inventory could not be saved: the server did not answer.");
      return false;
    }
    setError(null);
    queries.setQueryData(["inventory"], {
      items: answer.items,
      colorsFromPrinter: answer.colorsFromPrinter,
      ...(answer.printerLan !== undefined ? { printerLan: answer.printerLan } : {}),
    });
    return true;
  };
  const save = (line: { id?: string; kind: string; name: string; amount: string }) => send(sendJson("/api/inventory", line));
  /** Remove a line, with Undo adding it back, at the end of its kind: one tap took it for good. */
  const undo = useUndo();
  const remove = async (s: Stock) => {
    if (await send(fetch(`/api/inventory?id=${encodeURIComponent(s.id)}`, { method: "DELETE" }))) undo.offer(`Removed "${s.name}".`, () => save({ kind: s.kind, name: s.name, amount: amountText(s.amount) }));
  };
  /** The switch as clicked, until the server's answer is the inventory's: it moves at once, and back if the server did not keep it. */
  const [picking, setPicking] = useState<boolean | null>(null);
  const pickColors = async (on: boolean) => {
    setPicking(on);
    await send(sendJson("/api/inventory", { colorsFromPrinter: on }, { method: "PATCH" }));
    setPicking(null);
  };
  /** Explicit opt-in toggle for reading Bambu Studio's local access code and polling the printer over LAN. */
  const [lanPending, setLanPending] = useState<boolean | null>(null);
  const setPrinterLan = async (on: boolean) => {
    setLanPending(on);
    try {
      if (await send(sendJson("/api/inventory", { printerLan: on }, { method: "PATCH" }))) {
        await Promise.all([
          queries.invalidateQueries({ queryKey: ["printer"] }),
          queries.invalidateQueries({ queryKey: ["inventory"] }),
        ]);
      }
    } finally {
      setLanPending(null);
    }
  };

  const kinds = items ? byKind(items) : [];
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col gap-4 bg-background px-4 pt-[max(16px,env(safe-area-inset-top))] pb-4 text-body text-foreground">
      <header className="flex flex-col gap-2">
        <a href={"/"} className="flex items-center gap-1 text-meta text-muted-foreground">
          <ChevronLeftIcon className="size-3.5" /> {brand().name}
        </a>
        <h1 className="flex items-center gap-2 font-medium text-title">
          <PackageIcon className="size-5 text-primary" /> Inventory
        </h1>
        <p className="text-muted-foreground">What you have on hand, for every part. The agent reads it before it sizes a part around something bought or picks a material, and the BOM lists a part named as it is here under Have.</p>
      </header>
      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-meta">
          {error}
        </p>
      )}
      {!printer.none && (
        <section aria-label="Loaded in the printer" className="overflow-hidden rounded-lg border border-border bg-surface-2">
          <h2 className="border-border border-b bg-surface-3/60 px-3 py-1.5 font-medium text-meta text-muted-foreground">Loaded in the printer</h2>
          {printer.optIn && !printer.optIn.enabled && printer.optIn.configPath ? (
            <div className="flex flex-col gap-2 px-3 py-2.5" data-testid="printer-opt-in">
              <p className="text-body text-muted-foreground">
                Found Bambu Studio settings at <code className="break-all font-mono text-foreground text-meta">{printer.optIn.configPath}</code>.
              </p>
              <p className="text-dim text-meta">
                Turning this on reads the local printer access code from that file and checks loaded spools over your LAN (read-only). Nothing is read or scanned until you opt in.
              </p>
              <div>
                <Button size="sm" variant="outline" disabled={lanPending !== null} onClick={() => void setPrinterLan(true)}>
                  {lanPending === true ? "Enabling…" : "Read loaded filament over LAN"}
                </Button>
              </div>
            </div>
          ) : (
            <LoadedSpools {...printer} editable />
          )}
          <PrinterConnections />
          {printer.optIn?.enabled && (
            <label className="flex cursor-pointer items-start gap-2 border-border/70 border-t px-3 py-2">
              <input
                type="checkbox"
                checked={lanPending ?? printer.optIn.enabled}
                disabled={lanPending !== null}
                onChange={(e) => void setPrinterLan(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 cursor-pointer [accent-color:var(--accent)]"
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-body">Read loaded filament over LAN</span>
                <span className="text-dim text-meta">
                  {printer.optIn.configPath ? (
                    <>
                      Reads the local access code from <code className="break-all font-mono">{printer.optIn.configPath}</code> to check loaded spools (read-only). Turn off to stop scanning your LAN.
                    </>
                  ) : (
                    "Reads loaded spools from your Bambu Lab printer over LAN (read-only). Turn off to stop scanning your LAN."
                  )}
                </span>
              </span>
            </label>
          )}
          {asked.data && (
            <label className="flex cursor-pointer items-start gap-2 border-border/70 border-t px-3 py-2">
              <input type="checkbox" checked={picking ?? asked.data.colorsFromPrinter} onChange={(e) => void pickColors(e.target.checked)} className="mt-0.5 size-4 shrink-0 cursor-pointer [accent-color:var(--accent)]" />
              <span className="flex flex-col gap-0.5">
                <span className="text-body">Pick colors from what's loaded in the printer</span>
                <span className="text-dim text-meta">The agent colors a part in more than one color with the loaded slots, unless you name others, and says which slot each color uses.</span>
              </span>
            </label>
          )}
        </section>
      )}
      {shopping && shopping.items.length > 0 && (
        <section
          ref={shoppingRef}
          id="shopping"
          aria-label="Shopping list across projects"
          data-testid="inventory-shopping"
          data-highlighted={shoppingHash || undefined}
          className={cn(
            "overflow-hidden rounded-lg border bg-surface-2 transition-shadow",
            shoppingHash ? "border-primary/60 ring-2 ring-primary/25" : "border-border",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-border border-b bg-surface-3/60 px-3 py-1.5">
            <h2 className="flex items-center gap-1.5 font-medium text-meta text-foreground">
              <ShoppingCartIcon className="size-3.5 text-primary" />
              Shopping list across projects
            </h2>
            <span className="font-mono text-dim text-meta" data-testid="shopping-summary-meta">
              {[
                shopping.toBuyCount > 0 && `${shopping.toBuyCount} to buy`,
                shopping.shippingCount > 0 && `${shopping.shippingCount} shipping`,
                shopping.toSpendUsd > 0 && `Est. to spend ${formatUsd(shopping.toSpendUsd)}${shopping.unpricedToBuyCount > 0 ? "+" : ""}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
          {shopping.items.map((item) => {
            const buyProjects = item.projects.filter((p) => p.status === "buy");
            const shippingProjects = item.projects.filter((p) => p.status === "shipping");
            const shippingCount = shippingProjects.reduce((n, p) => n + p.count, 0);
            const receiveQty = receivedQuantity(shippingCount, item.pack);
            const busy = busyItem === item.name;
            return (
              <div key={item.name} data-testid="shopping-item" className="flex items-start gap-2.5 border-border/70 border-b px-3 py-2 last:border-b-0">
                <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", item.status === "shipping" ? "bg-primary" : "bg-destructive")} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="truncate font-medium text-body text-foreground">
                      {item.url ? (
                        <a href={item.url} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
                          {item.name}
                        </a>
                      ) : (
                        item.name
                      )}
                    </span>
                    <span className="shrink-0 font-mono text-meta text-muted-foreground">×{item.totalCount}</span>
                    {item.price !== undefined && (
                      <span className="shrink-0 font-mono text-dim text-meta">· {formatLinePrice(item.totalCount, item.price, item.pack)}</span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-dim text-meta">
                    {item.onHand && <span>On hand: {amountWords(item.onHand)} ·</span>}
                    {item.projects.map((p) => (
                      <a
                        key={p.id}
                        href={`/?session=${encodeURIComponent(p.id)}`}
                        className="inline-flex items-center gap-1 rounded border border-border bg-surface-3/80 px-1.5 py-0.5 text-primary underline-offset-2 transition-colors hover:border-primary/50 hover:underline"
                      >
                        <span className={cn("size-1.5 shrink-0 rounded-full", p.status === "shipping" ? "bg-primary" : "bg-destructive")} />
                        <span>
                          {p.title} ×{p.count} · {p.status === "shipping" ? "shipping" : "to buy"}
                        </span>
                        <ArrowUpRightIcon className="size-3 shrink-0 opacity-75" />
                      </a>
                    ))}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                  {buyProjects.length > 0 && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      data-testid="shopping-order"
                      onClick={() => void orderItem(item, buyProjects.map((p) => p.id))}
                      title={`Mark ${item.name} ordered (Shipping) on ${buyProjects.length === 1 ? buyProjects[0]!.title : `${buyProjects.length} projects`}`}
                    >
                      <TruckIcon className="size-3" />
                      Mark ordered
                    </Button>
                  )}
                  {shippingProjects.length > 0 && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      data-testid="shopping-receive"
                      onClick={() => void receiveItem(item, receiveQty, shippingProjects.map((p) => p.id))}
                      title={
                        item.pack && item.pack > 1
                          ? `Add ×${receiveQty} (pack of ${item.pack}) to inventory and mark Have on ${shippingProjects.length === 1 ? shippingProjects[0]!.title : `${shippingProjects.length} projects`}`
                          : `Add ×${shippingCount} to inventory and mark Have on ${shippingProjects.length === 1 ? shippingProjects[0]!.title : `${shippingProjects.length} projects`}`
                      }
                    >
                      Receive
                      <ArrowRightIcon className="size-3" />
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </section>
      )}
      {asked.error && <p role="alert" className="text-destructive">The inventory could not be read: {asked.error.message}</p>}
      {!items && !asked.error && <p className="text-muted-foreground">Loading the inventory…</p>}
      {items?.length === 0 && <p className="text-muted-foreground">Nothing listed yet. Add what you have below: magnets, screws, springs, filament.</p>}
      {kinds.map(([kind, lines]) => (
        <section key={kind.toLowerCase()} aria-label={kind} className="overflow-hidden rounded-lg border border-border bg-surface-2">
          <h2 className="border-border border-b bg-surface-3/60 px-3 py-1.5 font-medium text-meta text-muted-foreground">{kind}</h2>
          {lines.map((s) => (
            <Line key={s.id} stock={s} onSave={save} onRemove={remove} />
          ))}
        </section>
      ))}
      {/* Held in sight at the foot of the screen, however far up the line was. */}
      {undo.notice && <div className="sticky bottom-[max(12px,env(safe-area-inset-bottom))]">{undo.notice}</div>}
      {items && <AddForm kinds={[...new Set([...kinds.map(([k]) => k), ...KINDS])]} first={kinds[0]?.[0]} onAdd={save} />}
    </main>
  );
}

/**
 * One line: its name and amount, each saved as its box is left or Enter is
 * pressed, which the line then says for a moment, since leaving a box shows
 * nothing else. A box shows what the server keeps until something is typed
 * in it, and goes back to that once what was typed is saved; what is typed
 * in one while the other's save is on its way stays.
 */
function Line({ stock, onSave, onRemove }: { stock: Stock; onSave: (line: { id: string; kind: string; name: string; amount: string }) => Promise<boolean>; onRemove: (s: Stock) => Promise<void> }) {
  const [typed, setTyped] = useState<{ name?: string; amount?: string }>({});
  const [saved, setSaved] = useState(0);
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(0), SAVED_MS);
    return () => clearTimeout(t);
  }, [saved]);
  const name = typed.name ?? stock.name;
  const amount = typed.amount ?? amountText(stock.amount);
  const bad = amountOf(amount) === null;
  const commit = async () => {
    if (!name.trim()) return setTyped((t) => ({ ...t, name: undefined }));
    if (bad) return;
    if (name.trim() === stock.name && amountText(amountOf(amount) ?? undefined) === amountText(stock.amount)) return setTyped({});
    const sent = { name, amount };
    if (!(await onSave({ id: stock.id, kind: stock.kind, ...sent }))) return;
    setTyped((t) => ({ name: t.name === sent.name ? undefined : t.name, amount: t.amount === sent.amount ? undefined : t.amount }));
    setSaved(Date.now());
  };
  const enter = (e: KeyboardEvent<HTMLInputElement>) => e.key === "Enter" && e.currentTarget.blur();
  return (
    <div className="border-border/70 border-b py-2 pr-1 pl-2 last:border-b-0" data-testid="inventory-line">
      <div className="flex items-center gap-1.5">
        <Input value={name} onChange={(e) => setTyped((t) => ({ ...t, name: e.target.value }))} onBlur={() => void commit()} onKeyDown={enter} aria-label="Name" className="flex-1" />
        <Input value={amount} onChange={(e) => setTyped((t) => ({ ...t, amount: e.target.value }))} onBlur={() => void commit()} onKeyDown={enter} aria-label={`How many ${stock.name}`} aria-invalid={bad} placeholder="In stock" className="w-20 shrink-0 text-right font-mono" />
        <Button size="icon" variant="ghost" aria-label={`Remove ${stock.name}`} onClick={() => void onRemove(stock)}>
          <Trash2Icon />
        </Button>
      </div>
      {bad && <p className="mt-1 text-destructive text-meta">How many: {AMOUNT_HELP}.</p>}
      {saved > 0 && !bad && (
        <p role="status" className="mt-1 flex items-center gap-1 text-dim text-meta">
          <CheckIcon className="size-3.5" /> Saved
        </p>
      )}
    </div>
  );
}

/** A new line: its kind, kept for the next one, its name and how many. */
function AddForm({ kinds, first, onAdd }: { kinds: string[]; first?: string; onAdd: (line: { kind: string; name: string; amount: string }) => Promise<boolean> }) {
  const [kind, setKind] = useState(first ?? "Magnets");
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const nameBox = useRef<HTMLInputElement>(null);
  /** The boxes as they are now, read once an add is back: what was typed while it was out is the next line's. */
  const latest = useRef({ name, amount });
  latest.current = { name, amount };
  const bad = amountOf(amount) === null;
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!kind.trim() || !name.trim() || bad) return;
    const sent = { name, amount };
    if (!(await onAdd({ kind, ...sent }))) return;
    const untouched = { name: latest.current.name === sent.name, amount: latest.current.amount === sent.amount };
    if (untouched.name) setName("");
    if (untouched.amount) setAmount("");
    if (untouched.name && untouched.amount) nameBox.current?.focus();
  };
  return (
    <form onSubmit={add} aria-label="Add to the inventory" className="flex flex-col gap-2 rounded-lg border border-border border-dashed p-3">
      <p className="font-medium text-meta text-muted-foreground">Add</p>
      <Field label="Kind">
        <Input value={kind} onChange={(e) => setKind(e.target.value)} list="inventory-kinds" />
        <datalist id="inventory-kinds">
          {kinds.map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
      </Field>
      <div className="flex items-end gap-2">
        <Field label="Name" className="flex-1">
          <Input ref={nameBox} value={name} onChange={(e) => setName(e.target.value)} placeholder="Disc magnet 5 × 3 mm" />
        </Field>
        <Field label="How many" className="w-20 shrink-0">
          <Input value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={bad} placeholder="In stock" className="text-right font-mono" />
        </Field>
      </div>
      <p className={bad ? "text-destructive text-meta" : "text-dim text-meta"}>Name it as a shop lists it — size, type, standard — so a part can be made to fit it. How many: {AMOUNT_HELP}.</p>
      <Button type="submit" disabled={!kind.trim() || !name.trim() || bad} className="self-end">
        <PlusIcon /> Add
      </Button>
    </form>
  );
}

function Field({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <label className={`flex flex-col gap-1 ${className ?? ""}`}>
      <span className="text-dim text-meta">{label}</span>
      {children}
    </label>
  );
}

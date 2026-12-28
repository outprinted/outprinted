import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, ExternalLinkIcon, MoreHorizontalIcon, TriangleAlertIcon, WrenchIcon, XIcon } from "lucide-react";
import { useState, type DragEvent } from "react";
import { Button } from "@platform/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { cn } from "@platform/ui/utils.ts";
import { activeOffer, allListings, effectiveVerdict, listingNeedsReview, receivedQuantity, specDiffs, verdictKey } from "../../../cad/print/bom/listings";
import { listOf, partKey, stockOf } from "../../../cad/print/bom/lists";
import { inferTools } from "../../../cad/print/bom/tools";
import { type BomView, type Bought, type BoughtListing, type ListingVerdict, type OnHand, PURCHASES, type Purchase, type ShoppingSummary } from "../../../cad/print/bom/types";
import type { CadView, PartEntry } from "../../../cad/shared";
import { formatLinePrice } from "../../../cad/print/cost";
import { amountWords } from "../../../cad/print/inventory/stock";
import type { DocumentView } from "../../../shared/types";
import { getJson, sendJson } from "@platform/ui/fetch.ts";
import { useHeldWrites } from "@platform/ui/held.ts";
import type { TabProps } from "../../workbench/rail";
import { Heading, Note, Row } from "../../workbench/rows";
import { makingPlan } from "../making/asked";
import { boughtAs, focusPart, setHoveredPart, useHoveredPart } from "../partFocus";
import { plural } from "@platform/shared/fmt.ts";

/**
 * Bought-parts BOM section of the Print tab: groups declared parts into
 * To buy, Shipping, and Have using document purchase overrides and `/api/on-hand`
 * inventory stock, with pack-aware pricing/receive, multi-store listing comparison,
 * structured spec-diff review, and auto-inferred assembly tools.
 */

const LISTS: Record<Purchase, { title: string; empty: string }> = {
  buy: { title: "To buy", empty: "Nothing to buy." },
  shipping: { title: "Shipping", empty: "Nothing on its way. Drag a part here once it is ordered." },
  have: { title: "Have", empty: "Nothing in hand yet. Drag a part here once it arrives." },
};

/** What is on hand as the page last read it (/api/on-hand), read again as the page comes back into view; gated by `enabled` so empty parts do not poll it. */
export function useOnHand(enabled = true): OnHand | undefined {
  return useQuery({
    queryKey: ["on-hand"],
    queryFn: () => getJson<OnHand>("/api/on-hand"),
    enabled,
    refetchOnWindowFocus: true,
  }).data;
}

const DOT: Record<Purchase, string> = {
  buy: "bg-destructive",
  shipping: "bg-primary",
  have: "bg-success",
};

/** Exclude stationary horizontal mounting hosts (desks, tables, shelves) from the Print tab's bought-parts BOM and cost totals. */
export function nonHostBought(bought: readonly Bought[] | undefined, parts: readonly PartEntry[] | undefined): Bought[] {
  if (!bought?.length) return [];
  if (!parts?.some((p) => p.host)) return [...bought];
  const hostKeys = new Set(parts.filter((p) => p.host).map((p) => partKey(p.purchase ?? p.name)));
  return bought.filter((b) => !hostKeys.has(partKey(b.name)));
}

export function BoughtParts({ sessionId, view, busy, ask: onAsk, own }: TabProps) {
  const queries = useQueryClient();
  const { bought: rawBought = [], parts: viewParts, purchases, bomChoices, rev } = (view ?? {}) as Partial<DocumentView> & Partial<CadView> & BomView;
  const bought = nonHostBought(rawBought, viewParts);
  /** Moves and listing picks made here, shown at once until the document's view has them in. */
  const moved = useHeldWrites<Purchase>(rev);
  const pickedHeld = useHeldWrites<string>(rev);
  const verdictHeld = useHeldWrites<ListingVerdict>(rev);
  const [over, setOver] = useState<Purchase | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const kept = useOnHand(bought.length > 0);
  const shopping = useQuery({
    queryKey: ["shopping"],
    queryFn: () => getJson<ShoppingSummary>("/api/shopping"),
    enabled: bought.length > 0,
    refetchOnWindowFocus: true,
  }).data;
  const hovered = useHoveredPart(sessionId);
  const stock = kept?.items;
  const onHand = (b: Bought) => (stock ? stockOf(b.name, stock) : undefined);
  const where = (b: Bought): Purchase => moved.held(b.name) ?? listOf(b, purchases, stock);

  const effectiveChoices = {
    picked: {
      ...bomChoices?.picked,
      ...Object.fromEntries(pickedHeld.keys.map((k) => [k, pickedHeld.held(k)!])),
    },
    verdicts: {
      ...bomChoices?.verdicts,
      ...Object.fromEntries(verdictHeld.keys.map((k) => [k, verdictHeld.held(k)!])),
    },
  };

  const move = (part: string, to: Purchase) =>
    moved.write({ [part]: to }, () =>
      sendJson(`/api/session/${encodeURIComponent(sessionId)}/bom`, { part, where: to }).finally(() => {
        void queries.invalidateQueries({ queryKey: ["shopping"] });
      }),
    );
  const receive = (b: Bought, pack?: number) => {
    const qty = receivedQuantity(b.count, pack);
    moved.write({ [b.name]: "have" }, () =>
      sendJson(`/api/session/${encodeURIComponent(sessionId)}/bom`, { part: b.name, where: "have", receive: true, count: qty }).finally(() => {
        void queries.invalidateQueries({ queryKey: ["on-hand"] });
        void queries.invalidateQueries({ queryKey: ["inventory"] });
        void queries.invalidateQueries({ queryKey: ["shopping"] });
      }),
    );
  };
  const pickOffer = (part: string, listingId: string) =>
    pickedHeld.write({ [part]: listingId }, () =>
      sendJson(`/api/session/${encodeURIComponent(sessionId)}/bom`, { action: "pick", part, listingId }).finally(() => {
        void queries.invalidateQueries({ queryKey: ["shopping"] });
      }),
    );
  const setVerdict = (part: string, listingId: string, verdict: ListingVerdict) =>
    verdictHeld.write({ [verdictKey(part, listingId)]: verdict }, () =>
      sendJson(`/api/session/${encodeURIComponent(sessionId)}/bom`, { action: "verdict", part, listingId, verdict }).finally(() => {
        void queries.invalidateQueries({ queryKey: ["shopping"] });
      }),
    );
  const drop = (to: Purchase) => (e: DragEvent) => {
    e.preventDefault();
    setOver(null);
    const part = e.dataTransfer.getData("text/plain");
    if (part) move(part, to);
  };

  // By their names alone, but for a nut: whether its pocket holds it, and no wrench has to, is the shape's to say (making/plan.ts).
  const plan = useQuery({ ...makingPlan(sessionId, view?.build ?? ""), enabled: !!view?.build && bought.some((b) => /\bnut\b/i.test(b.name)) });
  const tools = plan.data?.plan.tools ?? inferTools(bought);

  return (
    <>
      {bought.length === 0 && (
        <>
          <Heading>Bought parts</Heading>
          <Note>None declared. A screw, a magnet or a bearing the part takes is listed here once its program declares it; ask the agent to.</Note>
        </>
      )}
      {bought.length > 0 &&
        PURCHASES.map((list) => {
          const parts = bought.filter((b) => where(b) === list);
          return (
            <section
              key={list}
              aria-label={LISTS[list].title}
              data-testid={`bom-${list}`}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(list);
              }}
              onDragLeave={() => setOver((o) => (o === list ? null : o))}
              onDrop={drop(list)}
              className={cn(over === list && "bg-primary/10")}
            >
              <Heading>
                {LISTS[list].title}
                {parts.length > 0 && <span className="ml-1.5 text-dim">{parts.length}</span>}
              </Heading>
              {parts.length === 0 && <Note>{LISTS[list].empty}</Note>}
              {parts.map((b) => {
                const isHovered = boughtAs(b.name, hovered);
                const offer = activeOffer(b, effectiveChoices);
                const listings = allListings(b);
                const hasDetails = listings.length > 1 || Boolean(b.specs && Object.keys(b.specs).length > 0);
                const isOpen = !!expanded[b.name];
                const receiveQty = receivedQuantity(b.count, offer.pack);
                const subline = [
                  onHand(b) && `You have ${amountWords(onHand(b)!.amount)}`,
                  offer.price !== undefined &&
                    (offer.excludedFromTotal
                      ? `${formatLinePrice(b.count, offer.price, offer.pack)} (needs review)`
                      : formatLinePrice(b.count, offer.price, offer.pack)),
                  offer.listing && listings.length > 1 && offer.listing.market,
                ]
                  .filter(Boolean)
                  .join(" · ");

                return (
                  <div
                    key={b.name}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData("text/plain", b.name)}
                    onMouseEnter={() => setHoveredPart(sessionId, { kind: "bought", name: b.name })}
                    onMouseLeave={() => setHoveredPart(sessionId, null)}
                    className={cn("cursor-grab active:cursor-grabbing", isHovered && "bg-select/15")}
                  >
                    <Row testid="bom-part">
                      {offer.url ? (
                        <>
                          <button
                            type="button"
                            onClick={() => focusPart(sessionId, { kind: "bought", name: b.name })}
                            aria-label={`Focus ${b.name} in viewport`}
                            title={`Focus ${b.name} in viewport`}
                            className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-surface-3"
                          >
                            <span className={cn("size-2 rounded-full", DOT[list])} />
                          </button>
                          <span className="min-w-0 flex-1 text-body text-foreground">
                            {/* Not draggable itself: a drag from the name is the row's, as from anywhere else on it, not the link's address. */}
                            <a href={offer.url} target="_blank" rel="noreferrer" draggable={false} className="text-primary underline-offset-2 hover:underline">
                              {b.name}
                            </a>
                            {subline && <span className={cn("block text-meta", offer.excludedFromTotal ? "text-warning" : "text-dim")}>{subline}</span>}
                          </span>
                        </>
                      ) : (
                        <>
                          <span className={cn("size-2 shrink-0 rounded-full", DOT[list])} />
                          <button
                            type="button"
                            onClick={() => focusPart(sessionId, { kind: "bought", name: b.name })}
                            title={`Focus ${b.name} in viewport`}
                            className="min-w-0 flex-1 cursor-pointer rounded-sm text-left text-body text-foreground hover:text-primary"
                          >
                            {b.name}
                            {subline && <span className={cn("block text-meta", offer.excludedFromTotal ? "text-warning" : "text-dim")}>{subline}</span>}
                          </button>
                        </>
                      )}
                      {hasDetails && (
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => setExpanded((e) => ({ ...e, [b.name]: !e[b.name] }))}
                          data-testid="bom-details-toggle"
                          title="Compare store listings and check specs"
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium transition-colors",
                            offer.needsReview
                              ? "border-warning/50 bg-warning/10 text-warning hover:bg-warning/20"
                              : "border-border bg-surface-2 text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {offer.needsReview && <TriangleAlertIcon className="size-3" />}
                          {listings.length > 1 ? `${listings.length} shops` : "Specs"}
                          {isOpen ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
                        </button>
                      )}
                      {list === "shipping" && (
                        <Button
                          size="xs"
                          variant="outline"
                          data-testid="bom-receive"
                          onClick={() => receive(b, offer.pack)}
                          title={
                            offer.pack && offer.pack > 1
                              ? `Mark ${b.name} received and add ×${receiveQty} (pack of ${offer.pack}) to your inventory`
                              : `Mark ${b.name} received and add ×${b.count} to your inventory`
                          }
                        >
                          Receive
                          <ArrowRightIcon className="size-3" />
                        </Button>
                      )}
                      <span className="shrink-0 font-mono text-meta text-foreground">×{b.count}</span>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button size="icon-sm" variant="ghost" aria-label={`Move ${b.name}`}>
                            <MoreHorizontalIcon />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="border-border-strong bg-surface-2">
                          {PURCHASES.filter((to) => to !== list).map((to) => (
                            <DropdownMenuItem key={to} onSelect={() => move(b.name, to)}>
                              Move to {LISTS[to].title}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </Row>
                    {hasDetails && isOpen && (
                      <PartListingDrawer
                        part={b}
                        listings={listings}
                        activeId={offer.listing?.id}
                        choices={effectiveChoices}
                        onPick={(listingId) => pickOffer(b.name, listingId)}
                        onVerdict={(listingId, verdict) => setVerdict(b.name, listingId, verdict)}
                      />
                    )}
                  </div>
                );
              })}
              {list === "buy" && parts.some((b) => !activeOffer(b, effectiveChoices).url) && (
                <Note>
                  <button type="button" disabled={busy} onClick={() => onAsk({ request: "shop" })} title={own ? "Copy the request for your agent" : "Put /shop in the message box"} className="text-primary underline-offset-2 hover:underline disabled:text-dim disabled:no-underline">
                    {own ? "Copy a request" : "/shop"}
                  </button>{" "}
                  {own
                    ? "for your agent to find a shop's page for each part here without a link, and link only listings whose own words show the part fits."
                    : "has the agent find a shop's page for each part here without a link — any shop, or the one you name after it — and link only listings whose own words show the part fits."}
                </Note>
              )}
            </section>
          );
        })}

      {tools.length > 0 && (
        <section aria-label="Tools needed" data-testid="bom-tools">
          <Heading>
            Tools needed
            <span className="ml-1.5 text-dim">{tools.length}</span>
          </Heading>
          {tools.map((t) => (
            <Row key={t.id} testid="bom-tool">
              <WrenchIcon className="size-3.5 shrink-0 text-dim" />
              <span className="min-w-0 flex-1 text-body text-foreground">
                {t.name}
                <span className="block text-dim text-meta">{t.notes}</span>
              </span>
            </Row>
          ))}
        </section>
      )}

      {kept?.page && (
        <Note>
          What you have on hand is in your{" "}
          <a href={kept.page} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
            inventory
          </a>
          : a part named as it is there starts under Have.
          {shopping && shopping.items.length > 0 && (
            <span className="mt-1 block" data-testid="bom-shopping-link">
              <a href={`${kept.page}#shopping`} target="_blank" rel="noreferrer" className="font-medium text-primary underline-offset-2 hover:underline">
                Cross-project shopping list: {plural(shopping.projectCount, "project")} ·{" "}
                {[shopping.toBuyCount > 0 && `${shopping.toBuyCount} to buy`, shopping.shippingCount > 0 && `${shopping.shippingCount} shipping`].filter(Boolean).join(", ")} ↗
              </a>
            </span>
          )}
        </Note>
      )}
    </>
  );
}

/** Inline store comparison and CAD spec-diff panel for one bought part. */
function PartListingDrawer({
  part,
  listings,
  activeId,
  choices,
  onPick,
  onVerdict,
}: {
  part: Bought;
  listings: BoughtListing[];
  activeId?: string;
  choices: NonNullable<BomView["bomChoices"]>;
  onPick: (listingId: string) => void;
  onVerdict: (listingId: string, verdict: ListingVerdict) => void;
}) {
  return (
    <div className="border-border/70 border-b bg-surface-2/60 px-3 py-2.5 text-meta" data-testid="bom-listing-drawer">
      {part.specs && Object.keys(part.specs).length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium uppercase tracking-wide text-dim">CAD specs:</span>
          {Object.entries(part.specs).map(([k, v]) => (
            <span key={k} className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground border border-border/70">
              {k}={String(v)}
            </span>
          ))}
        </div>
      )}
      {listings.length > 0 && (
        <div className="space-y-2" role="radiogroup" aria-label={`Store listings for ${part.name}`}>
          {listings.map((listing) => {
            const isActive = listing.id === activeId;
            const verdict = effectiveVerdict(part.name, listing, choices);
            const diffs = specDiffs(part.specs, listing.specs);
            const review = listingNeedsReview(part, listing, choices);
            return (
              <div
                key={listing.id}
                className={cn(
                  "rounded-md border p-2 transition-colors",
                  verdict === "rejected"
                    ? "border-border/50 bg-background/40 opacity-60"
                    : isActive
                      ? "border-primary/60 bg-background"
                      : "border-border/70 bg-background/80",
                )}
              >
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={isActive}
                    onClick={() => onPick(listing.id)}
                    disabled={verdict === "rejected"}
                    className={cn(
                      "inline-flex items-center gap-1.5 font-medium text-foreground disabled:cursor-not-allowed",
                      isActive && "text-primary",
                    )}
                    title="Use this store listing for cost totals"
                  >
                    <span className={cn("size-2.5 rounded-full border", isActive ? "border-primary bg-primary" : "border-dim")} />
                    <span>{listing.market}</span>
                  </button>
                  {listing.price !== undefined && (
                    <span className="font-mono text-foreground">{formatLinePrice(part.count, listing.price, listing.pack)}</span>
                  )}
                  {verdict === "approved" && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-success/15 px-1.5 py-0.5 text-[11px] font-medium text-success">
                      <CheckIcon className="size-3" /> Approved
                    </span>
                  )}
                  {verdict === "rejected" && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
                      <XIcon className="size-3" /> Rejected
                    </span>
                  )}
                  {review && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-warning">
                      <TriangleAlertIcon className="size-3" /> Check specs
                    </span>
                  )}
                  {listing.url && (
                    <a
                      href={listing.url}
                      target="_blank"
                      rel="noreferrer"
                      draggable={false}
                      className="ml-auto inline-flex items-center gap-0.5 text-primary hover:underline"
                    >
                      Open <ExternalLinkIcon className="size-3" />
                    </a>
                  )}
                </div>
                {listing.title && <p className="mt-1 truncate text-muted-foreground">{listing.title}</p>}
                {listing.note && <p className="mt-0.5 text-dim">{listing.note}</p>}
                {diffs.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {diffs.map((d) => (
                      <span
                        key={d.key}
                        className={cn(
                          "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px]",
                          d.status === "match" && "bg-success/10 text-success",
                          d.status === "missing" && "bg-warning/10 text-warning",
                          d.status === "mismatch" && "bg-destructive/10 text-destructive",
                        )}
                      >
                        {d.key}: {d.status === "match" ? `${String(d.actual)} ✓` : d.status === "missing" ? `need ${String(d.required)} (not stated)` : `${String(d.actual)} ≠ ${String(d.required)}`}
                      </span>
                    ))}
                  </div>
                )}
                {(diffs.some((d) => d.status !== "match") || verdict !== "unverified") && (
                  <div className="mt-2 flex items-center gap-1.5">
                    {verdict !== "approved" && (
                      <Button size="xs" variant="outline" onClick={() => onVerdict(listing.id, "approved")}>
                        <CheckIcon className="size-3" /> Approve
                      </Button>
                    )}
                    {verdict !== "rejected" && (
                      <Button size="xs" variant="ghost" onClick={() => onVerdict(listing.id, "rejected")}>
                        <XIcon className="size-3" /> Reject
                      </Button>
                    )}
                    {verdict !== "unverified" && (
                      <Button size="xs" variant="ghost" onClick={() => onVerdict(listing.id, "unverified")}>
                        Reset
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

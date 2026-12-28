import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CircleAlertIcon, CopyIcon, ExternalLinkIcon, ListChecksIcon, WrenchIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { copyToClipboard } from "@platform/ui/copy.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { useStore } from "@platform/ui/store.ts";
import { cn } from "@platform/ui/utils.ts";
import { plural } from "@platform/shared/fmt.ts";
import { kindOf, wordsOf } from "../../../cad/making/names";
import type { MakeGroup, MakingBuy, MakingPiece, MakingPlan, Process } from "../../../cad/making/types";
import { assembleTickKey } from "../../../cad/print/assembly/types";
import { BAMBU_EXPORT } from "../../../cad/print/formats";
import { grams, printTime } from "../../../cad/print/shared";
import { exportPath, STEP } from "../../../shared/exports";
import type { Ticks } from "../print/ticks";
import { TabPanel } from "../tabs/TabPanel";
import type { Chapter } from "./director";
import { type Pictures, toolPicture, WHOLE } from "./pictures";
import type { Play } from "./play";

interface Props {
  sessionId: string;
  phone: boolean;
  plan: MakingPlan;
  play: Play;
  pictures: Pictures;
  ticks: Ticks;
  /** Asks the agent for a shop's page for each part without one; `copied` where the request is copied for an agent of the person's own. */
  shop: { ask(): void; copied: boolean };
  /** Asks the agent something in words. */
  ask: (words: string) => void;
  /** Opens the Print tab on a plate, from 0. */
  onPrint: (plate: number | undefined) => void;
}

/** What is a line of words to a mouse is as tall as a thumb to a finger, with nothing moved to make the room. */
const THUMB = "relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3";

/** Behind a small picture: neutral mid-tone card so both dark PETG/TPU and white PLA parts read crisply. */
const LIT = "bg-foreground/26 ring-1 ring-inset ring-border/70";

const CHECKED = "Have someone qualified check the design before you rely on it.";

const VIEWS = [
  { id: "steps", label: "Steps" },
  { id: "parts", label: "Parts" },
] as const;

/** What stands beside the bench: everything to have, make and do, in the order it is done, or each part by itself. */
export function MakingPanel(props: Props) {
  const [view, setView] = useState<"steps" | "parts">("steps");
  const baseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  return (
    <TabPanel label="Build it" phone={props.phone} className="overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-border border-b px-3 py-2">
        <div role="tablist" aria-label="What the panel lists" className="flex max-w-full rounded-lg border border-border-strong p-0.5">
          {VIEWS.map((tab, i) => {
            const selected = view === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => void (tabRefs.current[i] = el)}
                id={`${baseId}-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setView(tab.id)}
                onKeyDown={(e) => {
                  const next =
                    e.key === "ArrowRight" ? (i + 1) % VIEWS.length
                    : e.key === "ArrowLeft" ? (i - 1 + VIEWS.length) % VIEWS.length
                    : e.key === "Home" ? 0
                    : e.key === "End" ? VIEWS.length - 1
                    : -1;
                  if (next < 0) return;
                  e.preventDefault();
                  setView(VIEWS[next]!.id);
                  tabRefs.current[next]?.focus();
                }}
                className={cn(
                  "cursor-pointer rounded-md px-3 py-1 text-meta transition-colors outline-none focus-visible:[box-shadow:var(--focus)] pointer-coarse:min-h-8",
                  selected ? "bg-surface-3 text-foreground ring-1 ring-border-strong" : "text-muted-foreground hover:bg-surface-3/50 hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <Progress plan={props.plan} ticks={props.ticks} />
      </div>
      <div
        id={`${baseId}-panel-${view}`}
        role="tabpanel"
        aria-labelledby={`${baseId}-tab-${view}`}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
        data-testid="making-panel"
      >
        {view === "steps" ? <Steps {...props} /> : <Parts {...props} />}
        {props.phone && <p className="px-2 pt-3 pb-1 text-dim text-meta">{CHECKED}</p>}
      </div>
      {!props.phone && <p className="shrink-0 border-border border-t px-4 py-2.5 text-dim text-meta">{CHECKED}</p>}
    </TabPanel>
  );
}

/** How many of the things to make and do are ticked off. */
function Progress({ plan, ticks }: { plan: MakingPlan; ticks: Ticks }) {
  const all = [...plan.groups.map((g) => done(g.ticks, ticks)), ...plan.steps.map((s) => ticks.done(s.tick))];
  const n = all.filter(Boolean).length;
  return n ? <span className="text-meta text-muted-foreground tabular-nums">{n === all.length ? "All done" : `${n} of ${all.length} done`}</span> : null;
}

const done = (keys: readonly string[], ticks: Ticks): boolean => keys.length > 0 && keys.every((k) => ticks.done(k));

/** What a shop is asked to do with a piece it makes; none for what is made by hand. */
const ORDERED: Partial<Record<Process, string>> = { print: "3D print", laser: "cut", mill: "mill", mold: "mold" };

function Steps({ sessionId, plan, play, pictures, ticks, shop, ask, onPrint }: Props) {
  const now = useStore(play.state);
  const [printOpen, setPrintOpen] = useState<string | null>(null);
  const { chapters } = play.line;
  const at = now.built ? undefined : chapters[now.chapter];
  const before = chapters.find((c) => c.kind === "before");
  const gather = chapters.find((c) => c.kind === "gather");
  const put = chapters.filter((c) => c.kind === "put");
  const others = plan.pieces.filter((p) => p.process === "buy" && !p.fixed);
  const otherKeys = others.map((p) => assembleTickKey.item({ kind: "bought", name: p.name }));
  const putKeys = plan.steps.map((s) => s.tick);
  const open = (c: Chapter | undefined) => c && (() => play.goTo(c.number - 1));
  const plateCount = plan.groups.filter((g) => g.process === "print").length;
  const facts = (g: MakeGroup) =>
    [
      g.material,
      g.plate !== undefined && plateCount > 1 ? `Plate ${g.plate + 1}/${plateCount}` : undefined,
      g.bed ? `${g.bed[0]}×${g.bed[1]} mm bed` : undefined,
      g.minutes === undefined ? undefined : printTime(g.minutes * 60),
      g.grams === undefined ? undefined : grams(g.grams),
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <ol className="space-y-1">
      {plan.tools.length > 0 && <Tools plan={plan} pictures={pictures} ticks={ticks} />}
      {plan.buy.length > 0 && <Shopping buy={plan.buy} shop={shop} />}
      {before && (
        <Group title="Before you start" count={1} picture={pictures.get(WHOLE)} current={at === before} ticked={ticks.done(assembleTickKey.before)} onTick={(on) => ticks.tick([assembleTickKey.before], on)} onOpen={open(before)}>
          {at === before && (
            <Numbered chapter={before} current title="What to know">
              <Sentences of={plan.before} />
            </Numbered>
          )}
        </Group>
      )}
      {plan.groups.map((g) => {
        const c = chapters.find((x) => x.group?.id === g.id);
        const showInfo = printOpen === g.id;
        return (
          <Group key={g.id} title={g.heading} count={1} picture={pictures.get(g.makes[0]?.id ?? WHOLE)} current={!!c && at === c} ticked={done(g.ticks, ticks)} onTick={(on) => ticks.tick(g.ticks, on)} onOpen={open(c)}>
            <div className="space-y-1.5 pl-[52px]">
              {facts(g) && <p className="text-meta text-muted-foreground tabular-nums">{facts(g)}</p>}
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <Downloads sessionId={sessionId} printed={g.process === "print"} />
                {g.process === "print" && (
                  <Linked aria-expanded={showInfo} onClick={() => setPrintOpen(showInfo ? null : g.id)}>
                    How to print
                  </Linked>
                )}
                {ORDERED[g.process] && (
                  <Linked
                    onClick={() => ask(`Find a shop that can ${ORDERED[g.process]} ${g.makes.map((m) => `${m.count} × ${nameOf(plan, m.id)}`).join(", ")}${g.material ? ` in ${g.material}` : ""} for me from the STEP file, and say what to send them and what to ask.`)}
                    title={shop.copied ? "Copies a request for your agent to find one" : "Asks the agent to find one that makes it"}
                  >
                    Find a shop
                  </Linked>
                )}
              </div>
              {showInfo && g.process === "print" && (
                <div className="space-y-1.5 rounded-md border border-border bg-surface-3/60 p-2.5 text-meta text-muted-foreground">
                  <p className="font-medium text-foreground">
                    {g.plate !== undefined ? `Plate ${g.plate + 1} of ${plateCount}` : "Print plate"}
                    {g.bed ? ` · Fits ${g.bed[0]} × ${g.bed[1]} mm bed` : ""}
                    {g.layerMm ? ` · ${g.layerMm} mm layers` : ""}
                  </p>
                  <p>{countedOf(plan, g.makes)}</p>
                  {g.how.length > 0 && <Sentences of={g.how} />}
                  <div className="pt-0.5">
                    <Linked onClick={() => onPrint(g.plate)} title="Opens the plate slicer in Editor (use the Build it tab to come back)">
                      Open Print plate in Editor
                    </Linked>
                  </div>
                </div>
              )}
            </div>
            {c && at === c && (
              <Numbered chapter={c} current title={g.title}>
                {g.makes.length > 1 && <p>{countedOf(plan, g.makes)}</p>}
                <Sentences of={g.how} />
              </Numbered>
            )}
          </Group>
        );
      })}
      {gather && (
        <Group title="Other parts" count={1} picture={pictures.get(others[0]?.id ?? WHOLE)} current={at === gather} ticked={done(otherKeys, ticks)} onTick={(on) => ticks.tick(otherKeys, on)} onOpen={open(gather)}>
          {at === gather && (
            <Numbered chapter={gather} current title={gather.title}>
              <ul>
                {others.map((p) => (
                  <li key={p.id} className="flex justify-between gap-2">
                    <span className="min-w-0">{said(p.name)}</span>
                    <span className="tabular-nums">×{p.count}</span>
                  </li>
                ))}
              </ul>
            </Numbered>
          )}
        </Group>
      )}
      {put.length > 0 && (
        <Group title={plan.pieces.length > 1 || plan.pieces.some((p) => p.count > 1) ? "Put it together" : "Finish it"} count={put.length} picture={pictures.get(WHOLE)} current={!!at && put.includes(at)} ticked={done(putKeys, ticks)} onTick={(on) => ticks.tick(putKeys, on)} onOpen={open(put[0])}>
          <ol>
            {put.map((c) => (
              <Numbered key={c.number} as="li" chapter={c} current={at === c} title={c.title} onOpen={open(c)} ticked={ticks.done(c.step!.tick)} onTick={(on) => ticks.tick([c.step!.tick], on)}>
                {at === c && c.step!.body && <p>{c.step!.body}</p>}
              </Numbered>
            ))}
          </ol>
        </Group>
      )}
    </ol>
  );
}

const nameOf = (plan: MakingPlan, id: string) => said(plan.pieces.find((p) => p.id === id)?.name ?? id);
/** Some pieces with how many of each, those of a kind together: "Frame, Tile ×100". */
const countedOf = (plan: MakingPlan, makes: MakeGroup["makes"]) => {
  const kinds = new Map<string, { name: string; count: number }>();
  for (const m of makes) {
    const name = nameOf(plan, m.id), had = kinds.get(kindOf(name));
    kinds.set(kindOf(name), had ? { name: kindOf(name), count: had.count + m.count } : { name, count: m.count });
  }
  return [...kinds.values()].map((k) => `${k.name}${k.count > 1 ? ` ×${k.count}` : ""}`).join(", ");
};
/** A program's own word for a piece as a heading has it: "lid" is "Lid", `front_wheel` "Front wheel", while preserving camelCase brands like "iFlight". */
const said = (name: string) => {
  const words = wordsOf(name);
  return /^[a-z][A-Z]/.test(words) ? words : words.charAt(0).toUpperCase() + words.slice(1);
};

function Sentences({ of }: { of: readonly string[] }) {
  return of.map((s) => (
    <p key={s} className="mt-1 first:mt-0">
      {s}
    </p>
  ));
}

/** What a row is of, at its left: its picture, and the round tick at its corner the person sets as it is done. */
function Picture({ src, ticked, onTick, what, children }: { src?: string; ticked?: boolean; onTick?: (on: boolean) => void; what: string; children?: ReactNode }) {
  return (
    <span className="relative size-10 shrink-0">
      <span className={cn("grid size-10 place-items-center overflow-hidden rounded-md text-muted-foreground", src ? LIT : "bg-surface-3")}>{src ? <img src={src} alt="" className="size-10" draggable={false} /> : children}</span>
      {onTick && (
        <button
          type="button"
          role="checkbox"
          aria-checked={!!ticked}
          aria-label={`${what}: done`}
          title={ticked ? "Done. Click to take the tick off" : "Tick it off when it is done"}
          onClick={(e) => {
            e.stopPropagation();
            onTick(!ticked);
          }}
          // Drawn small and pressed large: a thumb takes the corner of the picture with it.
          className="absolute -right-2 -bottom-2 grid size-7 cursor-pointer place-items-center rounded-full outline-none focus-visible:[box-shadow:var(--focus)] pointer-coarse:-right-3.5 pointer-coarse:-bottom-3.5 pointer-coarse:size-control"
        >
          <span className={cn("grid size-4 place-items-center rounded-full ring-2 ring-surface transition-colors", ticked ? "bg-primary-strong text-primary-foreground" : "border border-dim bg-surface")}>{ticked && <CheckIcon className="size-3" strokeWidth={3} />}</span>
        </button>
      )}
    </span>
  );
}

/** One of the panel's headings: what is made or done, its picture, how many steps, and under it what goes with it. The one playing stands out. */
function Group({ title, count, picture, current, ticked, onTick, onOpen, children }: { title: string; count: number; picture?: string; current: boolean; ticked: boolean; onTick: (on: boolean) => void; onOpen?: () => void; children?: ReactNode }) {
  return (
    <li data-testid="making-group" data-current={current || undefined} className={cn("space-y-2 rounded-lg p-2 transition-colors", current ? "bg-surface-2 ring-1 ring-border" : "hover:bg-surface-2/60")}>
      <div className="flex items-center gap-3">
        <Picture src={picture} ticked={ticked} onTick={onTick} what={title} />
        <button type="button" onClick={onOpen} disabled={!onOpen} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left disabled:cursor-default pointer-coarse:min-h-control">
          <span className="min-w-0 flex-1 text-balance font-medium">{title}</span>
          <span className="shrink-0 text-meta text-muted-foreground tabular-nums">{plural(count, "step")}</span>
        </button>
      </div>
      {children}
    </li>
  );
}

/** One numbered step, by its place on the line of time: its words, and what more it says while it is the one playing. */
function Numbered({ as: As = "div", chapter, current, title, onOpen, ticked, onTick, children }: { as?: "div" | "li"; chapter: Chapter; current: boolean; title: string; onOpen?: () => void; ticked?: boolean; onTick?: (on: boolean) => void; children?: ReactNode }) {
  const row = useRef<HTMLElement>(null);
  useEffect(() => {
    // The first is near the top, where the tools and the shopping are read before it.
    if (current && chapter.number > 1) row.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [current, chapter]);
  return (
    <As ref={row as never} aria-current={current ? "step" : undefined} data-testid="making-step" className="flex scroll-my-14 items-start gap-3 py-1.5 pointer-coarse:py-2.5">
      <span className="flex w-10 shrink-0 justify-center">
        <span className={cn("grid size-6 place-items-center rounded-full text-meta tabular-nums transition-colors", current ? "bg-foreground font-semibold text-background" : "text-muted-foreground")}>{chapter.number}</span>
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <button type="button" onClick={onOpen} disabled={!onOpen} className={cn(THUMB, "w-full cursor-pointer text-left disabled:cursor-default", current ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground")}>
          {title}
        </button>
        {children && <div className="mt-1 text-muted-foreground">{children}</div>}
      </div>
      {onTick && (
        <button
          type="button"
          role="checkbox"
          aria-checked={!!ticked}
          aria-label={`Step ${chapter.number}: done`}
          title={ticked ? "Done. Click to take the tick off" : "Tick it off when it is done"}
          onClick={() => onTick(!ticked)}
          className="-m-1 grid size-8 shrink-0 cursor-pointer place-items-center rounded-full outline-none focus-visible:[box-shadow:var(--focus)] pointer-coarse:-m-2 pointer-coarse:size-control"
        >
          <span className={cn("grid size-4 place-items-center rounded-full transition-colors", ticked ? "bg-primary-strong text-primary-foreground" : "border border-border-strong hover:border-dim")}>{ticked && <CheckIcon className="size-3" strokeWidth={3} />}</span>
        </button>
      )}
    </As>
  );
}

const Linked = ({ children, ...props }: { children: ReactNode; onClick: () => void; title?: string; "aria-expanded"?: boolean }) => (
  <button type="button" className={cn(THUMB, "cursor-pointer whitespace-nowrap text-meta text-muted-foreground underline decoration-dim underline-offset-4 hover:text-foreground")} {...props}>
    {children}
  </button>
);

/** What a group is made from: the build's exact shapes, and where it is printed the slicer's own file. Both hold every piece of the part. */
function Downloads({ sessionId, printed }: { sessionId: string; printed: boolean }) {
  const files = [
    ...(printed ? [{ id: BAMBU_EXPORT.id, name: "Print file (3MF)", says: "Every plate laid out, for Bambu Studio or OrcaSlicer" }] : []),
    { id: STEP.id, name: "STEP", says: "Every piece as an exact shape, for a workshop or CAD" },
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" className="bg-foreground text-background hover:bg-foreground/85">
          Download
          <ChevronDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 border-border-strong bg-surface-2">
        {files.map((f) => (
          <DropdownMenuItem key={f.id} asChild>
            <a href={exportPath(sessionId, f.id)} download className="flex-col items-start gap-0">
              <span>{f.name}</span>
              <span className="text-meta text-muted-foreground">{f.says}</span>
            </a>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A row that opens to a list, above the steps: the tools, the shopping. */
function Opening({ picture, title, count, children }: { picture: ReactNode; title: string; count: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="rounded-lg p-2 hover:bg-surface-2/60">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full cursor-pointer items-center gap-3 text-left">
        <Picture what={title}>{picture}</Picture>
        <span className="min-w-0 flex-1 font-medium">{title}</span>
        <span className="text-meta text-muted-foreground tabular-nums">{count}</span>
        <ChevronRightIcon className={cn("size-4 text-dim transition-transform", open && "rotate-90")} />
      </button>
      {open && <div className="mt-2 space-y-2">{children}</div>}
    </li>
  );
}

function Tools({ plan, pictures, ticks }: { plan: MakingPlan; pictures: Pictures; ticks: Ticks }) {
  return (
    <Opening picture={<WrenchIcon className="size-5" />} title="Tools" count={String(plan.tools.length)}>
      <ul className="space-y-2">
        {plan.tools.map((t) => (
          <li key={t.id} className="flex items-center gap-3">
            <Picture src={t.kind && pictures.get(toolPicture(t.kind))} what={t.name} ticked={ticks.done(assembleTickKey.tool(t.id))} onTick={(on) => ticks.tick([assembleTickKey.tool(t.id)], on)}>
              <WrenchIcon className="size-4" />
            </Picture>
            <span className="min-w-0 flex-1">
              {t.name}
              <span className="block text-dim text-meta">{t.notes}</span>
            </span>
          </li>
        ))}
      </ul>
    </Opening>
  );
}

const STANDS: Record<MakingBuy["purchase"], string> = { buy: "", shipping: "on its way", have: "have it" };

/** What is bought, as the Print tab's shopping list has it: what is still to buy first, with copy/shop actions inside the expanded list. */
function Shopping({ buy, shop }: { buy: readonly MakingBuy[]; shop: Props["shop"] }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copyState === "idle") return;
    const t = setTimeout(() => setCopyState("idle"), 2500);
    return () => clearTimeout(t);
  }, [copyState]);
  const wanted = buy.filter((b) => b.purchase === "buy");
  const text = wanted.map((b) => `${b.count} × ${b.name}${b.url ? ` ${b.url}` : ""}`).join("\n");
  return (
    <Opening picture={<ListChecksIcon className="size-5" />} title="What to buy" count={wanted.length ? plural(wanted.length, "item") : "you have it all"}>
      {wanted.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-[52px]">
          <Button
            type="button"
            size="sm"
            className="bg-foreground text-background hover:bg-foreground/85 hover:text-background"
            onClick={() => void copyToClipboard(text).then((ok) => setCopyState(ok ? "copied" : "failed"))}
          >
            {copyState === "copied" ? <CheckIcon /> : copyState === "failed" ? <CircleAlertIcon className="text-warning" /> : <CopyIcon />}
            <span aria-live="polite">{copyState === "copied" ? "Copied!" : copyState === "failed" ? "Copy failed" : "Copy list"}</span>
          </Button>
          {wanted.some((b) => !b.url) && (
            <Linked onClick={shop.ask} title={shop.copied ? "Copies a request for your agent to find a shop's page for each" : "Asks the agent to find a shop's page for each"}>
              Find where to buy
            </Linked>
          )}
        </div>
      )}
      <ul className="space-y-2">
        {[...wanted, ...buy.filter((b) => b.purchase !== "buy")].map((b) => (
          <li key={b.name} className="flex items-baseline gap-2 pl-[52px]">
            <span className={cn("min-w-0 flex-1", b.purchase !== "buy" && "text-muted-foreground")}>
              {b.url ? (
                <a href={b.url} target="_blank" rel="noreferrer" className="underline decoration-dim underline-offset-4 hover:text-primary">
                  {b.name}
                  <ExternalLinkIcon className="ml-1 inline size-3 text-dim" />
                </a>
              ) : (
                b.name
              )}
              {STANDS[b.purchase] && <span className="ml-1.5 inline-block shrink-0 whitespace-nowrap text-dim text-meta">{STANDS[b.purchase]}</span>}
            </span>
            <span className="text-muted-foreground tabular-nums">×{b.count}</span>
          </li>
        ))}
      </ul>
    </Opening>
  );
}

const MADE: Record<Process, string> = { print: "Printed", laser: "Cut from a sheet", mill: "Milled", mold: "Molded", hand: "Made by hand", buy: "Bought" };

/** Each part by itself: its picture, how many, how it comes to be, and the steps it is in, each a way there. */
function Parts({ plan, play, pictures }: Props) {
  const { chapters } = play.line;
  const purchase = new Map(plan.buy.map((b) => [b.name, b.purchase]));
  const inSteps = (p: MakingPiece) => {
    const solids = new Set(play.bodies.filter((b) => b.piece === p.id).flatMap((b) => b.solids));
    return chapters.filter((c) => c.group?.makes.some((m) => m.id === p.id) || c.step?.about.some((i) => solids.has(i)) || (c.step?.pause !== undefined && solids.has(c.step.pause.host)));
  };
  const [made, bought] = [plan.pieces.filter((p) => p.process !== "buy"), plan.pieces.filter((p) => p.process === "buy" && !p.fixed)];
  return ([["Made", made], ["Bought", bought]] as const).map(
    ([title, pieces]) =>
      pieces.length > 0 && (
        <section key={title} aria-label={title} className="mb-2">
          <h3 className="px-2 pt-1 pb-1.5 text-meta text-muted-foreground">{title}</h3>
          <ul>
            {pieces.map((p) => {
              const status = title === "Bought" ? STANDS[purchase.get(p.name) ?? "buy"] : "";
              return (
                <li key={p.id} data-testid="making-part" className="flex items-center gap-3 rounded-lg p-2 hover:bg-surface-2/60">
                  <span className={cn("grid size-14 shrink-0 place-items-center overflow-hidden rounded-md", LIT)}>{pictures.get(p.id) && <img src={pictures.get(p.id)} alt="" className="size-14" draggable={false} />}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">
                      {said(p.name)}
                      {status && <span className="ml-1.5 inline-block shrink-0 whitespace-nowrap font-normal text-dim text-meta">{status}</span>}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-1.5 text-meta text-muted-foreground">
                      {title === "Made" && MADE[p.process]}
                      {inSteps(p).map((c) => (
                        <button key={c.number} type="button" title={c.title} onClick={() => play.goTo(c.number - 1)} className="cursor-pointer rounded bg-surface-3 px-1.5 py-0.5 tabular-nums hover:text-foreground pointer-coarse:h-control pointer-coarse:px-3">
                          Step {c.number}
                        </button>
                      ))}
                    </span>
                  </span>
                  <span className="text-muted-foreground tabular-nums">×{p.count}</span>
                </li>
              );
            })}
          </ul>
        </section>
      ),
  );
}

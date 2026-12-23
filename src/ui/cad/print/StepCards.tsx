import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { Popover } from "@platform/ui/popover.tsx";
import { Response } from "@platform/ui/Response.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { Card } from "../../../cad/print/steps";
import { fmt } from "@platform/shared/fmt.ts";
import type { PanelParam } from "../../../shared/types";
import { useHeldWrites } from "@platform/ui/held.ts";
import type { PanelEdits } from "../../state/panel";
import { ParamRow } from "../../workbench/ParamRow";
import { sendJson } from "@platform/ui/fetch.ts";

/**
 * The Print tab's steps as cards, in working order (StepsView.tsx lays
 * them out in their groups): what comes before printing, each plate to print and
 * each pause in it, then how-to-print.md's other steps, live (cad/print/steps.ts) — the
 * passages for the settings the part has, each `{name}` its value now, and
 * each setting named in italics — `*Magnet size*` — its control, turned
 * right there. A turn goes on the
 * inspector's queue as the panel's do (state/panel.ts): one version per
 * choice or drag, Undo taking it back, and the steps follow the part as it
 * builds — a parameter's value at once, what the program echoes and the
 * pictures once the build is in. Each card has a tick box, kept with the
 * document as the BOM's lists are (useTicks), and one picture, which opens
 * full width.
 */

/** What a setting in the text reads: the controls and their edits. */
const Live = createContext<{ edits: PanelEdits; busy: boolean } | null>(null);

/** The settings the steps name, live, for every card under it. */
export function LiveSettings({ edits, busy, children }: { edits: PanelEdits; busy: boolean; children: ReactNode }) {
  return <Live.Provider value={{ edits, busy }}>{children}</Live.Provider>;
}

/** The name a card's tick is kept by: a plate by its number, a pause by its plate's and its own, a step by its heading. */
export const stepKey = {
  plate: (plate: number) => `plate ${plate}`,
  pause: (plate: number, pause: number) => `plate ${plate} pause ${pause}`,
  step: (title: string) => `step ${title}`,
};

/**
 * The ticks as the document keeps them (print's key, cad/print/routes.ts), with the ones
 * made here shown at once until the view has them in (useHeldWrites): a view
 * written before a tick landed does not take it back, and one written after,
 * from here or another device, shows what it says. Starting over unticks
 * every step and says which were ticked, which `restore` ticks again in one
 * request (the tab's Undo), so a reload straight after keeps them all.
 */
export function useTicks(sessionId: string, ticked: string[] | undefined, rev: number | undefined) {
  const here = useHeldWrites<boolean>(rev);
  // Kept alive, so a tick sent as the page is left or reloaded still lands.
  const send = (step: string | string[] | null, done: boolean) => () =>
    sendJson(`/api/session/${encodeURIComponent(sessionId)}/print`, { step, done }, { keepalive: true });
  const done = (key: string) => here.held(key) ?? (ticked ?? []).includes(key);
  return {
    done,
    tick: (key: string, on: boolean) => here.write({ [key]: on }, send(key, on)),
    clear: (): string[] => {
      const all = [...new Set([...(ticked ?? []), ...here.keys])];
      here.write(Object.fromEntries(all.map((k) => [k, false])), send(null, false));
      return all.filter(done);
    },
    restore: (keys: string[]) => {
      if (!keys.length) return;
      here.write(Object.fromEntries(keys.map((k) => [k, true])), send(keys, true));
    },
  };
}

type Ticks = ReturnType<typeof useTicks>;

interface CardProps {
  /** Its place in the working order, from 1. */
  n: number;
  title: ReactNode;
  /** Beside the title, at the right: a plate's print time. */
  aside?: ReactNode;
  /** What the app knows of it: a plate's pieces, where a pause is. */
  facts?: ReactNode;
  /** The words under the heading, as Markdown, live. */
  body?: string;
  /** Its picture: an address or a data URL, and what it shows. */
  picture?: { src: string; alt: string } | null;
  /** The tick's name (stepKey) and the ticks. */
  tick: string;
  ticks: Ticks;
  testid: string;
}

/** One step: its tick box, its picture, its number and heading, and at most a few words. */
export function StepCard({ n, title, aside, facts, body, picture, tick, ticks, testid }: CardProps) {
  const done = ticks.done(tick);
  const [large, setLarge] = useState(false);
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [picture?.src]);
  const shown = picture && !broken ? picture : null;
  return (
    <div className="border-border/70 border-b px-3 py-2.5" data-testid={testid} data-done={done || undefined}>
      <div className="flex gap-3">
        <input type="checkbox" aria-label={`Done: ${textOf(title)}`} checked={done} onChange={(e) => ticks.tick(tick, e.target.checked)} className="mt-1 size-4 shrink-0 cursor-pointer [accent-color:var(--accent)]" />
        {shown && (
          <button type="button" onClick={() => setLarge((l) => !l)} title={large ? "Smaller" : "Larger"} className={cn("shrink-0 self-start", done && "opacity-50")}>
            <img src={shown.src} alt={shown.alt} onError={() => setBroken(true)} className="h-[96px] w-[128px] rounded-md border border-border bg-background object-cover" />
          </button>
        )}
        <div className={cn("min-w-0 flex-1", done && "opacity-60")}>
          <p className="flex items-baseline gap-2 text-body">
            <span className="shrink-0 font-mono text-dim text-meta tabular-nums">{n}</span>
            <span className={cn("min-w-0 flex-1 font-semibold text-foreground", done && "line-through decoration-dim")}>{title}</span>
            {aside}
          </p>
          {facts}
          {body && <Response text={body} own={OWN} className="mt-0.5 text-body text-muted-foreground" />}
        </div>
      </div>
      {shown && large && (
        <button
          type="button"
          onClick={() => setLarge(false)}
          aria-label={`Collapse ${shown.alt}`}
          className="mt-2 block w-full cursor-zoom-out overflow-hidden rounded-md border border-border bg-background"
        >
          <img src={shown.src} alt="" className="w-full" />
        </button>
      )}
    </div>
  );
}

/** What a setting turned in the steps came to: refused, or waiting for Render, as the panel says it; a value the program's own `assert` refused is said under its setting instead (ParamRow `limit`). */
export function EditsSaid({ edits, busy }: { edits: PanelEdits; busy: boolean }) {
  return (
    <>
      {edits.error && (
        <div role="alert" className="mx-3 my-2 whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 font-mono text-destructive text-meta">
          Not applied — the document is unchanged. {edits.error.text}
        </div>
      )}
      {edits.unrendered && (
        <div className="mx-3 my-2 flex items-center gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-meta text-muted-foreground">
          <span className="flex-1">Changes wait for Render.</span>
          <Button size="xs" disabled={busy || edits.working} onClick={edits.renderStaged}>
            Render{edits.waiting ? <span className="tabular-nums opacity-70">· {edits.waiting}</span> : null}
          </Button>
        </div>
      )}
    </>
  );
}

interface Props {
  /** What comes before the first step, shown as written. */
  intro?: string;
  /** Steps of how-to-print.md as cards, live (PrintTab.tsx says which go where). */
  cards: Card[];
  /** The first card's number in the working order. */
  from: number;
  /** The address of a step's picture, from what its picture line names. */
  pictureOf: (spec: string) => string;
  ticks: Ticks;
}

/** Steps of how-to-print.md, a card each. */
export function Steps({ intro, cards, from, pictureOf, ticks }: Props) {
  return (
    <>
      {intro && <Response text={intro} own={OWN} className="border-border/70 border-b px-3 py-2 text-body" />}
      {cards.map((c, i) => (
        <StepCard key={`${i} ${c.title}`} n={from + i} title={plain(c.title)} body={c.body} picture={c.picture !== undefined ? { src: pictureOf(c.picture), alt: `Step ${from + i}: ${plain(c.title)}` } : null} tick={stepKey.step(c.title)} ticks={ticks} testid="print-step" />
      ))}
    </>
  );
}

/** A heading as text: Markdown's emphasis and escapes taken off. */
export const plain = (s: string) => s.replace(/\*\*|__|`/g, "").replace(/\\(.)/g, "$1");

/** Words in italics: a setting's control when they are its heading, else italics. */
function Emphasis({ children }: { children?: ReactNode }) {
  const live = useContext(Live);
  const said = textOf(children).trim().toLowerCase().replace(/\s+/g, " ");
  const p = live?.edits.shown.params.find((x) => x.heading.toLowerCase().replace(/\s+/g, " ") === said);
  return p && live ? <Setting p={live.edits.valued(p)} /> : <em className="italic">{children}</em>;
}

const OWN = { em: Emphasis };

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return "";
}

/**
 * A setting in a sentence: its heading, then its value to change — a choice
 * picked in place, a switch ticked in place, anything else in the panel's
 * own control, opened from its value.
 */
function Setting({ p }: { p: PanelParam }) {
  const { edits, busy } = useContext(Live)!;
  const v = p.value;
  const chip = "rounded-md border border-primary/40 bg-primary/10 px-1.5 text-primary hover:bg-primary/15 disabled:opacity-50";
  const name = <span className="font-medium text-foreground">{p.heading}</span>;
  if (p.options && (v.kind === "number" || v.kind === "string")) {
    return (
      <span className="inline-flex items-baseline gap-1" data-setting={p.name}>
        {name}
        <select
          aria-label={p.heading}
          value={v.value}
          disabled={busy}
          onChange={(e) => {
            edits.setValue(p, v.kind === "number" ? { kind: "number", value: Number(e.target.value) } : { kind: "string", value: e.target.value });
            setTimeout(() => edits.commit(p), 0);
          }}
          className={cn(chip, "h-6 cursor-pointer py-0 text-body outline-none")}
        >
          {p.options.map((o) => (
            <option key={String(o.value)} value={v.kind === "number" ? Number(o.value) : String(o.value)}>
              {o.label}
            </option>
          ))}
        </select>
      </span>
    );
  }
  if (v.kind === "bool") {
    return (
      <label className={cn(chip, "inline-flex cursor-pointer items-center gap-1.5")} data-setting={p.name}>
        <input
          type="checkbox"
          checked={v.value}
          disabled={busy}
          onChange={(e) => {
            edits.setValue(p, { kind: "bool", value: e.target.checked });
            setTimeout(() => edits.commit(p), 0);
          }}
          className="size-3.5 cursor-pointer"
        />
        <span className="font-medium text-foreground">{p.heading}</span>
      </label>
    );
  }
  const shown = v.kind === "number" ? `${fmt(v.value, 4)}${p.unit ? ` ${p.unit}` : ""}` : v.kind === "vector" ? v.values.map((n) => fmt(n, 4)).join(" × ") : v.value;
  const baseline = p.was !== undefined ? `Back to ${p.was}. Undo brings this value back.` : undefined;
  return (
    <span className="inline-flex items-baseline gap-1" data-setting={p.name}>
      {name}
      <Popover
        label={
          <>
            {p.color && <span className="mr-1 inline-block size-2.5 rounded-sm border border-border-strong" style={{ background: shown }} />}
            <span className="font-mono">{shown}</span>
            <ChevronDownIcon className="ml-0.5 inline size-3" />
          </>
        }
        title={`Change ${p.heading}`}
        className={cn(chip, "inline-flex items-center text-body")}
        panelClassName="w-80 px-3"
      >
        <ParamRow p={p} disabled={busy} resetTitle={baseline} onReset={() => edits.reset({ op: "reset", name: p.name })} onChange={(next) => edits.setValue(p, next)} onCommit={() => edits.commit(p)} onCancel={() => edits.cancel(p)} onRange={(r) => edits.setRange(p, r)} limit={edits.limits.get(p.name)} />
      </Popover>
    </span>
  );
}

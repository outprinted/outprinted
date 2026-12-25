import { stopSignal } from "../../engine/build/stop";
import type { Build } from "../../engine/build/state";
import { formatValue, inferRange, isColor, type PanelNote, type Param, paramValueOf, type Reading } from "../../engine/params/params";
import { shortened } from "@platform/shared/fmt.ts";
import type { ParamValue } from "../../shared/types";
import { readsName } from "../build123d/program";
import { refusal as pythonRefusal } from "../build123d/run";
import * as cadOps from "../ops";
import { isPrintParam } from "../print/group";
import type { PrintedAs } from "../print/settings";
import { PRINT_WALL } from "../shapes";

type Measured = Awaited<ReturnType<typeof cadOps.measured>>;
type BodyInfo = NonNullable<Measured["bodyDetail"]>[number];
type Otherwise = NonNullable<Measured["otherwise"]>;
type Sat = Otherwise["pieces"][number]["with"][number]["now"];

/** `guessed`: observation at an inferred range end, not counted as a program fault. */
export type FaultKind = "dead" | "gated" | "broke" | "empty" | "nonmanifold" | "bodies" | "sitting" | "moves" | "thin" | "refused" | "guessed" | "unfinished";

const INFO_FAULTS: ReadonlySet<FaultKind> = new Set(["gated", "unfinished", "moves"]);

/** Whether a fault counts as a warning in the parameter panel and status bar (includes `guessed`). */
export const isPanelFault = (f: { kind: FaultKind }): boolean => !INFO_FAULTS.has(f.kind);

/** Whether a fault fails the completion gate and `check_params` (excludes `guessed`). */
export const isGateFault = (f: { kind: FaultKind }): boolean => f.kind !== "guessed" && !INFO_FAULTS.has(f.kind);

export interface Fault {
  kind: FaultKind;
  message: string;
  refusal?: Refused;
}

/** A value refused by the program's own assertion. */
export interface Refused {
  value: string;
  why: string;
  line?: number;
}

export interface Sample extends Omit<Measured, "faults" | "poses" | "still"> {
  value: ParamValue;
  literal: string;
  refusal?: { why: string; line?: number };
  error?: string;
  /** Render failed by the build server rather than the program. */
  unfinished?: true;
  /** Exact build poses as one string so pose-only parameters are not flagged dead. */
  poses?: string;
  /** Bought hardware geometry signature so bought-only parameters are not flagged dead. */
  bought?: string;
  still?: Measured["still"];
  faults: Fault[];
  ms: number;
}

export interface ParamSweep {
  name: string;
  group: string;
  line: number;
  range: { min: number; max: number };
  /** True when the program explicitly declared the range annotation. */
  annotated: boolean;
  /** Numeric slider with no fixed options list. */
  slider: boolean;
  /** Enclosing setting that activated an otherwise-idle parameter (e.g. `units = "cm"`). */
  under?: string;
  samples: Sample[];
  faults: Fault[];
  /** Widest verified-sound sub-range after bisection, or null if defaults fail or unnarrowed. */
  domain: { min: number; max: number } | null;
}

export interface SweepReport {
  baseline: Sample;
  swept: ParamSweep[];
  skipped: Array<{ name: string; why: string }>;
  panel: PanelNote[];
  /** Motions that move no piece across every built setting (when the full sweep completed). */
  still: Array<{ name: string; line: number; message: string }>;
  renders: number;
  ms: number;
  budgetMs?: number;
  /** Set when any render failed due to the build server; prevents caching on disk. */
  unfinished?: true;
}

/** Whether a sweep left the program's advanced parameters. */
export const leftAdvanced = (r: SweepReport): boolean => r.skipped.some((x) => x.why === "advanced");

/** The parameters a sweep's time ran out before, or partway through. */
export const starvedIn = (r: SweepReport): SweepReport["skipped"] => r.skipped.filter((x) => /budget/.test(x.why));

export interface SweepOptions {
  budget?: number;
  timeBudgetMs?: number;
  /** Bisection steps per failing end (0 = no narrowing). */
  refine?: number;
  only?: readonly string[];
  /** The advanced parameters too, named in `only` or not: the person's own Check ranges. */
  advanced?: true;
  /** Handed the renders still under way as its time runs out, which go on until `done`: `stop` ends them. */
  left?: (stop: AbortController, done: Promise<unknown>) => void;
}

/**
 * Filter parameters worth sweeping; colors, hidden, vector, and print-driven
 * settings are skipped, and an advanced one unless the sweep names
 * parameters (`only`) or asks for them all (`advanced`): each of its renders
 * is one more for a knob few turn, so it is checked when somebody asks.
 */
export function candidates(params: readonly Param[], { only, advanced }: Pick<SweepOptions, "only" | "advanced"> = {}): { sweep: Param[]; skipped: Array<{ name: string; why: string }> } {
  const sweep: Param[] = [];
  const skipped: Array<{ name: string; why: string }> = [];
  for (const p of params) {
    if (p.hidden) skipped.push({ name: p.name, why: "hidden" });
    else if (isColor(p)) skipped.push({ name: p.name, why: "color" });
    else if (isPrintParam(p)) skipped.push({ name: p.name, why: "print setting" });
    else if (p.advanced && !advanced && !only?.length) skipped.push({ name: p.name, why: "advanced" });
    else if (p.value.kind === "vector") skipped.push({ name: p.name, why: "vector" });
    else sweep.push(p);
  }
  return { sweep, skipped };
}

/** Values to sweep for a parameter: range ends for sliders, opposite state for bools, all other options for choices. */
export function valuesFor(p: Param): ParamValue[] {
  if (p.value.kind === "bool") return [{ kind: "bool", value: !p.value.value }];
  if (p.value.kind === "string") {
    const others = (p.options ?? []).map((o) => String(o.value)).filter((v) => v !== (p.value as { value: string }).value);
    return others.map((value) => ({ kind: "string", value }));
  }
  if (p.value.kind !== "number") return [];
  if (p.options?.length) {
    const here = p.value.value;
    return p.options
      .map((o) => Number(o.value))
      .filter((v) => Number.isFinite(v) && v !== here)
      .map((value) => ({ kind: "number", value }));
  }
  const r = inferRange(p);
  const here = p.value.value;
  const ends = [r.min, r.max].filter((v) => Math.abs(v - here) > 1e-9);
  return Array.from(new Set(ends)).map((value) => ({ kind: "number", value }));
}

/** What promised the swept values; undefined for a slider with an inferred range. */
export function offeredBy(p: Param): string | undefined {
  if (p.options?.length) return "choice";
  if (p.value.kind === "bool") return "toggle";
  return p.range ? "range" : undefined;
}

/** Bought hardware geometry fingerprint extracted from build metadata, if any bought parts exist. */
function boughtOf(kept: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const made = kept?.made as { boughtSig?: string; bought?: number; marked?: unknown } | undefined;
  return made?.boughtSig ?? (made?.bought ? JSON.stringify({ bought: made.bought, marked: made.marked }) : undefined);
}

/** Render one program variant and measure it against an optional baseline. */
export async function measure(code: string, value: ParamValue, literal: string, as: PrintedAs, against?: Sample, signal = stopSignal()): Promise<Sample> {
  let r: Awaited<ReturnType<typeof cadOps.setting>>;
  try {
    r = await cadOps.setting(code, literal, as, against?.sitting ?? null, signal, against?.ms);
  } catch (e) {
    return byMachine(unmeasured(value, literal, 0), e);
  }
  const base = unmeasured(value, literal, r.ms);
  if (!r.ok || !r.made) {
    const refusal = pythonRefusal(r.errors);
    return {
      ...base,
      ...(refusal ? { refusal } : {}),
      error: r.errors[0]?.slice(0, 320),
      ...(r.unfinished
        ? { unfinished: true as const, faults: [notRendered(literal, r.errors[0] ?? "the box did not carry it through")] }
        : { faults: refusal ? [] : [{ kind: "broke" as const, message: `${literal}: ${shortened(r.errors[0] ?? "render failed", 280)}` }] }),
    };
  }
  const [{ result: measured, ms }] = r.made;
  const bought = boughtOf(r.kept);
  return { ...base, ...measured, poses: r.poses, still: r.still, ...(bought !== undefined ? { bought } : {}), ...(measured.volume === undefined ? {} : { ms: r.ms + ms }) };
}

export const unmeasured = (value: ParamValue, literal: string, ms: number): Sample => ({ value, literal, ok: false, faults: [], ms });

export function byMachine(sample: Sample, why: unknown): Sample {
  const error = (why instanceof Error ? why.message : String(why)).slice(0, 200);
  return { ...sample, error, unfinished: true, faults: [notRendered(sample.literal, error)] };
}

const notRendered = (literal: string, why: string): Fault => ({
  kind: "unfinished",
  // What a run says after its dash is how to repair a program, which this is not the program's to do.
  message: `${literal}: not rendered by the build server (${why.split(" — ")[0]!.slice(0, 120)}), which says nothing of the program`,
});

/** Measure an already-built program without re-rendering it. */
export async function measuredBuild(build: Build, value: ParamValue, literal: string, as: PrintedAs): Promise<Sample> {
  const sample = unmeasured(value, literal, build.ms);
  try {
    const bought = boughtOf(build.read);
    return { ...sample, ...(await cadOps.measured(build, literal, as)), ...(bought !== undefined ? { bought } : {}) };
  } catch (e) {
    return byMachine(sample, e);
  }
}

/** Fragments present in `s` whose volume matches none of the baseline's bodies. */
function newFragments(s: Sample, baseline: Sample): BodyInfo[] {
  const bodies = s.bodyDetail;
  if (!bodies?.length) return [];
  const before = baseline.bodyDetail ?? [];
  return bodies.filter((b) => b.fragment && !before.some((was) => Math.abs(was.volume - b.volume) <= Math.max(0.05 * b.volume, 0.01)));
}

const piecesOf = (s: Sample): BodyInfo[] => (s.bodyDetail ?? []).filter((b) => !b.insert && !b.fragment);
const mm = (x: number) => (x < 1 ? x.toFixed(2) : x < 10 ? x.toFixed(1) : String(Math.round(x)));
const mm3 = (v: number) => (v < 10 ? v.toFixed(1) : String(Math.round(v)));
const percent = (x: number) => (x < 0.01 ? "under 1%" : `${Math.round(x * 100)}%`);

const sitsNow = (p: Sat, other: string) =>
  p.sits === "shares" ? `shares ${mm3(p.shared)} mm³ with ${other}` : p.sits === "touches" ? `touches ${other}` : `is ${mm(p.gap)} mm from ${other}`;

const satThen = (p: Sat | undefined, { near, contact }: Otherwise) =>
  !p
    ? `more than ${near} mm from it at the defaults`
    : p.sits === "shares"
      ? `sharing ${mm3(p.shared)} mm³ with it at the defaults`
      : p.sits === "touches"
        ? `within ${contact} mm of it at the defaults`
        : `${mm(p.gap)} mm from it at the defaults`;

function sitsSince({ now, was, other, through, added }: Otherwise["pieces"][number]["with"][number], held: Otherwise): string {
  const at = sitsNow(now, other);
  if (through) return `${at}, held to it by ${through} at the defaults, which this setting leaves out`;
  if (added) return `${at}${now.of ? `, ${percent(now.shared / now.of.volume)} of ${now.of.piece}` : ""}, where the defaults have no ${added}`;
  if (!now.of || !was?.of) return `${at}, ${satThen(was, held)}`;
  const then = percent(was.shared / was.of.volume) + (was.of.piece === now.of.piece ? "" : ` of ${was.of.piece}`);
  return `${at}, ${percent(now.shared / now.of.volume)} of ${now.of.piece}, where it was ${then} at the defaults`;
}

function sittingFaults(s: Sample, kind: FaultKind, guessed: string): Fault[] {
  const otherwise = s.otherwise;
  if (!otherwise) return [];
  const { pieces, moves, detached } = otherwise;
  const said = pieces.map(
    ({ piece, with: w }) =>
      `${piece} ${w
        .slice(0, 3)
        .map((x) => sitsSince(x, otherwise))
        .join("; ")}${w.length > 3 ? `; and sits otherwise with ${w.length - 3} more` : ""}`,
  );
  if (said.length > 3) said.splice(2, said.length, `${said[2]}; and ${pieces.length - 3} more pieces sit otherwise than at the defaults`);
  const faults: Fault[] = said.map((text) => ({
    kind: moves ? "moves" : kind,
    message: `${s.literal}${guessed}: ${moves ? "moves pieces apart and changes none of them — " : ""}${text}`,
  }));
  for (const d of detached ?? []) {
    const loose = d.loose.slice(0, 3).map((l) => `${l.label ?? (l.color ? `the ${l.color} insert` : "an insert")} at (${l.at.join(", ")}) is ${mm(l.gap)} mm from the rest of it`);
    faults.push({
      kind,
      message: `${s.literal}${guessed}: ${d.piece} comes apart into ${d.parts} disconnected parts, ${d.was} at the defaults — ${loose.join("; ")}${d.loose.length > loose.length ? `; and ${d.loose.length - loose.length} more` : ""}`,
    });
  }
  return faults;
}

/** Compare a sample against its baseline and return all faults or inferred-range observations. */
export function judge(s: Sample, baseline: Sample, offers: string | undefined): Fault[] {
  const annotated = !!offers;
  if (s.unfinished) return s.faults;
  if (s.refusal) {
    // Only a refusal inside a declared range/choice/toggle is a self-contradiction.
    return annotated ? [...s.faults, refusedFault(s.literal, s.refusal, offers)] : s.faults;
  }
  const of = (kind: FaultKind): FaultKind => (annotated ? kind : "guessed");
  const guessed = annotated ? "" : " (a range the panel guessed; the program writes none)";
  const faults = annotated ? [...s.faults] : s.faults.map((f) => ({ kind: of(f.kind), message: f.message.replace(s.literal, s.literal + guessed) }));
  if (!s.ok) return faults;
  if (s.manifold === false) faults.push({ kind: of("nonmanifold"), message: `${s.literal}${guessed}: not a closed surface` });

  const now = piecesOf(s).length;
  if (piecesOf(baseline).length === 1 && now > 1) {
    const where = (s.bodyDetail ?? []).filter((b) => !b.insert).slice(0, 3).map((b) => `${Math.round(b.volume)} mm³ ${b.where}`);
    faults.push({ kind: of("bodies"), message: `${s.literal}${guessed}: the part comes apart into ${now} pieces${where.length ? ` — ${where.join("; ")}` : ""}` });
  }
  const fresh = newFragments(s, baseline);
  if (fresh.length) {
    faults.push({
      kind: of("bodies"),
      message: `${s.literal}${guessed}: ${fresh.length === 1 ? "a stray body" : `${fresh.length} stray bodies`} left by a cut, not there at the defaults — ${fresh
        .slice(0, 2)
        .map((b) => `${Math.round(b.volume * 10) / 10} mm³ ${b.where}`)
        .join("; ")}`,
    });
  }
  faults.push(...sittingFaults(s, of("sitting"), guessed));
  if (baseline.tooThin === undefined && s.tooThin !== undefined) {
    faults.push({
      kind: of("thin"),
      message: `${s.literal}${guessed}: a wall down to ${s.tooThin.toFixed(2)} mm, thinner than a printer makes (${PRINT_WALL.line} mm sideways, one layer up and down)`,
    });
  }
  return faults;
}

const refusedFault = (literal: string, { why, line }: NonNullable<Sample["refusal"]>, offers: string): Fault => ({
  kind: "refused",
  message: `${literal}: the program refuses what its ${offers} offers — ${why}${line ? `, at line ${line}` : ""}`,
  refusal: { value: literal.replace(/^\S+ = /, ""), why, ...(line ? { line } : {}) },
});

/** Exact geometry fingerprint equality (1e-9 float tolerance) to avoid false-positive "dead" reports. */
export function identical(a: Sample, b: Sample): boolean {
  if (!a.ok || !b.ok || a.volume === undefined || b.volume === undefined) return false;
  const near = (x: number | undefined, y: number | undefined) =>
    x !== undefined && y !== undefined && Math.abs(x - y) <= Math.max(1e-9, Math.abs(x) * 1e-9);
  return (
    near(a.volume, b.volume) &&
    (a.size ?? []).every((v, i) => near(v, b.size?.[i])) &&
    (a.centroid ?? []).every((v, i) => near(v, b.centroid?.[i])) &&
    (a.spread ?? []).every((v, i) => near(v, b.spread?.[i])) &&
    a.triangles === b.triangles &&
    (a.colors ?? []).join() === (b.colors ?? []).join() &&
    (a.supports ?? []).length === (b.supports ?? []).length &&
    (a.supports ?? []).every((support, i) => support.every((v, k) => near(v, b.supports?.[i]?.[k]))) &&
    a.poses === b.poses &&
    a.bought === b.bought &&
    (a.bodyDetail ?? []).length === (b.bodyDetail ?? []).length &&
    (a.bodyDetail ?? []).every((body, i) => near(body.volume, b.bodyDetail?.[i]?.volume))
  );
}

/** Non-default values of a control used to activate a gated parameter. */
export function alternatives(c: Param): ParamValue[] {
  if (c.options?.length) return c.options.map((o) => paramValueOf(o.value, c.value)).filter((v): v is ParamValue => !!v && formatValue(v) !== formatValue(c.value));
  if (c.value.kind === "bool") return [{ kind: "bool", value: !c.value.value }];
  if (c.value.kind === "number") {
    const r = inferRange(c);
    return [r.min, r.max].filter((v) => v !== (c.value as { value: number }).value).map((value) => ({ kind: "number", value }));
  }
  return [];
}

/** True when the program reads the parameter besides declaring it, as its code does: a comment or a string naming it reads nothing. */
export const mentioned = (read: Reading, p: Param): boolean => readsName(read, p.name);

/** True when a sample built cleanly (or was refused intentionally without fault). */
export const sound = (s: Sample) => s.faults.every((f) => f.kind === "moves") && (s.refusal || s.ok);

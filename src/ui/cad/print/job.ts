import { keepPreviousData, queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useHeldWrites } from "@platform/ui/held.ts";
import { getJson, sendJson } from "@platform/ui/fetch.ts";
import { useKeptSwitch } from "@platform/ui/keptSwitch.ts";
import { store, useStore } from "@platform/ui/store.ts";
import type { Bill, SlicesSaid } from "../../../cad/print/bill";
import type { BomView } from "../../../cad/print/bom/types";
import { changeChoices, type ChoicesChange, laidOutBy, type PrintChoices } from "../../../cad/print/choices";
import type { PrintPlan } from "../../../cad/print/file";
import type { PresetKind, PresetsFor } from "../../../cad/print/jobs";
import { type Changed, optionOf, optionValue, PRINTER, type ValueOf } from "../../../cad/print/options";
import { type PlateSlicing, type Slices, slicesIn } from "../../../cad/print/sliced";
import { brand } from "../../../shared/built";
import type { DocumentView } from "../../../shared/types";

/**
 * A document's print as the page holds it: what the person set of it, shown
 * at once and written behind (`usePrintJob`), how it is laid out with that,
 * and what came of slicing each plate. Everything asked of the server here
 * begins with "print" in its query key, which a pick of another printer
 * asks again (Printer.tsx).
 */

const baseOf = (sessionId: string) => `/api/session/${encodeURIComponent(sessionId)}`;

/** The printed parts' bill of the build on screen: one request, whoever asks. */
export function billQuery(sessionId: string, build: string | null | undefined) {
  return queryOptions({
    queryKey: ["bom", sessionId, build],
    queryFn: () => getJson<{ bill: Bill | null }>(`${baseOf(sessionId)}/bom`),
    enabled: !!build,
    placeholderData: keepPreviousData,
  });
}

/** How the print is laid out: the printer and its plates, or why it cannot go to the printer; null with nothing to print. */
type Plan = PrintPlan | { refused: string } | null;

/** How the print is laid out, worked out again with what of the choices lays it out. */
function planQuery(sessionId: string, build: string | null | undefined, choices: PrintChoices | undefined) {
  return queryOptions({
    queryKey: ["print", "plan", sessionId, build, laidOutBy(choices)],
    queryFn: () => getJson<{ plan: Plan }>(`${baseOf(sessionId)}/print`),
    enabled: !!build,
    placeholderData: keepPreviousData,
  });
}

/** What came of slicing the print so far, as the choices have it. */
export function slicesQuery(sessionId: string, build: string | null | undefined, choices: PrintChoices | undefined) {
  return queryOptions({
    queryKey: ["print", "slices", sessionId, build, choices ?? null],
    queryFn: () => getJson<SlicesSaid>(`${baseOf(sessionId)}/print/slices`),
    enabled: !!build,
    placeholderData: keepPreviousData,
  });
}

/** The presets to pick from for the printer now; none while they are read, or where the slicer has no profile of it. */
export function usePresets(): PresetsFor | undefined {
  const said = useQuery({ queryKey: ["print", "presets"], queryFn: () => getJson<{ presets: PresetsFor | { unavailable: string } }>("/api/printer/presets"), staleTime: Infinity }).data?.presets;
  return said && "processes" in said ? said : undefined;
}

/** What a preset of the printer now sets, of the settings there are (cad/print/options.ts); none while it is read. */
export function usePresetValues(kind: PresetKind, name: string | undefined): Changed | undefined {
  return useQuery({
    queryKey: ["print", "preset", kind, name],
    queryFn: () => getJson<{ values: Changed | null }>(`/api/printer/preset?kind=${kind}&name=${encodeURIComponent(name ?? "")}`),
    enabled: !!name,
    staleTime: Infinity,
    placeholderData: keepPreviousData,
  }).data?.values ?? undefined;
}

/**
 * The settings of the whole print: the process preset they start from, what
 * each is where the person does not set it, and what it is now; the
 * printer's own and the plate it prints on among them, as what others do
 * goes by those (options.ts `idle`).
 */
export function usePrintSettings({ choices, bed }: PrintJob, plan: PrintPlan): { preset: string | undefined; under: ValueOf; now: ValueOf } {
  // One picked for another printer is here the nearest of this one's: what the plan is by.
  const preset = usePresets()?.processes.some((p) => p.name === choices.process) ? choices.process : plan.process?.name;
  const process = usePresetValues("process", preset);
  const machine = usePresetValues("machine", plan.printer ?? undefined);
  const under: ValueOf = (key) => {
    const option = optionOf(key, "print") ?? optionOf(key, "piece");
    if (!option) return key === "curr_bed_type" ? (bed ?? "") : (machine?.[key] ?? PRINTER[key] ?? "");
    const value = plan.asked[key] ?? process?.[key] ?? option.otherwise;
    return optionValue(option, value) ?? value;
  };
  return { preset, under, now: (key) => choices.changed?.[key] ?? under(key) };
}

type Setting = string | number | null;

/** A change of the choices as the settings it changes, each by where it stands: held apart, two of them are laid over the view in any order. */
function settingsIn(change: object, at: readonly string[] = []): Array<[where: string, to: Setting]> {
  return Object.entries(change).flatMap(([key, to]): Array<[string, Setting]> => (typeof to === "object" && to !== null ? settingsIn(to, [...at, key]) : [[JSON.stringify([...at, key]), to as Setting]]));
}

/** Those as the one change they are. */
function changeOf(settings: ReadonlyArray<readonly [where: string, to: Setting]>): ChoicesChange {
  const change: Record<string, unknown> = {};
  for (const [where, to] of settings) {
    const path = JSON.parse(where) as string[];
    let into = change;
    for (const key of path.slice(0, -1)) into = (into[key] ??= {}) as Record<string, unknown>;
    into[path.at(-1)!] = to;
  }
  return change;
}

/** Each setting of `of` put back to what is under it: the change that resets a piece, a filament or a process. */
export const resetOf = (of: object | undefined): Record<string, unknown> => changeOf(settingsIn(of ?? {}).map(([where]) => [where, null])) as Record<string, unknown>;

/** A slice this page asked for and waits on: of which build and choices, and the plate, from 1, none for every one. */
interface Run {
  of: string;
  plate?: number;
  stop: AbortController;
}

/** Held for the page, not the tab: a slice asked for goes on, and can be stopped, with another tab shown meanwhile. */
const runs = store<ReadonlyMap<string, readonly Run[]>>(new Map());
const NO_RUNS: readonly Run[] = [];

function setRuns(sessionId: string, change: (was: readonly Run[]) => readonly Run[]): void {
  runs.set(new Map(runs.get()).set(sessionId, change(runs.get().get(sessionId) ?? NO_RUNS)));
}

/** The builds and choices sliced as they were shown, each once, where this browser slices by itself. */
const tried = new Set<string>();

/** Where this browser keeps whether a print is sliced as it changes, and whether the settings of OrcaSlicer's advanced mode show. */
const AUTO_SLICE = `${brand().id}.autoSlice`;
const ADVANCED = `${brand().id}.advancedSettings`;

/** How often what is being sliced is asked after, ms: each plate shows as it is done. */
const SLICING_MS = 500;

/** What is known of a plate: sliced, refused, stopped, being sliced, or not sliced yet. */
export type PlateState = PlateSlicing | null;

export interface PrintJob {
  sessionId: string;
  build: string | null | undefined;
  /** What the person set of the print, what this page just wrote among it. */
  choices: PrintChoices;
  change(change: ChoicesChange): void;
  /** Why the last change was not kept. */
  unkept: string | null;
  /** Undefined until the first answer; null with nothing to print. */
  plan: Plan | undefined;
  /** The plan where the print has one. */
  laid: PrintPlan | null;
  /** Why the plan could not be worked out. */
  lost: string | undefined;
  /** What of the choices the server lays the print out by now. */
  laidBy: PrintChoices;
  slices: Slices | null;
  /** The build plate it prints on: the one picked where the printer now takes it, else the one the printer ships with, as its slices are for. */
  bed: string | undefined;
  said: SlicesSaid | undefined;
  /** Why nothing of it can be sliced. */
  unavailable: string | undefined;
  /** Both the plan and the slices are of the choices as they stand: false from a change until the server has answered for it. */
  current: boolean;
  /** A plate's state, by its place from 0. */
  at(plate: number): PlateState;
  /** Slice a plate, by its place from 0, or every one; afresh where the slicer refused it or stopped. */
  slice(plate?: number): void;
  /** Some plate is being sliced. */
  slicing: boolean;
  /** This page asked for what is being sliced, and can stop it. */
  stop: (() => void) | undefined;
  /** Why asking to slice failed. */
  failed: string | null;
  /** Sliced as it changes, in this browser; on the click alone at first, as a slice holds the box for up to minutes. */
  auto: boolean;
  switchAuto(on: boolean): void;
  /** The settings OrcaSlicer's window keeps for its advanced mode show, in this browser. */
  advanced: boolean;
  switchAdvanced(on: boolean): void;
}

/** The print of the document on screen. */
export function usePrintJob(sessionId: string, build: string | null | undefined, view: DocumentView | null): PrintJob {
  const client = useQueryClient();
  const base = baseOf(sessionId);
  const { printChoices: kept, rev } = (view ?? {}) as Partial<DocumentView> & BomView;

  const written = useHeldWrites<Setting>(rev);
  const [unkept, setUnkept] = useState<string | null>(null);
  const waiting = written.keys.length > 0;
  const shown = changeChoices(kept, changeOf(written.keys.map((where) => [where, written.held(where) as Setting])));
  const choices = ("choices" in shown ? shown.choices : kept) ?? {};
  const change = (to: ChoicesChange) => {
    setUnkept(null);
    written.write(Object.fromEntries(settingsIn(to)), async () => {
      // Kept alive, so a setting changed as the page is left still lands.
      const r = await sendJson(`${base}/print/choices`, to, { keepalive: true });
      if (!r.ok) setUnkept(((await r.clone().json().catch(() => null)) as { error?: string } | null)?.error ?? `the server answered ${r.status}`);
      return r;
    });
  };

  // Asked for as the server has the choices, not as this page has just written them: an answer is of what it is kept under.
  const asked = useQuery(planQuery(sessionId, build, kept));
  const plan = build === null ? null : asked.data?.plan;
  const laid = plan && "plates" in plan ? plan : null;

  const mine = useStore(runs, (by) => by.get(sessionId) ?? NO_RUNS);
  const slicesAsked = slicesQuery(sessionId, build, kept);
  const answer = useQuery({
    ...slicesAsked,
    refetchInterval: (q) => (mine.length || slicesIn(q.state.data?.slicing)?.plates.some((p) => p && "slicing" in p) ? SLICING_MS : false),
  });
  const said = build ? answer.data : undefined;
  const slices = slicesIn(said?.slicing);
  const unavailable = said && "unavailable" in said.slicing ? said.slicing.unavailable : undefined;
  const beds = usePresets()?.beds ?? [];
  const current = !waiting && !asked.isPlaceholderData && !answer.isPlaceholderData;

  const of = JSON.stringify(slicesAsked.queryKey);
  const [failed, setFailed] = useState<{ of: string; why: string } | null>(null);
  /** Asked for before the server has the choices as they stand: sliced once it has. */
  const [wanted, setWanted] = useState<{ plate?: number } | null>(null);
  const start = (plate?: number) => {
    const run: Run = { of, ...(plate === undefined ? {} : { plate: plate + 1 }), stop: new AbortController() };
    setFailed(null);
    setRuns(sessionId, (was) => [...was, run]);
    void sendJson(`${base}/print/slice`, run.plate === undefined ? {} : { plate: run.plate }, { signal: run.stop.signal })
      .then(async (r) => {
        const told = (await r.json()) as SlicesSaid & { error?: string };
        if (!r.ok) throw new Error(told.error ?? `the server answered ${r.status}`);
        client.setQueryData(slicesAsked.queryKey, told);
      })
      .catch((e: unknown) => {
        if (!run.stop.signal.aborted) setFailed({ of, why: e instanceof Error ? e.message : String(e) });
      })
      .finally(() => {
        setRuns(sessionId, (was) => was.filter((r) => r !== run));
        void client.invalidateQueries({ queryKey: slicesAsked.queryKey });
        // The Build it tab says each plate's time and weight too.
        void client.invalidateQueries({ queryKey: ["print", "making", sessionId] });
      });
  };
  const ready = !!slices && current;
  useEffect(() => {
    if (!wanted || !(ready || unavailable)) return;
    setWanted(null);
    if (ready) start(wanted.plate);
  }, [wanted, ready, unavailable]);

  // A slice of what the print no longer is, is of no use to anyone.
  useEffect(() => {
    if (!build) return;
    for (const run of runs.get().get(sessionId) ?? NO_RUNS) if (run.of !== of) run.stop.abort();
  }, [sessionId, build, of]);

  const [auto, switchAuto] = useKeptSwitch(AUTO_SLICE, false);
  const [advanced, switchAdvanced] = useKeptSwitch(ADVANCED, false);
  const unsliced = ready && slices.plates.some((p) => p === null);
  useEffect(() => {
    if (!auto || !unsliced || tried.has(of)) return;
    tried.add(of);
    start();
  }, [auto, unsliced, of]);

  const stop = () => {
    setWanted(null);
    for (const run of mine) run.stop.abort();
  };
  const at = (plate: number): PlateState => {
    const is = slices?.plates[plate] ?? null;
    const asking = wanted ? wanted.plate === undefined || wanted.plate === plate : mine.some((r) => r.of === of && (r.plate === undefined || r.plate === plate + 1));
    return asking && !(is && "sliced" in is) ? { slicing: true } : is;
  };
  return {
    sessionId,
    build,
    choices,
    change,
    unkept,
    plan,
    laid,
    lost: asked.error?.message,
    laidBy: laidOutBy(kept),
    slices,
    bed: choices.bed && beds.includes(choices.bed) ? choices.bed : slices?.bed,
    said,
    unavailable,
    current,
    at,
    slice: (plate) => setWanted(plate === undefined ? {} : { plate }),
    slicing: !!wanted || mine.length > 0 || !!slices?.plates.some((p) => p && "slicing" in p),
    stop: wanted || mine.length ? stop : undefined,
    failed: failed?.of === of ? failed.why : null,
    auto,
    switchAuto,
    advanced,
    switchAdvanced,
  };
}

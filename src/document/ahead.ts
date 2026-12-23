import { startSweep } from "../cad/checks/parameters";
import { cadAfterRead } from "../cad/read";
import { ahead, aheadSignal } from "../engine/build/ahead";
import { boxOnBattery } from "../engine/build/box";
import { madeByProgram } from "../engine/build/outputs";
import { isStale } from "../engine/build/state";
import { checks } from "../engine/checks/check";
import { perProcess } from "@platform/shared/process.ts";
import { driver } from "./driver";
import { announce } from "./events";
import { adjusts, dropped, madeByHand, type Session, withDocument } from "./state";

/**
 * Idle/background work per document: speculative workspace builds, parameter
 * sweeps, runtime-upgrade rebuilds, post-read assembly checks, and deferred
 * print/motion preparation. Work made ahead of an ask (`workAhead`) is skipped
 * when `APP_AHEAD=off`; it and the preparation are skipped on battery, and
 * after a person's turn of the panel (`turnedByHand`). The post-read checks
 * run regardless: they are what the status bar shows of the document being
 * read.
 */

export type Ahead = "build" | "check" | "rebuild" | "read" | "prepare";

/** The work of each kind under way on each document, and what it is of where an ask of the same again makes nothing new (`idle` `tag`). */
const aheadOn = perProcess("ahead-work", () => new Map<string, { stop: AbortController; tag?: string }>());
/** What checks asked of each document left running (`leaveRunning`). */
const left = perProcess("checks-left-running", () => new Map<string, Set<AbortController>>());
const preparing = new WeakMap<Session, ReturnType<typeof setTimeout>>();
const PREPARE_AFTER_MS = 2000;

const keyOf = (s: { id: string }, what: Ahead) => `${s.id}\n${what}`;

/** Schedule idle work made ahead of an ask, of kind `what`, on `s`. */
export function workAhead(s: Session, what: Ahead, work: () => Promise<unknown>): void {
  if (process.env.APP_AHEAD === "off") return;
  idle(s, what, work, { notOnBattery: true });
}

/** Run `work` at idle priority, aborting any run of the same kind under way on `s`; with `tag`, none where the run under way is of the same. */
function idle(s: Session, what: Ahead, work: () => Promise<unknown>, opts: { tag?: string; notOnBattery?: boolean }): void {
  const { tag } = opts;
  const at = keyOf(s, what);
  const was = aheadOn.get(at);
  if (tag !== undefined && was?.tag === tag) return;
  was?.stop.abort();
  const mine = { stop: new AbortController(), ...(tag !== undefined ? { tag } : {}) };
  aheadOn.set(at, mine);
  void (async () => {
    if ((opts.notOnBattery && (await boxOnBattery())) || mine.stop.signal.aborted) return;
    await ahead(mine.stop.signal, work);
  })()
    .catch((e: unknown) => {
      if (!mine.stop.signal.aborted) console.error(`[cad] work made ahead on a document could not finish: ${e instanceof Error ? e.message : e}`);
    })
    .finally(() => {
      if (aheadOn.get(at) === mine) aheadOn.delete(at);
    });
}

/** Abort any running ahead work of kind `what` on `s`. */
export function endAhead(s: { id: string }, what: Ahead): void {
  const at = keyOf(s, what);
  aheadOn.get(at)?.stop.abort();
  aheadOn.delete(at);
}

/**
 * Leave what a check of `s` still renders as its time runs out to go on until `done`, for the next ask of it to find:
 * `stop` ends it once the program it is of is no longer the document's (`endChecks`).
 */
export function leaveRunning(s: { id: string }, stop: AbortController, done: Promise<unknown>): void {
  const of = left.get(s.id) ?? new Set();
  left.set(s.id, of.add(stop));
  void done.finally(() => {
    of.delete(stop);
    if (!of.size && left.get(s.id) === of) left.delete(s.id);
  });
}

/** End what checks the program of `s` as it was: a check made ahead, and what one asked left running. */
export function endChecks(s: { id: string }): void {
  endAhead(s, "check");
  for (const stop of left.get(s.id) ?? []) stop.abort();
  left.delete(s.id);
}

/** Cancel all pending timers and ahead work on `s`: on eviction, or as a mutation comes in. */
export function cancelAllAhead(s: Session): void {
  clearTimeout(preparing.get(s));
  endAhead(s, "build");
  endChecks(s);
  endAhead(s, "rebuild");
  endAhead(s, "read");
  endAhead(s, "prepare");
}

/**
 * Whether the version on screen is a person's turn of the panel's controls
 * (a hand-made `adjust`): it sets values in the program the checks were made
 * for, and nobody hands it over, so none is made ahead of it, as a sweep
 * after every turn renders the part some twenty times; an agent's handover,
 * check_params or the panel's button checks it when asked.
 */
function turnedByHand(s: Session): boolean {
  const last = s.history.at(-1);
  return !!last && madeByHand(last) && adjusts(last);
}

/** Run registered checks (e.g. parameter sweep) ahead after a version lands. */
export const checkAhead = (s: Session): void => {
  if (!turnedByHand(s)) workAhead(s, "check", () => startChecks(s));
};

/**
 * Rebuild the shown output in the background if it was produced by an older
 * runtime version, replacing `s.shown` without creating a new version or
 * bumping `updatedAt`.
 */
export function rebuildAhead(s: Session, save: (s: Session) => Promise<void>): void {
  const was = s.shown;
  if (!was) return;
  workAhead(s, "rebuild", async () => {
    const { programVersion } = await import("../engine/build/runner");
    const [now, made] = await Promise.all([programVersion(), madeByProgram(was.output)]);
    if (!now || !made || made === now) return;
    const { renderProject } = await import("../engine/build/render");
    const signal = aheadSignal();
    const { report, build } = await renderProject({ code: was.code, filesId: was.filesId, linked: was.linked, from: was });
    await withDocument(s, async () => {
      if (s.shown !== was || signal?.aborted || dropped.has(s)) return;
      if (build) {
        if (!isStale(s)) s.report = build.report;
        s.shown = build;
      } else {
        const error = (report.error ?? report.diagnostics.find((d) => d.severity === "error")?.message ?? "it did not build").split("\n")[0];
        s.report = {
          ...(s.report ?? was.report),
          diagnostics: [
            ...(s.report ?? was.report).diagnostics,
            {
              code: "not-rebuilt",
              category: "compilation",
              severity: "warning",
              message: `This release could not build the part again (${error}): what is shown, checked and exported is the build an earlier release made.`,
            },
          ],
        };
      }
      await save(s);
    });
  });
}

/** Start parameter sweep on the document (`checkAhead`, or the panel's button, which asks for the `advanced` ones too), announcing progress and findings. */
export async function startChecks(s: Session, options?: { advanced: true }): Promise<void> {
  if (!s.code.trim()) return;
  await startSweep(s, () => announce(s), options);
}

/** Run CAD post-read work and announce when it completes. */
export async function afterRead(s: Session): Promise<void> {
  await cadAfterRead(s, () => announce(s));
}

/**
 * Run post-read work (assembly checks for the status bar) at idle priority so
 * it yields to active parameter edits and aborts if the document changes. A
 * read of the same program, files and links while it runs starts none again.
 */
export function afterReadAhead(s: Session): void {
  idle(s, "read", () => afterRead(s), { tag: `${s.code}\0${s.filesId ?? ""}\0${s.shown?.linked?.key ?? ""}` });
}

/**
 * Prepare deferred check outputs after a version rests on screen for
 * `PREPARE_AFTER_MS`, skipped while on battery or while a turn holds the document.
 */
export function prepareSoon(s: Session): void {
  clearTimeout(preparing.get(s));
  endAhead(s, "prepare");
  preparing.set(s, setTimeout(() => idle(s, "prepare", () => prepare(s), { notOnBattery: true }), PREPARE_AFTER_MS).unref());
}

async function prepare(s: Session): Promise<void> {
  const { code, filesId, shown } = s;
  const signal = aheadSignal();
  const still = () => !signal?.aborted && s.code === code && s.filesId === filesId && !driver().holder(s);
  if (!shown || isStale(s) || turnedByHand(s) || !still()) return;
  for (const check of checks()) if (check.prepare && still()) await check.prepare(s, still, () => announce(s));
}

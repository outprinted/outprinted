import type { BuildReport } from "../../shared/types";
import type { Linked } from "../../store/project";
import type { Value } from "../../shared/echo";
import type { Point } from "../../shared/echo";

/**
 * One successful build of a project: source, output key (held by the engine and
 * cached in `outputs.ts`), report, parsed echo-reader data (BOM bought parts in
 * `src/cad/print/bom/`), and named values/points for `src/cad/print/steps.ts`.
 */
export interface Build {
  code: string;
  filesId?: string;
  /** What its language's program made it from (runner.ts outputKey): the key the box holds its file under and the store keeps it and what its kind keeps beside it by, the same for a version that changed only a note. */
  output: string;
  report: BuildReport;
  /** What each reader of its echoes kept of it, by its key (echoes.ts `EchoReader`): the BOM's `bought`. Kept as the build's own keys, where `bought` has always been (outputs.ts keepBuild). */
  read: Record<string, unknown>;
  /** What it echoes by name, `echo(pull_at_tab = …)`: the `{name}`s and conditions of how-to-print.md read them. */
  values: Record<string, Value>;
  /** Points echoed by name, `echo(pin_entry = [x, y, z])`, in millimeters at rest: marked on step pictures (`src/cad/print/cards.ts`). */
  points: Record<string, Point>;
  /** What it echoes by name that the steps cannot read, and why — a list, undef: the agent is told when how-to-print.md reads one. */
  unread: Record<string, string>;
  /** How long rendering and reading it took, ms: what one more render of it costs a sweep, never what a fresh server pays once (render.ts). */
  ms: number;
  /** The other parts of its project it was built against (src/document/links.ts); none for a build that links none. */
  linked?: Linked;
}

/** Reserved `Build` keys; `EchoReader.key` values (flattened alongside them in `outputs.ts keepBuild`) must not collide. */
export const BUILD_KEYS: readonly string[] = ["code", "filesId", "output", "report", "values", "points", "unread", "ms", "linked"];

/**
 * Whether the program has moved on from the build on screen: a failed edit
 * keeps the new program with the last good build, and a program never built
 * has none. An empty program with no build is nothing to build.
 */
export function isStale(d: { code: string; filesId?: string; shown?: Build }): boolean {
  return d.shown ? d.shown.code !== d.code || d.shown.filesId !== d.filesId : d.code.length > 0;
}

/**
 * Document slice read by the engine (`src/document/session.ts` satisfies this).
 * Derived views and check results live beside it via `kept.ts` (`src/cad/state.ts cadOf`,
 * `src/cad/checks/sweep.ts sweepState`). Holds output keys, never raw meshes.
 */
export interface BuildState {
  id: string;
  /** The program (`main.py`) as it stands, which may have failed to build. */
  code: string;
  /** Supporting files (libraries, assets, scripts). */
  filesId?: string;
  title?: string;
  history: readonly unknown[];
  report: BuildReport | null;
  /** The build on screen: the last render that succeeded. */
  shown?: Build;
}

/**
 * The program the geometry on screen was built from. After a failed edit the
 * document holds the broken text and the last good mesh, so anything shown or
 * exported beside that mesh has to come from here, not from `code`.
 */
export function builtVersion(d: BuildState): { code: string; filesId?: string } {
  return d.shown ?? d;
}

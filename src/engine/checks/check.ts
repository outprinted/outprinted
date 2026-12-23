import { assembly } from "../../cad/checks/assembly";
import { motion } from "../../cad/checks/motion";
import { parametric } from "../../cad/checks/parameters";
import { PRINTABLE } from "../../cad/print/printable";
import type { CheckItem, CheckResult, Panel, PanelParam } from "../../shared/types";
import type { Param } from "../params/params";
import type { Marked } from "./intended";

/**
 * Checks of a document's build (`assembly`, `parametric`, `PRINTABLE`, `motion`):
 * each returns a verdict (`run`) and may expose status-bar items, running state,
 * background prep, panel lines, or cache-carry hooks. The completion gate asks
 * `checks()` in table order; `runChecks` runs the checks a caller names.
 */

/** A document as a check reads it: the engine's, with the version its baseline is (session.ts Session `baseline`), and the faults marked intended (intended.ts). */
export type Checked = Marked & { readonly baseline?: { readonly code: string } };

/**
 * A check's lines in the program panel (engine/params/panel.ts panelOf):
 * over the controls (Panel `sweep`) and under each control (PanelParam
 * `check`). The panel shows one check's.
 */
export interface PanelLines {
  over?: NonNullable<Panel["sweep"]>;
  under(p: Param): PanelParam["check"] | undefined;
}

export interface Check {
  /** Its name: what its results carry (CheckResult `check`) and the gate's sentences start with ("motion: …"). A word. */
  readonly name: string;
  /** Short live status shown while this check runs at handover (e.g. "Checking parameters…"). */
  readonly label: string;
  /** The advice it runs under, by key (output/advice.ts): the completion gate runs it only on a turn that asks for that advice (print's printable, under "printing"). */
  readonly advice?: string;
  /** The command a model asks it by, where it has one ("check_params"): what the guide's and a part's words name where they send a model to it (commands/guide.ts, engine/cad). */
  readonly tool?: string;
  /** Its full verdict on the document, which has built (verify.ts runChecks). */
  run(doc: Checked): Promise<CheckResult>;
  /**
   * Lighter handover check run when this check's `advice` was neither explicitly
   * asked for nor ruled out (print's quick checks without the real slice):
   * `info` diagnostics become a note to the person rather than a repair.
   */
  quick?(doc: Checked): Promise<CheckResult>;
  /** Work for a version left on screen (document/ahead.ts prepareSoon), while `still()` holds: the motion check's motions, measured ahead; what it finds that its items list is told by `announce`, so the view carries it. */
  prepare?(doc: Checked, still: () => boolean, announce: () => void): Promise<void>;
  /** What it lists in the status bar, after the document's kind's (session.ts viewOf). */
  items?(doc: Checked): Promise<CheckItem[]>;
}

/** Every check, in table order (evaluated lazily to avoid ESM top-level cycle order issues). */
export const checks = (): readonly Check[] => [assembly, parametric, PRINTABLE, motion];

/** The checks a table has and the tools they are asked by, as the words that speak of them read it: the installed table, or one a host is being made with. */
export interface ChecksSaid {
  /** The checks the completion gate asks, by name. */
  gate: ReadonlySet<string>;
  /** The commands they are asked by. */
  tools: ReadonlySet<string>;
}

export const checksSaid = (table: readonly Check[] = checks()): ChecksSaid => ({ gate: new Set(table.map((c) => c.name)), tools: new Set(table.flatMap((c) => (c.tool ? [c.tool] : []))) });


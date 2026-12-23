import { madeOf } from "../cad/build123d/poses";
import { sweepChecking, sweepPanelLines } from "../cad/checks/parameters";
import { sizesOf } from "../cad/measure/measurements";
import { sheetSummary } from "../cad/measure/sheet";
import { cadView } from "../cad/read";
import type { CadView } from "../cad/shared";
import { viewsOf } from "../engine/build/echoes";
import { isStale } from "../engine/build/state";
import { checks } from "../engine/checks/check";
import { problemsOf, worst } from "../engine/checks/checks";
import { markOf } from "../engine/checks/intended";
import { applyEdits, changedParams, panelOf } from "../engine/params/panel";
import type { BuildReport, CheckItem, Panel, PanelEdit } from "../shared/types";
import { buildIdOf } from "../store/files";
import { driver } from "./driver";
import { projectView } from "./projects";
import { historyIndex, type Session, standingOf, turnsSaid, turnVersions } from "./state";

/**
 * Assembles the serialized `CadView` for the workbench and previews pending
 * parameter panel edits without mutating session state.
 */

const MAX_SNAPSHOT_ATTEMPTS = 8;

/** Snapshot `s` into a consistent `CadView`, retrying if a concurrent mutation lands mid-read. */
export async function viewOf(s: Session): Promise<CadView> {
  for (let attempt = 1; ; attempt++) {
    const at = [s.rev, s.code, s.filesId, s.shown, s.report, s.baseline?.code];
    const [own, panel, items, checking, project] = await Promise.all([
      cadView(s, onScreenOf(s)),
      panelNow(s),
      Promise.all(checks().map((check) => check.items?.(s) ?? [])),
      sweepChecking(s),
      projectView(s),
    ]);
    if (attempt >= MAX_SNAPSHOT_ATTEMPTS || [s.rev, s.code, s.filesId, s.shown, s.report, s.baseline?.code].every((x, k) => x === at[k])) {
      return { ...viewWith(s, own, panel, items.flat(), checking), ...project };
    }
  }
}

/** Build report reflected by checks: latest report, or the last good build when the latest failed. */
const onScreenOf = (s: Session): BuildReport | undefined => (s.report?.ok === false ? (s.shown && isStale(s) ? s.shown.report : undefined) : (s.report ?? undefined));

async function panelNow(s: Session) {
  return panelOf(s.code, { baseline: s.baseline?.code, lines: (read, readOf) => sweepPanelLines(s, { read, readOf }), sizes: await sizesOf(s), ...(s.shown && isStale(s) ? { shown: s.shown.code } : {}) });
}

function viewWith(s: Session, own: Awaited<ReturnType<typeof cadView>>, panel: CadView["panel"], checked: CheckItem[], checking: boolean): CadView {
  const items = [...own.checks, ...checked].map((item) => (markOf(s.intended, item.fault) ? { ...item, intended: true } : item));
  const base = s.baseline;
  const stands = standingOf(s);
  return {
    rev: s.rev,
    ...(s.shown ? { build: buildIdOf(s.shown.code, s.shown.filesId, s.shown.linked?.key) } : {}),
    ...own.fields,
    project: buildIdOf(stands.code, stands.filesId),
    code: s.code,
    // A build with bought parts it does not mark itself, those of the parts it links (build123d/links.py), has them to show as much as one that marks its own.
    panel: !panel.hardware && s.shown && (madeOf(s.shown)?.bought ?? 0) > 0 ? { ...panel, hardware: true } : panel,
    report: s.report,
    ...(s.shown && isStale(s) ? { built: s.shown.report } : {}),
    history: historyIndex(s).map((h) => (h.author?.model ? { ...h, author: { ...h.author, model: driver().modelName(h.author.model) } } : h)),
    title: s.title,
    ...(base ? { baseline: { version: base.version, label: base.label } } : {}),
    example: s.example,
    ...(s.draft ? { draft: { at: s.draft.at, ...(s.draft.turn ? { turn: s.draft.turn } : {}) } } : {}),
    ...(checking ? { checking: true } : {}),
    checks: items,
    level: s.report?.ok === false ? "error" : worst(items.filter((item) => !item.intended)),
    problems: problemsOf(items).length,
    ...(s.intended?.length ? { intended: s.intended } : {}),
    turnVersions: turnVersions(s),
    turnsSaid: turnsSaid(s),
    ...(own.line ? { line: own.line } : {}),
    ...(s.drawings !== undefined ? { drawings: s.drawings } : {}),
    ...(s.sheet !== undefined ? { sheet: sheetSummary(s.sheet) } : {}),
    ...(s.purchases !== undefined ? { purchases: s.purchases } : {}),
    ...(s.bomChoices !== undefined ? { bomChoices: s.bomChoices } : {}),
    ...(s.printChoices !== undefined ? { printChoices: s.printChoices } : {}),
    ...(s.ticked !== undefined ? { ticked: s.ticked } : {}),
    ...(s.shown && Object.keys(s.shown.values).length ? { values: s.shown.values } : {}),
    ...(s.shown ? viewsOf(s.shown.read) : {}),
  };
}

/** Preview pending panel edits against `s.code` without saving or rendering. */
export async function previewEdits(s: Session, edits: PanelEdit[]): Promise<{ code: string; panel: Panel; waiting: number } | { refused: string; at: number }> {
  const base = s.baseline?.code;
  const out = await applyEdits(s.code, edits, base);
  if ("refused" in out) return out;
  return { code: out.code, panel: await panelOf(out.code, { baseline: base, lines: (read, readOf) => sweepPanelLines(s, { read, readOf }), sizes: await sizesOf(s) }), waiting: (await changedParams(s.code, out.code)).length };
}

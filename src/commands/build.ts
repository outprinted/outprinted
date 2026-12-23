import { BUILD123D } from "../cad/build123d/names";
import { readPython } from "../cad/build123d/program";
import { refusal } from "../cad/build123d/run";
import { held } from "../document/changes";
import { currentAuthor, currentWork, dropDraft, letGo, mutateCode, type MutateOptions, NoLongerCurrent, scratchDocument, type Session, settled as builtAsItStands, withDocument } from "../document/session";
import { lost, rendersAtOnce } from "../engine/build/box";
import { linksFor } from "../document/links";
import { renderProject } from "../engine/build/render";
import { stopSignal } from "../engine/build/stop";
import { applyEdits, labelOf } from "../engine/params/panel";
import { formatValue } from "../engine/params/params";
import { perProcess } from "@platform/shared/process.ts";
import { turnedBy } from "../shared/numberAt";
import type { BuildReport, Draft, Limit, PanelEdit } from "../shared/types";
import { ProjectError } from "../store/files";
import { filesOf, storeFiles } from "../store/project";
import { type Unkept, unkeptLine } from "./byhand";
import { checkpoint, keyOf, openWorkspace, readingFiles, readWorkspace, rewriteWorkspace, synced, syncPendingDisk, withDiskSynced, type WorkspaceProject, writerRefusal } from "./workspace";

/**
 * Workspace builds (`buildHeld`, `buildIfChanged`, `probeWorkspace`),
 * hand-set parameter protection (`unkept`), and serialized hand/panel edits
 * with latest-value superseding (`handEdit`, `editProgram`, `panelEdit`).
 */

/** Agent-declared parameters the user asked to overwrite, used by `unkept`. */
interface Asking {
  names?: ReadonlySet<string>;
  again(names: string): string;
  write?: boolean;
}

const UNASKED: Asking = { again: (names) => `build again with asked: ${names}`, write: true };

/** Tracks build reports that were refused for clobbering hand-set parameter values. */
const handRefused = new WeakSet<BuildReport>();
export const refusedByHand = (r: BuildReport): boolean => handRefused.has(r);

/** Tracks the last attempted workspace build per document so identical failing states are not rebuilt repeatedly. */
const attempted = perProcess("draftAttempted", () => new Map<string, { key: string; on: string | undefined; asked: string }>());
const tipOf = (s: Session) => s.history.at(-1)?.commit;
const askedKey = (asking?: Asking) => [...(asking?.names ?? [])].sort().join("\n");

const TURN_LET_GO = "Another process of the app changed this document during this turn, so nothing more this turn makes can be saved: what was saved before stays. Stop here and tell the person to send their message again.";

export const DROPPED = "The workspace had changes that were never built; they were dropped, not built, and the workspace now holds this version. Write them again if they are still wanted.";

function invalid(e: unknown): BuildReport {
  const message = e instanceof Error ? e.message : String(e);
  return { ok: false, error: message, diagnostics: [{ code: "project-invalid", category: "compilation", severity: "error", message }] };
}

/**
 * Refuse an agent version if it alters any parameter value the user set by hand
 * without declaring that parameter in `asking.names`.
 */
export async function unkept(s: Session, code: string, asking: Asking): Promise<string | undefined> {
  if (!currentWork() && !currentAuthor(s)) return undefined;
  const values = await held(s);
  if (!values.size) return undefined;
  let params;
  try {
    params = (await readPython(code)).params;
  } catch {
    return undefined;
  }
  const out: Unkept[] = params.flatMap((p) => {
    const value = values.get(p.name);
    const now = formatValue(p.value);
    return value === undefined || asking.names?.has(p.name) || now === value || p.raw === value ? [] : [{ name: p.name, value, now }];
  });
  return out.length ? unkeptLine(out, asking.again, !!asking.write) : undefined;
}

/** Build the workspace while already holding `withDocument(s)`, reusing `preRead` when already read. */
export async function buildHeld(s: Session, label: string, asking: Asking = UNASKED, preRead?: WorkspaceProject | { error: unknown }): Promise<BuildReport> {
  let project: WorkspaceProject;
  if (preRead) {
    if ("error" in preRead) return invalid(preRead.error);
    project = preRead;
  } else {
    await openWorkspace(s);
    try {
      project = await readWorkspace(s);
    } catch (e) {
      return invalid(e);
    }
  }
  const { filesId } = project;
  const key = keyOf({ code: project.code, filesId });
  const refused = await unkept(s, project.code, asking);
  if (refused) {
    await checkpoint(s, project);
    attempted.set(s.id, { key, on: tipOf(s), asked: askedKey(asking) });
    const report: BuildReport = { ok: false, error: refused, diagnostics: [] };
    handRefused.add(report);
    return report;
  }
  const report = await mutateCode(s, () => project.code, label, { filesId: filesId ?? null, workspace: true });
  // Only where a build ran: one stopped or refused before that leaves work in the folder the document has nowhere else, not to be written over as if it had.
  if (report.build) {
    attempted.set(s.id, { key, on: tipOf(s), asked: askedKey(asking) });
    synced.set(s.id, key);
  }
  return report;
}

/** The looks rendering, and those waiting for one to end. */
const looking = perProcess("looksRendering", () => ({ running: 0, waiting: [] as Array<() => void> }));

/** `render` once fewer looks render than a batch's renders may: the engine starts each at once, whatever memory the others hold, and an agent asks for several together. */
async function inPlaces<T>(render: () => Promise<T>): Promise<T> {
  if (looking.running < rendersAtOnce()) looking.running++;
  else await new Promise<void>((go) => looking.waiting.push(go));
  try {
    return await render();
  } finally {
    const next = looking.waiting.shift();
    if (next) next();
    else looking.running--;
  }
}

/**
 * Render the workspace (optionally transformed by `look`, and optionally overlaid with `extraFiles`) into a disposable
 * scratch session, beside whatever build of the document is under way: neither waits for the other (`readingFiles`).
 */
export async function probeWorkspace(
  s: Session,
  look: (code: string) => string | Promise<string> = (code) => code,
  extraFiles?: ReadonlyMap<string, Uint8Array>,
): Promise<{ report: BuildReport; probe: Session }> {
  let project: WorkspaceProject;
  let filesId: string | undefined;
  try {
    project = await readingFiles(s, () => readWorkspace(s));
    filesId = project.filesId;
    if (extraFiles?.size) {
      const merged = new Map(await filesOf(filesId));
      for (const [path, bytes] of extraFiles) merged.set(path, bytes);
      filesId = await storeFiles(s.id, merged, BUILD123D.main);
    }
  } catch (e) {
    const report: BuildReport = { ok: false, error: e instanceof Error ? e.message : String(e), diagnostics: [] };
    return { report, probe: scratchDocument(s, "", undefined, { report }) };
  }
  const code = await look(project.code);
  const linked = await linksFor(s, code, filesId);
  const rendered = await inPlaces(() => renderProject({ code, filesId, linked }));
  return { report: rendered.report, probe: scratchDocument(s, code, filesId, rendered) };
}

/** Checkpoint the workspace after an agent step and build it if changed since the last attempt. */
export async function buildIfChanged(s: Session, label: string, asking?: Asking): Promise<BuildReport | undefined> {
  try {
    return await withDocument(s, async () => {
      const draft = await checkpoint(s);
      const last = attempted.get(s.id);
      if (!draft?.code.trim() || (last?.key === keyOf(draft) && last.on === tipOf(s) && last.asked === askedKey(asking))) return undefined;
      const refused = writerRefusal(s);
      if (refused) return { ok: false, error: refused, diagnostics: [] };
      return buildHeld(s, label, asking, { code: draft.code, ...(draft.filesId ? { filesId: draft.filesId } : {}) });
    }, { keepsFiles: true });
  } catch (e) {
    if (e instanceof ProjectError) return invalid(e);
    if (e instanceof NoLongerCurrent) return { ok: false, error: TURN_LET_GO, diagnostics: [] };
    if (stopSignal()?.aborted || (e instanceof Error && e.name === "AbortError")) throw e;
    console.error(`[cad] a build after a step could not finish: ${e instanceof Error ? e.message : e}`);
    return { ok: false, error: lost(e), diagnostics: [] };
  }
}

/** Non-workspace document mutation while already holding `withDocument(s)`. */
async function handEditHeld<T>(s: Session, fn: () => Promise<T>): Promise<T | { refused: string }> {
  if (letGo(s)) return fn();
  if (currentWork()) {
    if (await checkpoint(s)) return { refused: "the workspace holds changes that are not built yet" };
    const out = await fn();
    await openWorkspace(s);
    return out;
  }
  await syncPendingDisk(s);
  if (s.draft) await dropDraft(s);
  const out = await fn();
  await rewriteWorkspace(s);
  return out;
}

/**
 * Run a non-workspace document mutation under the document lock: refuses if another
 * turn holds the document, drops any unfinished external draft, and resyncs an
 * open workspace directory afterwards.
 */
export async function handEdit<T>(s: Session, fn: () => Promise<T>): Promise<T | { refused: string }> {
  const refused = writerRefusal(s);
  if (refused) return { refused };
  return withDocument(s, () => handEditHeld(s, fn));
}

export interface Edited<R> {
  r: R;
  before: BuildReport | null;
  versions: number;
  draft?: Draft;
}

/** Run `edit` inside `s`'s lock, syncing pending disk edits once, and snapshot pre-edit report/draft plus post-edit version count. */
export async function edited<R>(s: Session, edit: () => Promise<R>): Promise<Edited<R>> {
  return withDocument(s, () =>
    withDiskSynced(s, async () => {
      const before = s.report;
      const draft = s.draft;
      const r = await edit();
      return { r, before, versions: s.history.length, draft };
    }),
  );
}

/** Internal refusal thrown from inside a queued `editProgram` callback. */
export class Refusal extends Error {
  readonly at?: number;
  constructor(message: string, at?: number) {
    super(message);
    this.at = at;
  }
}

async function editProgramHeld(
  s: Session,
  change: (code: string) => Promise<{ code: string } | { refused: string; at?: number }>,
  label: string,
  opts: MutateOptions = {},
  asking?: Asking,
): Promise<BuildReport | { refused: string; by: "program" | "writer"; at?: number }> {
  const refused = writerRefusal(s);
  if (refused) return { refused, by: "writer" };
  try {
    const r = await handEditHeld(s, () =>
      mutateCode(
        s,
        async (code) => {
          const out = await change(code);
          if ("refused" in out) throw new Refusal(out.refused, out.at);
          const kept = asking && (await unkept(s, out.code, asking));
          if (kept) throw new Refusal(kept);
          return out.code;
        },
        label,
        opts,
      ),
    );
    return "refused" in r ? { refused: r.refused, by: "writer" } : r;
  } catch (e) {
    if (e instanceof Refusal) return { refused: e.message, by: "program", ...(e.at !== undefined ? { at: e.at } : {}) };
    throw e;
  }
}

/** Apply a program edit inside the document queue against the live `s.code`, enforcing `unkept` and writer locks. */
export async function editProgram(s: Session, change: (code: string) => Promise<{ code: string } | { refused: string; at?: number }>, label: string, opts: MutateOptions = {}, asking?: Asking): Promise<BuildReport | { refused: string; by: "program" | "writer"; at?: number }> {
  const refused = writerRefusal(s);
  if (refused) return { refused, by: "writer" };
  return withDocument(s, () => editProgramHeld(s, change, label, opts, asking));
}

/** Pending single-parameter panel edit abort controllers keyed by `<docId>\n<paramName>`. */
const newest = perProcess("draftNewest", () => new Map<string, { stop: AbortController; sent?: number }>());

/**
 * Supersede an in-flight or queued single-parameter panel edit when a newer
 * value for the same parameter arrives (ordered by client `sent` clock when given).
 */
function supersede(s: Session, edits: readonly PanelEdit[], sent?: number): { signal: AbortSignal; superseded: () => boolean; done: () => void } | undefined {
  const [edit] = edits;
  const turned = edit && turnedBy(edit);
  if (edits.length !== 1 || turned === undefined || writerRefusal(s)) return undefined;
  const key = `${s.id}\n${turned}`;
  const ahead = newest.get(key);
  const mine = new AbortController();
  if (sent !== undefined && ahead?.sent !== undefined && sent < ahead.sent) mine.abort();
  else {
    ahead?.stop.abort();
    newest.set(key, { stop: mine, ...(sent !== undefined ? { sent } : {}) });
  }
  return {
    signal: mine.signal,
    superseded: () => mine.signal.aborted,
    done: () => {
      if (newest.get(key)?.stop === mine) newest.delete(key);
    },
  };
}

/**
 * Where a panel edit's build failed on the program's own `assert` — a value
 * the design does not take, not a fault — its reason, and the sliders set
 * that the `assert`'s line names; where it names none of them (it reads a
 * value worked out from them), every slider set: on a drag, the one dragged.
 * Its reason is the `assert`'s message, or its condition where it has none.
 */
function limitOf(r: BuildReport, edits: readonly PanelEdit[]): Limit | undefined {
  const first = r.diagnostics.find((d) => d.severity === "error");
  const said = first && refusal([first.message]);
  const set = edits.flatMap((e) => turnedBy(e) ?? []);
  if (!said || !set.length) return undefined;
  const quoted = /: `(.*)`$/s.exec(first.message)?.[1] ?? "";
  const named = edits.flatMap((e) => (e.op === "set" && new RegExp(`(?<![\\w.])${e.name}(?!\\w)`).test(quoted) ? [e.name] : []));
  const why = said.why || (quoted ? `it asks that ${quoted.replace(/^assert\s+/, "")}` : "its own check does not hold");
  return { why: `${why.replace(/\.$/, "")}${said.line ? ` (line ${said.line})` : ""}`, params: named.length ? named : set };
}

/** Apply panel edits as a single version, superseding stale single-parameter updates; one the program's own `assert` refuses says why (`limit`). */
export async function panelEdit(s: Session, edits: PanelEdit[], opts: { coalesce?: boolean | string; sent?: number; label?: string; turn?: string; keep?: boolean } = {}): Promise<(Edited<Awaited<ReturnType<typeof editProgram>>> & { limit?: Limit }) | { superseded: true }> {
  const value = supersede(s, edits, opts.sent);
  try {
    if (value?.superseded()) return { superseded: true };
    await builtAsItStands(s);
    const made = await edited(s, () =>
      editProgramHeld(
        s,
        (code) => applyEdits(code, edits, s.baseline?.code),
        opts.label ?? labelOf(edits),
        { coalesce: opts.coalesce ?? false, rollback: opts.keep !== true, work: opts.turn || undefined, signal: value?.signal, ...(edits.some((e) => e.op === "source") ? {} : { edit: "adjust" as const }) },
      ),
    );
    if (value?.superseded() && ("refused" in made.r || !made.r.ok)) return { superseded: true };
    const limit = "refused" in made.r || made.r.ok ? undefined : limitOf(made.r, edits);
    return limit ? { ...made, limit } : made;
  } finally {
    value?.done();
  }
}

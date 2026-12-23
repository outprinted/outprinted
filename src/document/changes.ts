import { diffLines, structuredPatch } from "diff";
import { BUILD123D } from "../cad/build123d/names";
import { readPython } from "../cad/build123d/program";
import { versionsCompared } from "../cad/import/command";
import { formatValue, sameValue } from "../engine/params/params";
import type { Changed, Compared } from "../shared/types";
import { breather, documentStore } from "../store/store";
import { adjusts, madeByHand, programOf, type Session } from "./session";

/**
 * Computes parameter and file diffs between document versions on demand
 * (cached per commit pair in-process). Binary files (containing NUL) or files
 * larger than `LINES_MAX` are reported as changed without line counts.
 */

/** One side of a change: a version's program and the tree of its files. */
interface Side {
  code: string;
  filesId?: string;
}

/** The largest file whose lines are counted, bytes. */
const LINES_MAX = 1 << 20;

/** What versions changed, by their two commits (`<before>..<after>`), the oldest let go past `KNOWN_MAX`. */
const known = new Map<string, Changed>();
const KNOWN_MAX = 4096;

/** What each version of the document changed from the one before it, by its index: none for the first, nor for one whose files cannot be read, nor where nothing installed runs its language. */
export function historyChanges(s: Session): Promise<Array<Changed | null>> {
  return changesOf(s, () => true);
}

/** `historyChanges` of the versions asked for, by their index: none for the rest. */
async function changesOf(s: Session, asked: (i: number) => boolean): Promise<Array<Changed | null>> {
  const history = s.history;
  const key = (i: number) => `${history[i - 1].commit}..${history[i].commit}`;
  const out = history.map((_, i) => (i > 0 && asked(i) && known.get(key(i))) || null);
  const missing = out.flatMap((c, i) => (i > 0 && asked(i) && !c ? [i] : []));
  const programs = documentStore.readPrograms([...new Set(missing.flatMap((i) => [history[i - 1].commit, history[i].commit]))]);
  const side = (i: number): Side => ({ code: programs.get(history[i].commit) ?? "", filesId: history[i].filesId });
  const pause = breather();
  for (const i of missing) {
    out[i] = (await between(side(i - 1), side(i)).catch(() => undefined))?.changed ?? null;
    if (out[i]) {
      known.set(key(i), out[i]!);
      if (known.size > KNOWN_MAX) known.delete(known.keys().next().value!);
    }
    await pause();
  }
  return out;
}

async function between(before: Side, after: Side): Promise<{ changed: Changed; texts: Array<{ path: string; before: string; after: string }> }> {
  const files: Changed["files"] = [];
  const texts: Array<{ path: string; before: string; after: string }> = [];
  if (before.code !== after.code) {
    files.push({ path: BUILD123D.main, was: "changed", lines: lineCount(before.code, after.code) });
    texts.push({ path: BUILD123D.main, before: before.code, after: after.code });
  }
  const paths = documentStore.changedPaths(before.filesId, after.filesId);
  const bodies = await documentStore.readBlobs(paths.flatMap((p) => [p.from, p.to].filter((oid): oid is string => !!oid)));
  for (const { path, from, to } of paths) {
    const [was, now] = [from ? bodies.get(from) : undefined, to ? bodies.get(to) : undefined];
    const text = (!from || was) && (!to || now) && [was, now].every((b) => !b || (b.length <= LINES_MAX && !b.includes(0))) ? { path, before: was?.toString("utf8") ?? "", after: now?.toString("utf8") ?? "" } : undefined;
    if (text) texts.push(text);
    files.push({ path, was: !from ? "added" : !to ? "removed" : "changed", ...(text ? { lines: lineCount(text.before, text.after) } : {}) });
  }
  return { changed: { settings: await settingsChanged(before.code, after.code), files }, texts };
}

/** What the person changed by hand over some versions (`byHand`). */
export interface ByHand {
  /** Each setting they left at another value, from what it was before they first changed it. */
  settings: Array<{ name: string; from: string; to: string }>;
  /** The versions that changed more than settings' values — the program's text, a range, a file, a revert — by number and label. */
  versions: Array<{ version: number; label: string }>;
  /** The versions that only added files. */
  added: Array<{ version: number; label: string }>;
}

/**
 * What the person changed by hand in the versions from index `from` to
 * before `to` (session.ts madeByHand), as an agent is told it
 * (commands/byhand.ts): none where they changed nothing there, or put back
 * what they had changed.
 */
export async function byHand(s: Session, from: number, to: number): Promise<ByHand | undefined> {
  const hand = s.history.map((h, i) => i >= from && i < to && madeByHand(h));
  if (!hand.includes(true)) return undefined;
  const changes = await changesOf(s, (i) => hand[i]);
  const net = new Map<string, { from: string; to: string }>();
  const versions: ByHand["versions"] = [];
  const added: ByHand["added"] = [];
  for (const [i, h] of s.history.entries()) {
    if (!hand[i]) continue;
    const set = (changes[i]?.settings ?? []).flatMap(({ name, from, to }) => (from !== undefined && to !== undefined ? [{ name, from, to }] : []));
    for (const { name, from, to } of set) net.set(name, { from: net.get(name)?.from ?? from, to });
    if (adjusts(h) && set.length) continue;
    const files = changes[i]?.files ?? [];
    (files.length && files.every((f) => f.was === "added") ? added : versions).push({ version: i + 1, label: h.label });
  }
  const settings = [...net].flatMap(([name, c]) => (c.from !== c.to ? [{ name, ...c }] : []));
  return settings.length || versions.length || added.length ? { settings, versions, added } : undefined;
}

/**
 * The values the person set by hand that hold now, by parameter: what a
 * version an agent makes keeps unless they asked for another
 * (commands/draft.ts `unkept`). A value is theirs where a version made by
 * hand changed it — a slider, the Program tab, a revert — but for one a run
 * of such versions, between two of an agent's, left where it found it: put
 * back, undone. It holds until a version of an agent's changes it or takes
 * it out, which only one the person asked for, or one that renamed it,
 * does. Read from the history, so every agent, door and conversation is
 * held to the same values.
 */
export async function held(s: Session): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const first = s.history.findIndex((h, i) => i > 0 && madeByHand(h));
  if (first < 0) return out;
  const changes = await changesOf(s, (i) => i >= first);
  /** What a run of hand versions found, by parameter: the value it began at, and the value held then. */
  let found = new Map<string, { was?: string; held?: string }>();
  const close = () => {
    for (const [name, { was, held }] of found) {
      if (out.get(name) !== was) continue;
      if (held === undefined) out.delete(name);
      else out.set(name, held);
    }
    found = new Map();
  };
  for (const [i, h] of s.history.entries()) {
    const set = i >= first ? (changes[i]?.settings ?? []) : [];
    if (!madeByHand(h)) {
      close();
      for (const { name } of set) out.delete(name);
      continue;
    }
    for (const { name, from, to } of set) {
      if (!found.has(name)) found.set(name, { was: from, held: out.get(name) });
      if (to === undefined) out.delete(name);
      else out.set(name, to);
    }
  }
  close();
  return out;
}

/**
 * Version `at` against version `against`, by index, as Changes on a version
 * of History and compare_versions show them: what it changed (as History's
 * row says it), each text file's lines that changed as a unified diff's
 * hunks, three lines around each, and with `builds`, the two built and
 * compared (`versionsCompared`) — each version's build is kept, so a version
 * is built again only where its build no longer is (outputs.ts
 * sweepOutputs: after a week, but the document's own), as the app builds
 * it now. One that does not build again is said, with why, in place of the
 * comparison: an earlier release built it, and this one cannot.
 */
export async function compareVersions(s: Session, at: number, against: number, opts: { builds: boolean }): Promise<Compared | { refused: string }> {
  for (const i of [at, against]) if (!s.history[i]) return { refused: `there is no version #${i + 1}; the history has ${s.history.length}` };
  const side = async (i: number): Promise<Side & { index: number }> => ({ code: await programOf(s, i), filesId: s.history[i].filesId, index: i });
  const [after, before] = await Promise.all([side(at), side(against)]);
  const { changed, texts } = await between(before, after);
  const patches = texts.map(({ path, before: was, after: now }) => ({
    path,
    hunks: structuredPatch(path, path, was, now, "", "", { context: 3 }).hunks.map((h) => ({ before: h.oldStart, after: h.newStart, lines: h.lines.filter((l) => !l.startsWith("\\")) })),
  }));
  if (!opts.builds) return { changed, patches };
  const { renderProject } = await import("../engine/build/render");
  const { linksOfVersion } = await import("./links");
  // Each against what it was built against: a rebuild after a linked part moved has the program and files of the version before it.
  const [built, was] = await Promise.all([after, before].map(async ({ index, ...p }) => renderProject({ ...p, linked: await linksOfVersion(s, index, p.code) })));
  const sides: Array<[number, typeof built]> = [[at, built], [against, was]];
  const failed = new Map(sides.flatMap(([i, r]): Array<[number, string]> => (r.build ? [] : [[i, r.report.error?.split("\n")[0] || "it did not build"]])));
  if (failed.size) return { changed, patches, builds: { lines: [...failed].map(([i, error]) => `#${i + 1} does not build again (${error}): the two builds are not compared.`) } };
  const builds = await versionsCompared(built.build!, was.build!, { after: at + 1, before: against + 1 });
  return { changed, patches, ...(builds ? { builds } : {}) };
}

async function settingsChanged(before: string, after: string): Promise<Changed["settings"]> {
  if (before === after) return [];
  const shown = async (code: string) => new Map((await readPython(code)).params.filter((p) => !p.hidden).map((p) => [p.name, p]));
  const [was, now] = await Promise.all([shown(before), shown(after)]);
  const out: Changed["settings"] = [];
  for (const [name, p] of now) {
    const q = was.get(name);
    if (q && sameValue(q.value, p.value)) continue;
    const [from, to] = q && formatValue(q.value) === formatValue(p.value) ? [q.raw, p.raw] : [q && formatValue(q.value), formatValue(p.value)];
    out.push({ name, ...(from !== undefined ? { from } : {}), to });
  }
  for (const [name, q] of was) if (!now.has(name)) out.push({ name, from: formatValue(q.value) });
  return out;
}

/** The lines `after` added to `before` and took out of it. */
function lineCount(before: string, after: string): { added: number; removed: number } {
  let [added, removed] = [0, 0];
  for (const part of diffLines(before, after)) {
    if (part.added) added += part.count ?? 0;
    else if (part.removed) removed += part.count ?? 0;
  }
  return { added, removed };
}

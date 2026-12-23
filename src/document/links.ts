import { createHash } from "node:crypto";
import { BUILD123D } from "../cad/build123d/names";
import { linkSettingsOf } from "../cad/build123d/program";
import type { Made } from "../cad/build123d/poses";
import { linkedFile, settingsOnce } from "../engine/build/linked";
import { readBuild } from "../engine/build/outputs";
import { type Build, isStale } from "../engine/build/state";
import { unasked } from "../engine/build/stop";
import { atSetting } from "../engine/params/params";
import { abandonOnAbort, perProcess } from "@platform/shared/process.ts";
import { type Link, LINK_NAME, type LinkSetting, type Member, settingSaid } from "../shared/types";
import { filesOf, projectFiles, type Linked, storeFiles } from "../store/project";
import { documentStore } from "../store/store";
import { driver } from "./driver";
import { whileBuilding } from "./events";
import { homeOf, memberOf } from "./projects";
import { detached, inUse, type Session, standingOf, withDocument } from "./state";
import { documentExists, getSession } from "./store";

/**
 * Links between the parts of a project: a program reads another part's
 * latest good build with `part("name")` (build123d/links.py), or that
 * build's program at other values, `part("name", width=40)`, built and kept
 * as any build is. Each build records the builds it was made against (Build
 * `linked`, a version's `links`); a part's new version rebuilds the parts
 * that link it, unless one is printed, which keeps what it was printed
 * against, or the version only renames what it links, building what the
 * one before it built (commands/rename.ts).
 */

/** A program's text without its comments, its strings kept: a `#` in a string is no comment. */
function uncommented(code: string): string {
  return code.replace(/("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#[^\n]*/g, (_, string?: string) => string ?? "");
}

/** A string or a comment, which is passed over whole, or a call of `part(` up to the name it is given, where it is written out. */
const CALLS = new RegExp(String.raw`("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*)|((?<![\w.])part\(\s*(?:name\s*=\s*)?)(?:(["'])(${LINK_NAME})\3)?`, "g");

/** Each `part(` a program calls, outside its comments and strings: the name it is given, where it is one written out. */
const calls = (code: string): Array<string | undefined> => [...code.matchAll(CALLS)].filter((m) => m[1] === undefined).map((m) => m[4]);

/** A program with each `part("old")` it calls, outside its comments and strings, calling `part("new")`, for each old name `names` gives a new one, all at once: the calls `linkedNames` reads, and no other text. */
export function renamedLinks(code: string, names: Readonly<Record<string, string>>): string {
  return code.replace(CALLS, (all, skipped?: string, call?: string, quote?: string, name?: string) => (skipped === undefined && name !== undefined && Object.hasOwn(names, name) ? `${call}${quote}${names[name]}${quote}` : all));
}

/** A program and the files beside it, as a version or a draft keeps them. */
export type Program = { code: string; filesId?: string };

/** `program` with its links renamed (`renamedLinks`) in main.py and each Python file beside it, the files stored anew for document `doc` where one changed; none where it calls none of those names. */
export async function renamedProgram(doc: string, program: Program, names: Readonly<Record<string, string>>): Promise<Program | undefined> {
  const files = new Map(await filesOf(program.filesId));
  let changed = false;
  for (const [path, body] of files) {
    if (!path.endsWith(".py")) continue;
    const text = new TextDecoder().decode(body);
    const next = renamedLinks(text, names);
    if (next === text) continue;
    files.set(path, new TextEncoder().encode(next));
    changed = true;
  }
  const code = renamedLinks(program.code, names);
  if (!changed && code === program.code) return undefined;
  const filesId = changed ? await storeFiles(doc, files, BUILD123D.main) : program.filesId;
  return { code, ...(filesId ? { filesId } : {}) };
}

/**
 * Version `i` of `s`, its program `program`, calling each part it was built
 * against by the name it has now, where one was renamed since
 * (commands/rename.ts): what a restore of it builds, as the names it was
 * written with link nothing now. The program as it was where none was.
 */
export async function namedNow(s: Session, i: number, program: Program): Promise<Program> {
  const project = s.history[i]?.links?.length ? await homeOf(s).catch(() => undefined) : undefined;
  const names = Object.fromEntries(
    (s.history[i]?.links ?? []).flatMap((link) => {
      const now = project && memberOf(project, link.doc)?.name;
      return now && now !== link.name ? [[link.name, now]] : [];
    }),
  );
  return (Object.keys(names).length && (await renamedProgram(s.id, program, names))) || program;
}

/** The parts a program links, by name: each `part("name")` it calls with the name written out. */
export function linkedNames(code: string): string[] {
  return [...new Set(calls(code).filter((name): name is string => !!name))];
}

/** What the runner is told of a linked part (parts.json): its role, the labels it marks bought, and each setting it is read at, by the file its build is laid in and the labels that build marks bought, or why there is none. */
type LinkedPart = { role: Member["role"]; bought: string[]; settings?: Array<{ params: LinkSetting; file?: string; bought?: string[]; error?: string }> };

/** The settings a program reads other parts at, `part("tray", width=40)`, as each call writes them out, each once. */
async function settingsCalled(texts: string[]): Promise<Array<{ name: string; params: LinkSetting }>> {
  const called = (await Promise.all(texts.map((text) => (/(?<![\w.])part\(/.test(text) ? linkSettingsOf(text).catch(() => []) : [])))).flat();
  return settingsOnce(called, (a, b) => a.name === b.name);
}

/**
 * Part `name`'s build, `build`, made at `params`: its program with those
 * values, refused as a slider refuses them (params.ts atSetting), built
 * against what it was, through the build queue and kept, keyed as any build
 * is. Made as no one's (stop.ts `unasked`): a stop of the build that waits
 * on it does not end it for the next.
 */
async function builtAt(name: string, build: Build, params: LinkSetting): Promise<{ made: Build } | { error: string }> {
  const at = await atSetting(build.code, params);
  if ("refused" in at) return { error: at.refused };
  const { renderProject } = await import("../engine/build/render");
  const { report, build: made } = await unasked(() => renderProject({ code: at.code, filesId: build.filesId, linked: build.linked }));
  return made ? { made } : { error: `${name} does not build at ${settingSaid(params)}: ${(report.error ?? "see its report").split("\n")[0]}` };
}

/** Whether a program reads a measured size (build123d/sizes.py `measured`). */
const measures = (code: string): boolean => /(?<![\w.])measured\(/.test(uncommented(code));

/** The program and its other Python files, the text links are found in. */
async function sources(code: string, filesId: string | undefined): Promise<string[]> {
  const py = await projectFiles(filesId, (path) => path.endsWith(".py")).catch(() => new Map<string, Uint8Array>());
  return [code, ...[...py.values()].map((bytes) => new TextDecoder().decode(bytes))];
}

/** Whether a build was made, near or far, against a build of document `doc`. */
async function reaches(linked: Linked | undefined, doc: string, depth = 0): Promise<boolean> {
  if (!linked || depth > 16) return false;
  for (const link of linked.links) {
    if (link.doc === doc) return true;
    if (await reaches((await readBuild(link.output).catch(() => null))?.linked, doc, depth + 1)) return true;
  }
  return false;
}

/** The labels of what a build marks bought, which a STEP does not keep: its solids bought last (poses.ts Made). */
function boughtOf(build: Build): string[] {
  const made = build.read.made as Made | undefined;
  if (!made?.names || !made.bought) return [];
  return [...new Set(made.names.slice(made.names.length - made.bought).map((name) => name.split("/").at(-1)!))];
}

/**
 * What a document's program, `code` with its files, builds against now:
 * the latest good build of each part of its project it links, and the
 * project's measurements where a part reads a measured size. Undefined for
 * a program that links nothing. A part read at other values is built
 * meanwhile, `s` building as it waits, which `signal` gives up: then what
 * it returns is not to be built against.
 */
export async function linksFor(s: Session, code: string, filesId: string | undefined, { signal }: { signal?: AbortSignal } = {}): Promise<Linked | undefined> {
  const project = await homeOf(s).catch(() => undefined);
  if (!project) return undefined;
  const texts = await sources(code, filesId);
  const names = [...new Set(texts.flatMap(linkedNames))];
  const shared = project.id !== s.id && texts.some(measures) ? await measurementsOf(project) : undefined;
  const sharedFiles = project.id !== s.id ? sharedPythonOf(project) : undefined;
  // A call whose name is not written out links nothing, but the runner still says which parts there are (links.py).
  if (!names.length && !shared && !sharedFiles && !texts.some((text) => calls(text).length)) return undefined;
  const links: Link[] = [];
  const parts: Record<string, LinkedPart> = {};
  const missing: Record<string, string> = {};
  const builds = new Map<string, Build>();
  for (const name of names) {
    const member = project.members?.find((m) => m.name === name);
    if (!member) continue;
    if (member.id === s.id) {
      missing[name] = "that is this part itself: a part links the others of its project";
      continue;
    }
    const other = (await documentExists(member.id)) ? await getSession(member.id).catch(() => undefined) : undefined;
    const build = other?.shown;
    if (!other || !build) {
      missing[name] = `${other?.title ?? name} has no good build yet: build it first, or leave it out until it has one`;
      continue;
    }
    if (await reaches(build.linked, s.id)) {
      missing[name] = `${name} is built against this part, so linking it back makes a loop: link one way only, the part that gives way linking the one it fits`;
      continue;
    }
    links.push({ name, doc: other.id, version: other.history.at(-1)?.commit ?? "", number: other.history.length, output: build.output });
    parts[name] = { role: member.role, bought: member.role === "printed" ? boughtOf(build) : [] };
    builds.set(name, build);
  }
  for (const { name, params } of await settingsCalled(texts)) {
    const build = builds.get(name);
    const base = links.find((l) => l.name === name);
    if (!build || !base) continue;
    if (signal?.aborted) break;
    // Its render is no one's to stop (builtAt); only this wait for it is given up.
    const at = await whileBuilding(s, () => abandonOnAbort(builtAt(name, build, params), signal)).catch((e: unknown) => (signal?.aborted ? undefined : Promise.reject(e)));
    if (!at) break;
    if ("made" in at) links.push({ ...base, output: at.made.output, params });
    (parts[name]!.settings ??= []).push({ params, ...("made" in at ? { file: linkedFile({ name, params }), bought: parts[name]!.role === "printed" ? boughtOf(at.made) : [] } : at) });
  }
  return composed(project, s, links, parts, missing, shared, sharedFiles);
}

/** What a build is made against, as the runner reads it (parts.json) and as builds are keyed by. */
function composed(
  project: Session,
  s: Session,
  links: Link[],
  parts: Record<string, LinkedPart>,
  missing: Record<string, string>,
  shared: string | undefined,
  sharedFiles: Record<string, string> | undefined,
): Linked {
  const others = (project.members ?? []).filter((m) => m.id !== s.id).map((m) => m.name);
  const about = JSON.stringify({ names: others, parts, missing });
  const sharedEntries = sharedFiles ? Object.entries(sharedFiles).sort(([a], [b]) => a.localeCompare(b)) : [];
  const key = createHash("sha256")
    .update(JSON.stringify([links.map((l) => [l.name, l.output]), parts, missing, shared ?? "", sharedEntries]))
    .digest("hex");
  return { key, links, about, ...(shared ? { measurements: shared } : {}), ...(sharedEntries.length ? { sharedFiles } : {}) };
}

/**
 * What version `i` of `s`, its program `code`, was built against, to build
 * it again as it was: the builds of the parts it recorded (a version's
 * `links`), each in the role it has now; else, where it recorded none, what
 * it would link now.
 */
export async function linksOfVersion(s: Session, i: number, code: string): Promise<Linked | undefined> {
  const version = s.history[i];
  if (!version?.links?.length) return linksFor(s, code, version?.filesId);
  const project = await homeOf(s).catch(() => undefined);
  if (!project) return undefined;
  const texts = await sources(code, version.filesId);
  const shared = project.id !== s.id && texts.some(measures) ? await measurementsOf(project) : undefined;
  const sharedFiles = project.id !== s.id ? sharedPythonOf(project) : undefined;
  const parts: Record<string, LinkedPart> = {};
  const bought = async (link: Link, role: Member["role"]) => {
    const build = role === "printed" ? await readBuild(link.output).catch(() => null) : null;
    return build ? boughtOf(build) : [];
  };
  for (const link of version.links) {
    if (link.params) continue;
    const role = project.members?.find((m) => m.id === link.doc)?.role ?? "printed";
    parts[link.name] = { role, bought: await bought(link, role) };
  }
  for (const link of version.links) {
    const part = link.params && parts[link.name];
    if (part) (part.settings ??= []).push({ params: link.params!, file: linkedFile(link), bought: await bought(link, part.role) });
  }
  return composed(project, s, version.links, parts, {}, shared, sharedFiles);
}

/**
 * What a build was made against, `linked`, with the part linked as `from`
 * linked as `to` in `project` as it is to be: the same builds of the same
 * parts, under the new name, keyed anew (commands/rename.ts).
 */
export function renamedLinked(project: Session, s: Session, linked: Linked, from: string, to: string): Linked {
  const about = JSON.parse(linked.about) as { parts?: Record<string, LinkedPart>; missing?: Record<string, string> };
  const renamed = <T>(o: Record<string, T> = {}) => Object.fromEntries(Object.entries(o).map(([name, v]) => [name === from ? to : name, v]));
  const parts = renamed(about.parts);
  const was = parts[to];
  // A setting's build is laid under a name of the part's.
  if (was?.settings) parts[to] = { ...was, settings: was.settings.map((x) => (x.file ? { ...x, file: linkedFile({ name: to, params: x.params }) } : x)) };
  const links = linked.links.map((l) => (l.name === from ? { ...l, name: to } : l));
  return composed(project, s, links, parts, renamed(about.missing), linked.measurements, linked.sharedFiles);
}

/** The blob of the project's measurements.json as it stands, unbuilt answers included: its parts read their sizes from it while its assembly is still empty. */
function measurementsOf(project: Session): string | undefined {
  const { filesId } = standingOf(project);
  if (!filesId) return undefined;
  try {
    return documentStore.listTree(filesId).get("measurements.json");
  } catch {
    return undefined;
  }
}

/** Non-`main.py` Python files on `project` shared with every member part via `.cad-project/shared/`. */
function sharedPythonOf(project: Session): Record<string, string> | undefined {
  const { filesId } = standingOf(project);
  if (!filesId) return undefined;
  try {
    const out: Record<string, string> = {};
    for (const [path, hash] of documentStore.listTree(filesId)) {
      if (path.endsWith(".py") && path !== BUILD123D.main && !path.includes("..")) out[path] = hash;
    }
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Whether Python source `text` imports any shared module in `sharedFiles` (e.g. `layout.py` -> `import layout` / `from layout import ...`). */
function importsShared(text: string, sharedFiles: Record<string, string> | undefined): boolean {
  if (!sharedFiles) return false;
  const clean = uncommented(text);
  for (const path of Object.keys(sharedFiles)) {
    const mod = path.replace(/\.py$/, "").split("/")[0]!;
    if (!mod) continue;
    const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b(?:from\\s+${escaped}\\b|import\\s+(?:[^\\n#]*,\\s*)?${escaped}\\b)`).test(clean)) return true;
  }
  return false;
}

/** What happened when a part's new version rebuilt a part that links it, for the lead (src/agent/lead.ts). */
export interface Rebuilt {
  project: string;
  /** What changed, as a version's label says it: "case v4", or the project's measurements. */
  changed: { id: string; what: string };
  /** The part that links it. */
  part: { id: string; name?: string; title?: string };
  /** Rebuilt (`built`), kept as it was since it is printed (`printed`), or kept as it was since the rebuild failed (`failed`, with why). */
  outcome: "built" | "printed" | "failed";
  error?: string;
}

const heard = perProcess("rebuilt", () => new Set<(r: Rebuilt) => void>());

/** Hear each rebuild a part's new version makes; the function returned stops hearing. */
export function onRebuilt(fn: (r: Rebuilt) => void): () => void {
  heard.add(fn);
  return () => void heard.delete(fn);
}

/** The rebuilds of each document, one after another: each finds the links as they are then, so one of a burst that finds nothing new does nothing. */
const pending = perProcess("relinking", () => new Map<string, Promise<void>>());

/** Parts a turn held when what they link changed, by id, with what changed: rebuilt when the turn lets go, as its last build may have been before the change. */
const deferred = perProcess("relinkDeferred", () => ({ of: new Map<string, { project: string; changed: Rebuilt["changed"] }>(), listening: undefined as object | undefined }));

/**
 * After `s` has a new version, or a project new measurements, or a part a
 * new role (`what` says which): rebuild every part of its project whose
 * program links it (reads them), and the assembly, each once and against
 * its latest. A printed part keeps what it was printed against; a rebuild
 * that fails changes nothing. Each outcome is told (`onRebuilt`). It is the
 * work of no turn or request that set it off (state.ts `detached`): no stop
 * of theirs ends it.
 */
export function relink(s: Session, what?: string): void {
  detached(() => {
    void (async () => {
      const project = await homeOf(s).catch(() => undefined);
      if (!project) return;
      const member = memberOf(project, s.id);
      const changed = { id: s.id, what: what ?? (member ? `${member.name} v${s.history.length}` : "the project's measurements") };
      const sharedFiles = member ? undefined : sharedPythonOf(project);
      await rebuildReaders(
        project,
        s.id,
        (text) => (member ? linkedNames(text).includes(member.name) : measures(text) || importsShared(text, sharedFiles)),
        changed,
      );
    })().catch((e) => console.error(`[cad] could not rebuild the parts linking ${s.id}:`, e instanceof Error ? e.message : e));
  });
}

/** After a part is deleted from `project`: rebuild what linked it, which no longer builds, so its lead is told what to mend. */
export function relinkGone(project: Session, gone: Member): void {
  detached(() => {
    void rebuildReaders(project, gone.id, (text) => linkedNames(text).includes(gone.name), { id: gone.id, what: `${gone.name}, deleted` }).catch((e) =>
      console.error(`[cad] could not rebuild the parts linking ${gone.id}:`, e instanceof Error ? e.message : e),
    );
  });
}

/** Queue a rebuild of each document of `project`, its assembly among them, but `skip`, whose program `reads` what changed. */
async function rebuildReaders(project: Session, skip: string, reads: (text: string) => boolean, changed: Rebuilt["changed"]): Promise<void> {
  for (const id of [project.id, ...(project.members ?? []).map((m) => m.id)]) {
    if (id === skip || !(await documentExists(id))) continue;
    const other = await getSession(id).catch(() => undefined);
    if (other && (await sources(other.code, other.filesId)).some(reads)) queue(project.id, id, changed);
  }
}

function queue(project: string, id: string, changed: Rebuilt["changed"]): void {
  const run = (pending.get(id) ?? Promise.resolve()).then(() => rebuild(project, id, changed));
  const tail = run.catch((e) => console.error(`[cad] could not rebuild ${id}:`, e instanceof Error ? e.message : e)).finally(() => {
    if (pending.get(id) === tail) pending.delete(id);
  });
  pending.set(id, tail);
}

/** Rebuild a part held by a turn once the turn lets it go. */
function defer(project: string, id: string, changed: Rebuilt["changed"]): void {
  const d = deferred;
  d.of.set(id, { project, changed });
  const now = driver();
  if (d.listening === now) return;
  d.listening = now;
  now.listen((doc, held) => {
    const waiting = held ? undefined : d.of.get(doc);
    if (!waiting) return;
    d.of.delete(doc);
    detached(() => queue(waiting.project, doc, waiting.changed));
  });
}

async function rebuild(projectId: string, id: string, changed: Rebuilt["changed"]): Promise<void> {
  // Read again as the rebuild comes up: a part deleted, or a project let go, while it waited is not made again.
  if (!(await documentExists(id)) || !(await documentExists(projectId))) return;
  const project = await getSession(projectId);
  const other = await getSession(id);
  if (!memberOf(project, id) && id !== projectId) return;
  // What it is and links is read holding it: a change of several documents at once (commands/rename.ts) is seen whole or not at all.
  await inUse(other, () => withDocument(other, async () => {
    const member = memberOf(project, id);
    if (!member && id !== projectId) return;
    const part = { id, ...(member ? { name: member.name } : {}), ...(other.title ? { title: other.title } : {}) };
    const tell = (r: Omit<Rebuilt, "project" | "changed" | "part">) => {
      for (const fn of heard) {
        try {
          fn({ project: projectId, changed, part, ...r });
        } catch {
          // A listener's failure is its own.
        }
      }
    };
    const last = other.history.at(-1);
    // An edit of its own that does not build is the part's to mend: building it again says nothing of what changed.
    if (!last || !other.shown || isStale(other)) return;
    // A turn on it builds against the latest at its next build; one that made its last already gets this when it lets go.
    if (driver().held(id)) return defer(projectId, id, changed);
    const linked = await linksFor(other, other.code, other.filesId);
    if (linked?.key === other.shown.linked?.key) return;
    if (other.printed && other.printed >= last.at) return tell({ outcome: "printed" });
    const { mutateCode } = await import("./session");
    const report = await mutateCode(other, (code) => code, `rebuilt against ${changed.what}`, { rollback: true });
    tell(report.ok ? { outcome: "built" } : { outcome: "failed", error: (report.error ?? "it did not build").split("\n")[0] });
  }));
}

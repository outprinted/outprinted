/**
 * The CAD commands MCP offers (`src/mcp/tools.ts`), to an outside client and
 * to the app's own coding agent alike. Each command defines a schema,
 * description, and `run(doc, args)` returning text lines, an exit status, and
 * an optional `next` hint.
 */
import { posix } from "node:path";
import { z } from "zod";
import { BUILD123D } from "../cad/build123d/names";
import { motionsOf, readPython } from "../cad/build123d/program";
import { aboutModel } from "../cad/import/convert";
import { lookAtPhysics } from "../cad/physics/look";
import { stepsSheet } from "../cad/print/cards";
import { cadPicture, LOOK_OPTIONS } from "../cad/read";
import type { Gives } from "../cad/stage";
import { CAD_WORDS } from "../cad/words";
import { compareVersions } from "../document/changes";
import { currentAuthor, currentWork, documentExists, drivenBy, getSession, historyIndex, listDocuments, madeByHand, programOf, revert, type Session } from "../document/session";
import { isStale } from "../engine/build/state";
import { news, type Reader, reported, whole } from "../engine/output/report";
import { atSetting, formatValue, sameValue } from "../engine/params/params";
import { brand } from "../shared/built";
import { changedWords } from "../shared/changed";
import { appCommit } from "../shared/env";
import type { PrintJobDraft } from "../shared/printJob";
import { type Filed, REPORT_KINDS } from "@platform/shared/report.ts";
import type { BuildReport, DocState, ParamValue } from "../shared/types";
import { fileReport } from "../store/reports";
import { putFile } from "./addfile";
import { ASKED } from "./byhand";
import { changedSinceVersion, DROPPED, type Edited, edited, editProgram, handEdit, probeWorkspace, Refusal, standing, unkept } from "./draft";
import { IMAGE_TYPES } from "./files";

export const OK = 0;
export const BROKEN = 1;
export const FAULTS = 2;
type Exit = typeof OK | typeof BROKEN | typeof FAULTS;

export interface Result {
  lines: string[];
  exit: Exit;
  /** What to do now, without "next:". */
  next?: string;
  /** The person has something to do now (a measuring sheet): the app's turn ends here, and their answer is the next message. */
  waits?: boolean;
  /** One picture for the model to look at (a measuring sheet's dry run), and what it shows. */
  pictures?: { dataUrl: string; shows: string };
  /** A report drafted for the people who build the app: the app's card shows it, with Send report and Dismiss; MCP's client has the text and the review link. */
  report?: Filed;
  /** A staged LAN print job awaiting explicit user confirmation on its card. */
  printJob?: PrintJobDraft;
}

/** What a command works on: the document a call names, and the app its links are to. */
export interface Doc {
  /** The document a call names, by id (none for a call that names none). */
  id(): string | undefined;
  /** The part rendered as it is checked and exported: the named document's current version, its builds under way waited for; but `now`, as it stands at once. */
  current(how?: { now?: boolean }): Promise<Session>;
  /** A page or file of the app ("/measure/<id>", an export) by its whole address, as the person opens it. */
  link(path: string): string;
  /** The same by the address the agent's own shell reaches the app at, where the person's page is at another: on Windows, a page of the app's in WSL is at one nothing in WSL answers. */
  own?(path: string): string;
  /** The advice a report carries, by key (output/advice.ts, report.ts reported): every one, the client's request not being known here. */
  asked: ReadonlySet<string>;
  /** Who is told the document's reports, and the last they were given (output/report.ts); without one, each is given whole. */
  reader?(s: Session): Reader;
  /** A file fetched for the project (add_file): from an address, or a client's own file going in as an upload. */
  bring(from: string, s: Session): Promise<{ bytes: Uint8Array } | { error: string }>;
}

/** A command's refusal: what it will not do, and what to do instead. */
export const refused = (message: string, next?: string): Result => ({ lines: [message], exit: BROKEN, next });

/** ", then build_project and <after>": the step after a repair. */
export const rebuild = (after?: string) => `, then build_project${after ? ` and ${after}` : ""}`;

/** A result as text: its lines, what its pictures show where there are any, and its `next:` line. */
export function resultText(r: Result, pictures?: string): string {
  return [...r.lines, ...(pictures ? [pictures] : []), ...(r.next ? [`next: ${r.next}.`] : [])].join("\n");
}

/**
 * What a call's card in the app's conversation is drawn from besides the
 * result's words: whether it went through, red where not; a measuring sheet
 * that waits on the person; a report drafted, with Send report and Dismiss.
 * The turn the app runs is told it beside the words its coding agent reads
 * over MCP (tools.ts `answered`).
 */
export function cardOf(r: Result): { ok: boolean; waits?: true; report?: Filed; printJob?: PrintJobDraft } {
  return { ok: r.exit === OK, ...(r.waits ? { waits: true as const } : {}), ...(r.report ? { report: r.report } : {}), ...(r.printJob ? { printJob: r.printJob } : {}) };
}

// ---- checks

/**
 * The part as checks read it, or why there is none: nothing written, it does
 * not build, or its program was changed since the version a check reads:
 * written and not built, where an agent that only looked at its change would
 * be told the check of the version before.
 */
export async function builtDoc(p: Doc): Promise<Session | Result> {
  const s = await p.current();
  const main = BUILD123D.main;
  if (await changedSinceVersion(s)) return refused(`${main} changed since the last version: this would check the part as it was`, "build_project, then ask again");
  if (!s.code.trim()) return refused(`${main} is empty: there is no part to check`, `write it${rebuild()}`);
  if (!s.report?.ok || isStale(s)) return refused("the part does not build", `repair ${main}${rebuild()}`);
  return s;
}

// ---- the panel's parameters

/** A parameter's value as a tool gives it — set_param's, look's, and a plugin's (export_model's setting) — which ones the program takes is params.ts atSetting's to say. */
export const PARAM_VALUE = z.union([z.number(), z.boolean(), z.string(), z.array(z.number())]);

const SET_PARAM = z
  .object({
    name: z.string().min(1).optional().describe("param name"),
    value: PARAM_VALUE.optional().describe("value for name"),
    params: z.record(z.string(), PARAM_VALUE).optional().describe("multiple params, e.g. { width: 40, wall: 2.4 }"),
    asked: z.boolean().optional().describe("override hand edit"),
  })
  .strict();

/**
 * A hand edit's answer — set_param's, and MCP's revert — in the words a
 * build's report uses: the version it made or that it did not build, the
 * report, and the unbuilt work dropped since the call came in (`draft`, as
 * it was then), where some was (MCP's; the app's own turn is refused
 * instead, handEdit).
 */
async function handEdited(p: Doc, said: string, s: Session, { r, before, versions }: Edited<BuildReport>, draft: unknown): Promise<Result> {
  const report = await reported(s, r, before, p.asked);
  return {
    lines: [r.ok ? `${said}: version ${versions} — ok` : `${said}: it did not build`, ...whole(report, p.reader?.(s)), ...(draft && s.draft !== draft ? [DROPPED] : [])],
    exit: r.ok ? OK : BROKEN,
  };
}

/**
 * One parameter turned the way the panel's control turns it, through the
 * same hand edit (draft.ts editProgram): a version labeled `set <name>`
 * that leaves the baseline — the values the panel's Reset goes back to —
 * where it was (session.ts movesBaseline). Unlike a person at the panel, an
 * agent is held to the range the program declares.
 */
async function setParamCommand(p: Doc, a: z.infer<typeof SET_PARAM>): Promise<Result> {
  const s = await p.current();
  const setting: Record<string, unknown> = a.params && Object.keys(a.params).length ? { ...a.params } : {};
  if (a.name !== undefined) {
    if (a.value === undefined) return refused(`set_param with name "${a.name}" needs a value`);
    setting[a.name] = a.value;
  }
  const names = Object.keys(setting);
  if (!names.length) return refused("set_param needs name + value, or a non-empty params object");
  let applied: Array<[string, ParamValue]> | undefined;
  const label = names.length === 1 ? `set ${names[0]}` : `set ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3}` : ""}`;
  const made = await edited(s, () =>
    editProgram(
      s,
      async (code) => {
        const at = await atSetting(code, setting);
        if ("refused" in at) return at;
        applied = at.values;
        return { code: at.code };
      },
      label,
      { edit: "adjust" },
      { ...(a.asked ? { names: new Set(names) } : {}), again: () => "set_param again with asked: true" },
    ),
  );
  const { r } = made;
  if ("refused" in r) return refused(r.refused);
  if (!applied?.length) return refused("the parameter was not applied");
  const desc = applied.map(([k, v]) => `${k} = ${formatValue(v)}`).join(", ");
  return handEdited(p, `set ${desc}`, s, { ...made, r }, made.draft);
}

// ---- a closer look

const posedAt = (code: string, values: Readonly<Record<string, number>>) => `${code.replace(/\n*$/, "\n")}# motions at: ${JSON.stringify(values)}\n`;

const LOOK = z
  .object({
    motions: z.record(z.string(), z.number()).optional().describe("motion values, e.g. { doors: 80 }"),
    params: z.record(z.string(), PARAM_VALUE).optional().describe("override params, e.g. { wall: 2.4 }"),
    ...LOOK_OPTIONS,
    steps: z.boolean().optional().describe("render how-to-print.md step & pause pictures instead"),
  })
  .strict();

/** how-to-print.md's step pictures as the project stands, as the Print tab's cards show them, the pauses' too: built apart from the document, not a version. */
async function lookAtSteps(p: Doc, s: Session): Promise<Result> {
  const { report: r, probe } = await probeWorkspace(s);
  if (!r.ok) return { lines: ["the project does not build, so its steps have nothing to picture", ...(await reported(probe, r, undefined, p.asked)).lines], exit: BROKEN };
  const steps = await stepsSheet(probe);
  return { lines: ["how-to-print.md's step pictures as the project stands, not a version", ...steps.lines], exit: OK, ...(steps.picture ? { pictures: steps.picture } : {}) };
}

async function look(p: Doc, a: z.infer<typeof LOOK>): Promise<Result> {
  // Of the files as they stand, whatever build of them is under way.
  const s = await p.current({ now: true });
  if (a.steps) return lookAtSteps(p, s);
  const params = a.params ?? {};
  const motions = a.motions ?? {};
  const at = [...Object.entries(motions).map(([k, v]) => `${k} = ${v}`), ...Object.entries(params).map(([k, v]) => `${k} = ${JSON.stringify(v)}`)].filter(Boolean).join(", ");
  let before: BuildReport | null = null;
  let probed: Awaited<ReturnType<typeof probeWorkspace>>;
  let wrote = new Set<number>();
  const main = BUILD123D.main;
  try {
    probed = await probeWorkspace(s, async (code) => {
      // The last build as the files are read, past a hand edit waited for.
      before = s.report;
      const set = await atSetting(code, params);
      if ("refused" in set) throw new Refusal(set.refused);
      const given = new Map(set.values);
      wrote = new Set((await readPython(code)).params.filter((q) => given.has(q.name) && !sameValue(given.get(q.name)!, q.value)).map((q) => q.line));
      if (!Object.keys(motions).length) return set.code;
      const known = await motionsOf(set.code);
      const unknown = Object.keys(motions).filter((name) => !known.includes(name));
      if (unknown.length) throw new Refusal(`${main} has no motion named ${unknown.join(" or ")}: ${known.length ? `its motions are ${known.join(", ")}` : "it has none"}`);
      return posedAt(set.code, motions);
    });
  } catch (e) {
    if (e instanceof Refusal) return refused(e.message);
    throw e;
  }
  const { probe } = probed;
  const r = { ...probed.report, diagnostics: probed.report.diagnostics.filter((d) => d.line === undefined || (d.file ?? main) !== main || !wrote.has(d.line)) };
  const said = await reported(probe, r, before, p.asked);
  // An eye is a view asked for: the eight are drawn beside it only where views names them.
  const asked = r.ok && (a.views?.length !== 0 || !!a.eye);
  if (a.eye && (a.eye.at.length !== 3 || a.eye.target.length !== 3 || (a.eye.up && a.eye.up.length !== 3))) {
    return refused("eye vectors (at, target, up) must each have 3 numbers [x, y, z]");
  }
  if (a.physics && r.ok) {
    try {
      const phys = await lookAtPhysics(probe, {
        trial: a.physics.trial,
        atMs: a.physics.at_ms,
        inputs: a.physics.inputs,
        views: a.eye ? (a.views ?? []) : a.views,
        corner: a.corner,
        eye: a.eye ? { from: a.eye.at as [number, number, number], to: a.eye.target as [number, number, number], up: (a.eye.up ?? [0, 0, 1]) as [number, number, number] } : undefined,
        width: a.width,
      });
      return {
        lines: [
          `a physics look at ${at || "the project as it stands"}, not a version — ok${said.faults ? `, ${said.faults} fault${said.faults === 1 ? "" : "s"}` : ""}`,
          ...phys.summary,
          ...news(said, p.reader?.(s)),
        ],
        exit: said.faults ? FAULTS : OK,
        pictures: { dataUrl: phys.dataUrl, shows: phys.shows },
      };
    } catch (e) {
      return refused(e instanceof Error ? e.message : String(e));
    }
  }
  const picture = asked
    ? await cadPicture(probe, s, {
        views: a.eye ? (a.views ?? []) : a.views,
        corner: a.corner,
        eye: a.eye ? { from: a.eye.at as [number, number, number], to: a.eye.target as [number, number, number], up: (a.eye.up ?? [0, 0, 1]) as [number, number, number] } : undefined,
        section: a.section,
        box: a.box,
        width: a.width,
        apart: a.apart,
        hardware: a.hardware,
        printed: a.printed,
        pieces: a.pieces,
        fitMap: a.fit_map,
      })
    : null;
  return {
    lines: [
      r.ok ? `a look at ${at || "the project as it stands"}, not a version — ok${said.faults ? `, ${said.faults} fault${said.faults === 1 ? "" : "s"}` : ""}` : "the look did not build",
      ...news(said, p.reader?.(s)),
      ...(typeof picture === "string" ? [picture] : (picture?.notes ?? [])),
    ],
    exit: !r.ok ? BROKEN : said.faults ? FAULTS : OK,
    ...(picture && typeof picture === "object" ? { pictures: { dataUrl: picture.dataUrl, shows: picture.shows } } : {}),
  };
}

// ---- the versions

/** Who made a version, as the history panel says it ("Codex · gpt-6-astra · medium"): the app's own agent by that name, and a person's hand edit as one. */
export function madeBy(h: { turn?: string; author?: { harness: string; model?: string; effort?: string } }): string {
  if (madeByHand(h)) return "by hand in the app";
  return [h.turn ? "the app's agent" : h.author!.harness, h.author?.model, h.author?.effort].filter(Boolean).join(" · ");
}

/** "5 Oct 13:20", in the time of the machine the app runs on, the person's. */
const when = (at: number) => new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).replace(",", "");

const HISTORY = z
  .object({
    offset: z.number().int().min(0).optional().describe("skip N"),
    limit: z.number().int().min(1).max(200).optional().describe("max results"),
  })
  .strict();

async function historyCommand(p: Doc, a: z.infer<typeof HISTORY> = {}): Promise<Result> {
  const index = historyIndex(await p.current());
  if (!index.length) return { lines: ["No version yet: nothing has been built."], exit: OK };
  const start = a.offset ?? 0;
  const page = a.limit !== undefined ? index.slice(start, start + a.limit) : index.slice(start);
  const more = index.length - (start + page.length);
  return {
    lines: [
      ...page.map((h) => `version ${h.index + 1}: "${h.label}", ${when(h.at)}, ${madeBy(h)}`),
      ...(more > 0 ? [`… and ${more} more version${more === 1 ? "" : "s"} (pass offset: ${start + page.length})`] : []),
    ],
    exit: OK,
    next: "revert takes a version's number",
  };
}

const COMPARE_VERSIONS = z.object({
  version: z.number().int().min(1).optional().describe("default current"),
  against: z.number().int().min(1).optional().describe("default previous"),
  diff: z.boolean().optional().describe("include text diffs"),
}).strict();

/**
 * One version against another, as Changes in History shows it
 * (document/changes.ts compareVersions): each setting from → to, each file
 * with its lines added and taken out (shared/changed.ts, History's words),
 * with `diff` each text file's changed lines, and the two builds compared
 * with their picture where a plugin compares builds (the import).
 */
async function compareVersionsCommand(p: Doc, a: z.infer<typeof COMPARE_VERSIONS>): Promise<Result> {
  const s = await p.current();
  const version = a.version ?? s.history.length;
  const against = a.against ?? version - 1;
  if (version < 1 || against < 1) return refused(s.history.length ? `version ${version} has none before it to compare with` : "there is no version yet: nothing has been built");
  const c = await compareVersions(s, version - 1, against - 1, { builds: true });
  if ("refused" in c) return refused(c.refused);
  const { settings, files } = changedWords(c.changed);
  const diff = a.diff ? c.patches.flatMap((f) => [`--- ${f.path}`, ...f.hunks.flatMap((h) => [`@@ ${against}: line ${h.before}, ${version}: line ${h.after} @@`, ...h.lines])]) : [];
  return {
    lines: [
      `Version ${version} against version ${against}:`,
      settings.length ? `Settings: ${settings.join("; ")}.` : "Settings: none changed.",
      files.length ? `Files: ${files.join("; ")}.` : "Files: none changed.",
      ...diff,
      ...(c.builds?.lines ?? []),
    ],
    exit: OK,
    ...(c.builds?.picture ? { pictures: c.builds.picture } : {}),
  };
}

const REVERT = z.object({ version: z.number().int().min(1), asked: ASKED }).strict();

/** The document put back to an earlier version, as the History panel does: a hand edit, itself a version, which keeps the values the person set since unless they asked (draft.ts unkept). */
async function revertCommand(p: Doc, a: z.infer<typeof REVERT>): Promise<Result> {
  const s = await p.current();
  if (a.version > s.history.length) return refused(`there is no version ${a.version}: history has ${s.history.length}`);
  const asking = { names: new Set(a.asked), again: (names: string) => `revert again with asked: ${names}` };
  const made = await edited(s, () => handEdit(s, async () => {
    const kept = await unkept(s, await programOf(s, a.version - 1), asking);
    return kept ? { refused: kept } : revert(s, a.version - 1);
  }));
  const { r } = made;
  if ("refused" in r) return refused(r.refused);
  return handEdited(p, `reverted to version ${a.version}`, s, { ...made, r }, made.draft);
}

// ---- the person's other documents

const DOCUMENTS = z
  .object({
    query: z.string().optional().describe("filter title/code"),
    offset: z.number().int().min(0).optional().describe("skip N"),
    limit: z.number().int().min(1).max(200).optional().describe("max results"),
  })
  .strict();

/** Where a document stands, in list_documents' and project_status' words (session.ts stateOf). */
export const STATE_SAID: Record<DocState, string> = { turn: "a turn is running on it", building: "a build of it is running", failed: "its last build failed" };

async function listDocumentsCommand(p: Doc, a: z.infer<typeof DOCUMENTS>): Promise<Result> {
  const docs = await listDocuments(a.query ?? "");
  if (!docs.length) return { lines: [a.query ? `No document's title or program holds "${a.query}".` : "There are no documents yet."], exit: OK };
  const here = p.id();
  const start = a.offset ?? 0;
  const page = a.limit !== undefined ? docs.slice(start, start + a.limit) : docs.slice(start);
  const more = docs.length - (start + page.length);
  return {
    lines: [
      ...page.map((d) => `${d.id} — ${d.title ? `"${d.title}"` : "untitled"}, ${d.size} lines, ${d.versions} version${d.versions === 1 ? "" : "s"}, changed ${when(d.updatedAt)}${d.id === here ? " (this document)" : ""}${d.state ? ` (${STATE_SAID[d.state]})` : ""}`),
      ...(more > 0 ? [`… and ${more} more document${more === 1 ? "" : "s"} (pass offset: ${start + page.length})`] : []),
    ],
    exit: OK,
    next: "read_document reads one's program or files",
  };
}

const READ_DOCUMENT = z
  .object({
    id: z.string().min(1).optional().describe("document to read; default: document"),
    path: z.string().optional().describe(`path; default ${BUILD123D.main}`),
    prefix: z.string().optional().describe("file list prefix"),
    offset: z.number().int().min(0).optional().describe("file list offset"),
  })
  .strict();

async function readDocument(p: Doc, a: z.infer<typeof READ_DOCUMENT>): Promise<Result> {
  // A call that names one document reads it: document is the name every tool knows a document by.
  const id = a.id ?? p.id();
  if (!id) return refused("name the document to read: document, or id beside the document you work in", "list_documents shows them");
  if (a.id === p.id()) return refused("that is this document: read its files directly in the workspace");
  if (!(await documentExists(id))) return refused(`no document has the id ${id}`, "list_documents shows them");
  const s = await getSession(id);
  const main = BUILD123D.main;
  const { code, files } = await standing(s);
  const name = s.title ? `"${s.title}"` : `document ${id}`;
  const path = a.path ?? main;
  if (path === main) {
    const own = [...files.keys()].filter((f) => !a.prefix || f.startsWith(a.prefix)).sort();
    const start = a.offset ?? 0;
    const slice = own.slice(start, start + 40);
    const remaining = own.length - (start + slice.length);
    const listed = remaining > 0 ? [...slice, `and ${remaining} more (pass offset: ${start + slice.length})`] : slice;
    return { lines: [`${main} of ${name}, as it stands:`, code.trim() ? code : "(empty)", ...(listed.length ? [`Its other files: ${listed.join(", ")}.`] : [])], exit: OK };
  }
  const body = files.get(path);
  if (!body) return refused(`${name} has no file ${path}`, `read_document without a path lists its files`);
  const image = IMAGE_TYPES[posix.extname(path).toLowerCase()];
  if (image) return { lines: [`${path} of ${name}.`], exit: OK, pictures: { dataUrl: `data:${image};base64,${Buffer.from(body).toString("base64")}`, shows: `${path} of ${name}` } };
  if (body.includes(0)) return refused(`${path} of ${name} is neither text nor a picture`);
  return { lines: [`${path} of ${name}, as it stands:`, new TextDecoder().decode(body)], exit: OK };
}

// ---- a file brought into the project

const ADD = z.object({
  path: z.string().min(1).describe("target path, e.g. assets/front.jpg"),
  from: z.string().min(1).describe("http(s) URL"),
}).strict();

/**
 * A file put into the project from where it is: a photo a measuring sheet
 * marks, a maker's datasheet, a STEP to import, a font. Fetched by
 * Doc.bring, written into the workspace as unbuilt work.
 */
async function addFile(p: Doc, a: z.infer<typeof ADD>): Promise<Result> {
  const s = await p.current();
  const got = await p.bring(a.from, s);
  if ("error" in got) return refused(got.error);
  const put = await putFile(s, a.path, got.bytes);
  if (put) return refused(put.refused);
  const kb = Math.max(1, Math.round(got.bytes.length / 1024));
  const next = aboutModel(a.path)?.next;
  return {
    lines: [`${a.path}: ${kb} kB from ${a.from}, in the project; build_project makes it part of a version.`],
    exit: OK,
    ...(next ? { next } : {}),
  };
}

// ---- a report for the people who build the app

const REPORT_SCHEMA = z.object({
  kind: z.enum(REPORT_KINDS),
  title: z.string(),
  happened: z.string().describe("actual vs expected"),
  said: z.string().describe("user quote or none"),
  repro: z.string(),
  workaround: z.string().optional().describe("workaround in this part"),
}).strict();
type Report = z.infer<typeof REPORT_SCHEMA>;

/**
 * A report for the people who build the app (store/reports.ts), not for the
 * person and not into the project: the agent's words, and the facts only the
 * server has — the document, its version, the turn, who filed it on which
 * model, the app's commit — so it is found with the conversation it came from;
 * always kept locally as a draft until the person explicitly sends it. The
 * turn carries on; in the app the person sees it as a card and may send or
 * dismiss it (@platform/chat/ReportCard.tsx).
 */
async function reportIssue(p: Doc, a: Report): Promise<Result> {
  const id = p.id();
  const s = id ? await getSession(id) : undefined;
  const work = currentWork();
  const by = currentAuthor(s);
  // Filed inside a piece of the driver's work — the app's agent's turn, or a coding agent's it runs, over MCP — the
  // report is that conversation's: the person has its card there (cad/measure/command.ts, the same of a sheet).
  const door = s && drivenBy(s) ? "app" : "mcp";
  const commit = appCommit();
  const filed = await fileReport({
    kind: a.kind,
    title: a.title,
    happened: a.happened,
    said: a.said,
    repro: a.repro,
    ...(a.workaround ? { workaround: a.workaround } : {}),
    door,
    ...(s ? { document: { id: s.id, ...(s.title ? { title: s.title } : {}), version: s.history.length } } : {}),
    ...(work ? { turn: work } : {}),
    ...(by ? { by } : {}),
    ...(commit ? { commit } : {}),
  });
  if ("refused" in filed) return refused(`the report was not drafted: ${filed.refused}`, "call report_issue again with that put right");
  const reviewUrl = p.link(`/reports/${filed.id}`);
  return {
    lines: [`Drafted report ${filed.id}: "${filed.title}" (saved locally; not sent until the person sends it).`],
    exit: OK,
    report: filed,
    next:
      door === "app"
        ? "carry on with the request: the person sees the draft report as a card, and can review, send, or dismiss it"
        : `carry on with the request, and tell the person in a sentence that you drafted it and ${reviewUrl} lets them review, send, or dismiss it; nothing is sent until they click Send report there`,
  };
}

export interface Command {
  schema: z.ZodObject<z.ZodRawShape>;
  description: string;
  readOnly: boolean;
  /** It reads no document: MCP offers it before one is open. */
  anyDocument?: true;
  /** It makes a version of the part: the app shows renders after the step, MCP returns them. */
  versions?: true;
  /** Offered on external MCP only: an in-app coding agent fetches and writes files with its own tools. */
  externalOnly?: true;
  /** What of what the person points at its answer gives (context.ts `onDoc`). */
  gives?: Gives;
  run(p: Doc, args: any): Promise<Result>;
}

/** The core commands, by the name both doors give them. */
export const COMMANDS: Record<"add_file" | "set_param" | "look" | "history" | "compare_versions" | "revert" | "list_documents" | "read_document" | "report_issue", Command> = {
  add_file: {
    schema: ADD,
    description: CAD_WORDS.tools.add_file,
    readOnly: false,
    externalOnly: true,
    run: addFile,
  },
  set_param: {
    schema: SET_PARAM,
    description: "Set one or more top-level parameters within their ranges and rebuild as a new version.",
    readOnly: false,
    versions: true,
    run: setParamCommand,
  },
  look: {
    schema: LOOK,
    description: "Probe the workspace without saving a version: report and pictures (views, section, box, eye, apart, hardware, printed, pieces, fit_map, params, motions, physics, or steps).",
    readOnly: true,
    run: look,
  },
  history: {
    schema: HISTORY,
    description: "List document versions (optional offset/limit).",
    readOnly: true,
    run: historyCommand,
  },
  compare_versions: {
    schema: COMPARE_VERSIONS,
    description: "Compare two versions (settings, file stats, optional diffs, 3D diff).",
    readOnly: true,
    run: compareVersionsCommand,
  },
  revert: {
    schema: REVERT,
    description: "Revert to an earlier version number and rebuild as a new version.",
    readOnly: false,
    versions: true,
    run: revertCommand,
  },
  list_documents: {
    schema: DOCUMENTS,
    description: "List user documents, newest first (optional query/offset/limit).",
    readOnly: true,
    anyDocument: true,
    run: listDocumentsCommand,
  },
  read_document: {
    schema: READ_DOCUMENT,
    description: CAD_WORDS.tools.read_document,
    readOnly: true,
    anyDocument: true,
    run: readDocument,
  },
  report_issue: {
    schema: REPORT_SCHEMA,
    get description() {
      return `Draft an app-level bug/gap report for the user to review and optionally send to the ${brand().name} team (not for part design errors).`;
    },
    readOnly: false,
    anyDocument: true,
    run: reportIssue,
  },
};

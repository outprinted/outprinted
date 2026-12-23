import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { shortened } from "@platform/shared/fmt.ts";
import { z } from "zod";
import { BUILD123D } from "../cad/build123d/names";
import { sheetViews, VIEWS } from "../cad/read";
import type { SheetOptions } from "../cad/sheet";
import { pointing as pointingOf } from "../cad/stage";
import { CAD_WORDS } from "../cad/words";
import { fileFrom } from "../commands/addfile";
import { ASKED } from "../commands/byhand";
import { BROKEN, cardOf, type Doc, FAULTS, OK, type Result } from "../commands/commands";
import { buildHeld, differsFromVersion, openWorkspace, readingFiles, readWorkspace, refusedByHand, versionOnScreen, watchWorkspaceIdle, workspaceDir, type WorkspaceProject, writerRefusal } from "../commands/draft";
import { inspectFile, type InspectFileArgs, inspectFileDescription, inspectFileSchema } from "../commands/files";
import { external, guide, guideTopic } from "../commands/guide";
import { allCommands } from "../commands/table";
import { held } from "../document/changes";
import { DOCUMENT_ID, documentExists, newDocument, type Session, setTitle, withDocument, withSession } from "../document/session";
import { isStale } from "../engine/build/state";
import { everyAdvice } from "../engine/output/advice";
import { type Reader, reported, whole } from "../engine/output/report";
import { TITLE_MAX, titleOf } from "../shared/types";
import { ProjectError } from "../store/files";
import type { McpContext, McpServerOptions, Outside } from "./context";
import { answer, EDIT, json, noSuch, picturesOf, READ_ONLY, shownToClient } from "./instructions";

/**
 * Model-facing MCP tools: `build_project`, the shared command table,
 * `inspect_file`, `read_guide`, `set_title`, `pointed`, and (external MCP only) `open_document`.
 */

/** Where a version's label is cut: the history panel gives each version a line, and a long label is no reason to refuse the build. */
const LABEL_MOST = 80;

const BUILD = z.object({
  label: z.string().optional().describe(CAD_WORDS.tools.label),
  title: z.string().min(1).max(TITLE_MAX).optional().describe("short title for untitled part"),
  views: VIEWS.describe("which pictures: by default all eight, or four after a small change; [] for none"),
  asked: ASKED,
}).strict();
type BuildArgs = z.infer<typeof BUILD>;

/** A build's result; in the app's own turn a clean build suggests nothing next, since its completion gate runs the checks and the person exports from the app. */
async function build(s: Session, a: BuildArgs, outside: () => Outside, inApp: boolean, reader: Reader): Promise<Result> {
  const refused = writerRefusal(s);
  if (refused) return { lines: [refused], exit: BROKEN };
  if (a.title && (!s.title || s.titledBy !== "person")) {
    const clean = titleOf(a.title);
    if (clean) void setTitle(s, clean, s.titledBy);
  }
  const made = await withDocument(s, async () => {
    const o = outside();
    delete o.unbuilt;
    await openWorkspace(s);
    let project: WorkspaceProject | undefined;
    let readErr: unknown;
    try {
      project = await readWorkspace(s);
    } catch (e) {
      readErr = e;
    }
    // Only refuse on a dropped prior draft when the workspace has no fresh edits on disk.
    if (o.dropped && (!project || !differsFromVersion(s, project))) return { dropped: true as const, versions: s.history.length };
    if (project) {
      const same = await versionOnScreen(s, project);
      if (same) return { same, r: s.report!, before: null, versions: same };
    } else if (s.history.length && s.shown && !isStale(s) && s.report?.ok && !(readErr instanceof ProjectError)) {
      throw readErr;
    }
    const [before, had] = [s.report, s.history.length];
    const writer = writerRefusal(s);
    const r = writer
      ? { ok: false as const, error: writer, diagnostics: [] }
      : await buildHeld(
          s,
          shortened(a.label?.trim() || "build project", LABEL_MOST),
          { names: new Set(a.asked), again: (names) => `build_project again with asked: ${names}`, write: true },
          project ?? { error: readErr },
        );
    if (r.ok && had && s.history.length === had) return { same: had, r, before: null, versions: had };
    return { r, before, versions: s.history.length };
  }, { keepsFiles: true });
  if (made.dropped) return { lines: [`Nothing was built: the files are those of version ${made.versions} now.`], exit: BROKEN, next: "write your changes again, then build_project" };
  const { r, before, versions } = made;
  if (refusedByHand(r)) return { lines: [r.error!], exit: BROKEN };
  const said = await reported(s, r, before, everyAdvice());
  const glance = a.views ? {} : sheetViews(before, r);
  const pictures = r.ok && a.views?.length !== 0 ? await picturesOf(s, { views: a.views ?? glance.views }) : undefined;
  const ok = `ok${said.faults ? `, ${said.faults} fault${said.faults === 1 ? "" : "s"}` : ""}`;
  return {
    lines: [
      "same" in made ? `no version was made: nothing changed since version ${versions}, "${s.history[versions - 1].label}" — ${ok}` : r.ok ? `built version ${versions} — ${ok}` : `the build did not build${versions ? `; version ${versions} stays the last one that did` : ""}`,
      ...whole(said, reader),
      ...(typeof pictures === "string" ? [pictures] : []),
      ...(typeof pictures === "object" && glance.leftOut ? [`(${glance.leftOut}.)`] : []),
    ],
    pictures: typeof pictures === "object" ? pictures : undefined,
    exit: !r.ok ? BROKEN : said.faults ? FAULTS : OK,
    next: !r.ok ? "fix the error above, then build_project" : said.faults ? "repair the faults, or say in your reply why one stays, then build_project" : inApp ? undefined : said.next,
  };
}

export function registerTools(server: McpServer, ctx: McpContext, opts: McpServerOptions): void {
  const { base, shownIn, openedFrom, named, linkTo, open, bound, current, reader, onDoc, authored, onDocument } = ctx;
  const commands = allCommands();
  const served = opts.inApp ? guide() : external();

  const answered = (r: Result): CallToolResult => {
    const out = answer(r);
    opts.answered?.((out.content[0] as { text: string }).text, cardOf(r));
    return out;
  };

  // ---- build_project
  onDocument(
    "build_project",
    { description: CAD_WORDS.tools.build_project, inputSchema: BUILD, annotations: EDIT, ...shownIn },
    authored(onDoc((s, a: BuildArgs, outside) => withSession(s, async () => answered(await build(s, a, outside, !!opts.inApp, reader(s)))), { makes: true })),
  );

  // ---- shared commands (`src/commands/table.ts`)
  const doc: Doc = {
    current,
    id: () => open() ?? undefined,
    link: (path) => `${base}${path}`,
    ...(opts.ownUrl ? { own: (path: string) => `${opts.ownUrl}${path}` } : {}),
    asked: everyAdvice(),
    reader,
    bring: async (from, s) => {
      const got = await fileFrom(from);
      if (!("error" in got)) return got;
      const upload = `${opts.ownUrl ?? base}/api/session/${encodeURIComponent(s.id)}/files`;
      return { error: `${got.error}; a file on your own machine goes in as an upload: curl -F "file=@<file>" -F dir=assets ${upload}` };
    },
  };

  for (const [name, c] of Object.entries(commands)) {
    if (opts.inApp && c.externalOnly) continue;
    const handler = async (args: Record<string, unknown>) => {
      if (!c.versions) return answered(await c.run(doc, args));
      const { views, ...rest } = args as { views?: SheetOptions["views"] };
      const r = await c.run(doc, rest);
      if (r.exit !== OK || views?.length === 0) return answered(r);
      const pictures = await picturesOf(await bound(), { views });
      return answered(typeof pictures === "object" ? { ...r, pictures } : { ...r, lines: [...r.lines, ...(pictures ? [pictures] : [])] });
    };
    onDocument(
      name,
      {
        description: c.description,
        inputSchema: (c.versions ? c.schema.extend({ views: VIEWS.describe("pictures: all eight by default, [] for none") }) : c.schema).strict(),
        annotations: c.readOnly ? READ_ONLY : name === "export_model" ? { ...EDIT, idempotentHint: true } : EDIT,
        optional: !!c.anyDocument,
        ...(c.versions ? shownIn : name === "list_documents" ? openedFrom : {}),
      },
      authored(!c.anyDocument ? onDoc((s, args: Record<string, unknown>) => withSession(s, () => handler(args)), { makes: !!c.versions, gives: c.gives }) : handler),
    );
  }

  // ---- CAD asset inspection, guide, title, open_document (external MCP only), pointed
  onDocument(
    "inspect_file",
    { description: inspectFileDescription("come back as images in the result"), inputSchema: inspectFileSchema.strict(), annotations: READ_ONLY },
    onDoc(async (s, args: InspectFileArgs, outside) => {
      try {
        const res = await readingFiles(s, async (dir) => {
          outside();
          return inspectFile(dir, args);
        });
        return typeof res === "string" ? { content: [{ type: "text", text: res }] } : shownToClient(res);
      } catch (e) {
        return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }),
  );

  // Both doors serve the guide by topic: the in-app agent starts from the core guide (agent/cad.ts) and reads the rest as a request needs it.
  server.registerTool(
    "read_guide",
    {
      description: CAD_WORDS.tools.read_guide,
      inputSchema: z.object({ topic: z.string().optional().describe('a section id (motion, print, assembly…), "topics" to list them, or "all"; the core when left out') }).strict(),
      annotations: READ_ONLY,
    },
    async ({ topic }) => {
      const got = guideTopic(served, topic);
      return "error" in got ? json({ ok: false, error: got.error }, true) : { content: [{ type: "text", text: got.text }] };
    },
  );

  onDocument(
    "set_title",
    {
      description: CAD_WORDS.tools.set_title,
      inputSchema: z.object({
        title: z.string().min(1).max(TITLE_MAX),
        asked: z.boolean().optional().describe("true only if the user explicitly requested renaming"),
      }).strict(),
      annotations: { ...EDIT, idempotentHint: true },
    },
    onDoc(async (s, { title, asked }: { title: string; asked?: boolean }) => {
      const clean = titleOf(title);
      if (!clean) return json({ ok: false, error: "a title needs words: this one is only spaces" }, true);
      if (s.titledBy === "person" && !asked && clean !== s.title) return json({ ok: false, title: s.title, error: `the person named this "${s.title}" themselves, so it keeps that name; only where they asked for another, call again with asked: true` }, true);
      void setTitle(s, clean, asked ? "person" : s.titledBy);
      return json({ ok: true, title: s.title });
    }),
  );

  if (!opts.inApp) {
    server.registerTool(
      "open_document",
      {
        description: `Open or create a document. Returns id (pass as document to other tools), workspace dir (${BUILD123D.main} + files for native tools), state, and app link.`,
        inputSchema: z.strictObject(
          {
            id: z.string().min(1).optional().describe("existing document id; omit to create new"),
            document: z.string().min(1).optional().describe("alias for id"),
            create: z.boolean().optional().describe("create under this id if absent"),
          },
          { error: (issue) => (issue.code === "unrecognized_keys" ? `open_document takes id (the document to open) and create, not ${issue.keys.join(" or ")}: nothing was opened` : undefined) },
        ),
        annotations: { ...EDIT, idempotentHint: true },
        ...shownIn,
      },
      async ({ id: given, document, create }) => {
        if (given && document && given !== document) return json({ ok: false, error: `open_document was given two documents, id ${given} and document ${document}: name one; nothing was opened` }, true);
        const id = given ?? document;
        const exists = id ? await documentExists(id) : false;
        if (id && !exists && !create) return json({ ok: false, error: noSuch(id) }, true);
        if (id && !exists && !DOCUMENT_ID.test(id)) return json({ ok: false, error: `${id} is no id a document can have: letters, digits, - and _, up to 128, starting with a letter or a digit` }, true);
        const opened = !exists ? (await newDocument(id)).id : id!;
        const run = onDoc(
          async (_s, _args, outside) => {
            const s = await current();
            // Its files are written again at the next build or call; the client works in the folder all the same.
            const workspace = await withDocument(s, () => openWorkspace(s)).catch((e) => {
              console.error(`[cad] the workspace of ${s.id} was not written: ${e instanceof Error ? e.message : e}`);
              return workspaceDir(s.id);
            });
            watchWorkspaceIdle(s);
            const told = outside();
            delete told.unbuilt;
            delete told.pointing;
            // A conversation starts with it, which has read no report of the client's others.
            delete reader(s).had;
            const unbuilt = s.draft ? { unbuilt: "the workspace holds changes not built yet, an earlier client's or an unfinished turn's: read the files, then build them or write over them" } : {};
            const pointed = pointingOf(s);
            const pointing = pointed ? { pointing: CAD_WORDS.pointing.opened(pointed.words) } : {};
            const locked = await held(s).catch(() => new Map<string, string>());
            const handEdited = locked.size ? { handEdited: Object.fromEntries(locked) } : {};
            return json({ ok: true, document: s.id, workspace, url: linkTo(s), title: s.title, lines: s.code ? s.code.split("\n").length : 0, rendered: !!s.shown && !isStale(s), versions: s.history.length, ...unbuilt, ...pointing, ...handEdited, report: s.report ?? undefined });
          },
          { put: (r, changed) => json({ ...JSON.parse((r.content[0] as { text: string }).text), changed }) },
        );
        return named.run(opened, () => run({}));
      },
    );
  }

  onDocument(
    "pointed",
    {
      description: CAD_WORDS.pointing.tool,
      inputSchema: z.object({}).strict(),
      annotations: READ_ONLY,
    },
    onDoc(
      async (s) => {
        const p = pointingOf(s);
        if (!p) return { content: [{ type: "text", text: CAD_WORDS.pointing.nothing }] };
        const { lines, pictures } = await p.said();
        return {
          content: [
            { type: "text", text: lines.join("\n") },
            ...pictures.map((dataUrl) => ({ type: "image" as const, mimeType: /^data:([^;]+)/.exec(dataUrl)?.[1] ?? "image/png", data: dataUrl.slice(dataUrl.indexOf(",") + 1) })),
          ],
        };
      },
      { gives: "pointing" },
    ),
  );
}

import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { EDIT as DRAWING_EDIT } from "../cad/drawings";
import { keptByHand } from "../cad/drawn";
import { mcpAppPage, partStage, STAGE_ASKS } from "../cad/mcpapp/stage";
import { POINTING_FIELDS } from "../cad/pointed";
import type { CadStage } from "../cad/shared";
import { pointAt } from "../cad/stage";
import { addFiles, edited, panelEdit } from "../commands/draft";
import { inUse, listDocuments, type Session, viewOf } from "../document/session";
import { CONTROL_EDITS } from "../engine/params/panel";
import { brand } from "../shared/built";
import { size } from "@platform/shared/fmt.ts";
import { perProcess } from "@platform/shared/process.ts";
import type { AppView } from "../shared/types";
import { projectLimits } from "../store/files";
import type { McpContext } from "./context";
import { EDIT, json, READ_ONLY, viewAddress } from "./instructions";

/**
 * MCP Apps view resource, model-facing `show_document`, and UI-only `view_*`
 * tools (`visibility: ["app"]`): document view reads, document listing, slider
 * edits, chunked file uploads, 3D face/section pointing, and 3D ink annotations.
 */

const LISTED_IN_VIEW = 60;
const ONLY_THE_VIEW = { ui: { visibility: ["app"] } };

interface Chunk {
  name: string;
  upload: string;
  size: number;
  from: number;
  data: string;
}

const arriving = perProcess("viewFilesArriving", () => ({
  files: new Map<string, { size: number; data: string; at: number }>(),
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
}));
const ARRIVING_MS = 10 * 60_000;
const MAX_ARRIVING_UPLOADS = 16;

function letGoOfStale() {
  const now = Date.now();
  let next = Infinity;
  for (const [key, held] of arriving.files) {
    if (now - held.at >= ARRIVING_MS) arriving.files.delete(key);
    else next = Math.min(next, held.at + ARRIVING_MS);
  }
  clearTimeout(arriving.timer);
  if (next === Infinity) return void (arriving.timer = undefined);
  arriving.timer = setTimeout(letGoOfStale, next - now);
  (arriving.timer as { unref?: () => void }).unref?.();
}

function arrived(document: string, p: Chunk): { bytes: Uint8Array } | { from: number } | { refused: string } {
  letGoOfStale();
  try {
    const { files } = arriving;
    const key = `${document}\n${p.upload}`;
    const maxBytes = projectLimits().bytes;
    if (Math.floor((p.size * 3) / 4) > maxBytes) {
      files.delete(key);
      return { refused: `${size(p.size * 0.75)} is more than a project may hold` };
    }
    const existing = files.get(key);
    if (!existing && files.size >= MAX_ARRIVING_UPLOADS) {
      return { refused: "too many file uploads are already in progress" };
    }
    const held = existing ?? { size: p.size, data: "", at: Date.now() };
    if (p.from !== held.data.length || p.size !== held.size) return { from: held.data.length };
    if (held.data.length + p.data.length > p.size) {
      files.delete(key);
      return { refused: "the file came longer than it said" };
    }
    let buffered = 0;
    for (const [otherKey, entry] of files) {
      if (otherKey !== key) buffered += entry.data.length;
    }
    const maxBuffered = 2 * Math.ceil((maxBytes * 4) / 3);
    if (buffered + held.data.length + p.data.length > maxBuffered) {
      files.delete(key);
      return { refused: "too many upload bytes are already buffered" };
    }
    const data = held.data + p.data;
    if (data.length < p.size) {
      files.set(key, { size: p.size, data, at: Date.now() });
      return { from: data.length };
    }
    files.delete(key);
    return { bytes: new Uint8Array(Buffer.from(data, "base64")) };
  } finally {
    letGoOfStale();
  }
}

export function registerAppTools(server: McpServer, ctx: McpContext): void {
  const { linkTo, shownIn, bound, current, onDoc, onDocument } = ctx;

  server.registerResource(
    "view",
    viewAddress(),
    { title: `${brand().name} in the chat`, description: `A document as ${brand().name} draws it in a chat, with its controls: the page a host draws under show_document or list_documents.`, mimeType: RESOURCE_MIME_TYPE },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: await mcpAppPage() }] }),
  );

  onDocument(
    "show_document",
    {
      description: "Show the 3D part and sliders inline in chat. Call when ready to inspect, not on every build.",
      inputSchema: z.object({}).strict(),
      annotations: READ_ONLY,
      ...shownIn,
    },
    onDoc(async () => {
      const s = await current();
      if (!s.history.length) return json({ ok: false, document: s.id, error: "nothing is built in this document yet: call build_project first, then show_document" }, true);
      return json({ ok: true, document: s.id, ...(s.title ? { title: s.title } : {}), version: s.history.length, url: linkTo(s) });
    }),
  );

  const drawn = async (s: Session, said?: string): Promise<AppView<CadStage>> => {
    const v = await viewOf(s);
    return {
      document: s.id,
      ...(v.title ? { title: v.title } : {}),
      version: v.history.length,
      url: linkTo(s),
      ...(v.line ? { line: v.line } : {}),
      level: v.level,
      problems: v.problems,
      ...(v.report && !v.report.ok ? { error: v.report.error ?? "it did not build" } : {}),
      ...(said ? { said } : {}),
      panel: { params: v.panel.params, groups: v.panel.groups },
      stage: await partStage(s, {}, v),
    };
  };

  const forView = (fields: object, words: string): CallToolResult => ({ content: [{ type: "text", text: words }], structuredContent: fields as Record<string, unknown> });
  const refusedInView = (words: string): CallToolResult => ({ content: [{ type: "text", text: words }], isError: true });

  onDocument(
    "view_document",
    {
      description: "UI-only: chat view read (not for model).",
      inputSchema: z.object(STAGE_ASKS),
      annotations: READ_ONLY,
      _meta: ONLY_THE_VIEW,
    },
    async (asked: { mesh?: string; derived?: string; from?: number; picture?: boolean }) => {
      const s = await current();
      return inUse(s, async () => {
        if (Object.values(asked).some((v) => v !== undefined)) return forView({ document: s.id, stage: await partStage(s, asked) }, `more of what the view of ${s.id} draws`);
        const v = await drawn(s);
        return forView(v, `version ${v.version}${v.title ? ` of "${v.title}"` : ""}, as its view in the chat draws it`);
      });
    },
  );

  onDocument(
    "view_documents",
    {
      description: "UI-only: chat view document list (not for model).",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
      _meta: ONLY_THE_VIEW,
      optional: true,
    },
    async () => {
      const listed = (await listDocuments("")).slice(0, LISTED_IN_VIEW).map(({ id, title, versions, updatedAt }) => ({ id, ...(title ? { title } : {}), versions, updatedAt }));
      return forView({ documents: listed }, `${listed.length} documents`);
    },
  );

  onDocument(
    "view_edit",
    {
      description: "UI-only: chat view slider edit (not for model; use set_param).",
      // Loose wire schema validated via `CONTROL_EDITS` to keep tools/list compact.
      inputSchema: z.object({ edits: z.array(z.record(z.string(), z.unknown())), sent: z.number().optional() }),
      annotations: EDIT,
      _meta: ONLY_THE_VIEW,
    },
    async ({ edits: asked, sent }: { edits: unknown; sent?: number }) => {
      const edits = CONTROL_EDITS.safeParse(asked);
      if (!edits.success) return json({ ok: false, error: `not the controls' edits: ${edits.error.issues[0]?.message ?? "unknown"}` }, true);
      const s = await current();
      return inUse(s, async () => {
        const made = await panelEdit(s, edits.data, { sent });
        const r = "superseded" in made ? made : made.r;
        const limit = "superseded" in made ? undefined : made.limit;
        const said = "superseded" in r ? "a later value took this one's place" : "refused" in r ? (r.by === "writer" ? `an agent is working on it: ${r.refused}` : r.refused) : limit ? `the program refuses it: ${limit.why}` : !r.ok ? `it did not build (${r.error ?? "see its report"}), so it stays as it was` : undefined;
        const v = await drawn(s, said);
        if (said || "superseded" in made) return forView(v, `nothing changed: ${said}`);
        return forView({ ...v, made: made.versions }, `version ${made.versions}, edited by hand in its view`);
      });
    },
  );

  onDocument(
    "view_add_file",
    {
      description: "UI-only: chat view file upload (not for model; use add_file).",
      inputSchema: z.object({
        name: z.string().min(1).max(200),
        upload: z.string().min(1).max(64),
        size: z.number().int().min(1),
        from: z.number().int().min(0),
        data: z.string(),
      }),
      annotations: EDIT,
      _meta: ONLY_THE_VIEW,
    },
    async (chunk: Chunk) => {
      const s = await current();
      return inUse(s, async () => {
        const got = arrived(s.id, chunk);
        if ("from" in got) return forView({ document: s.id, from: got.from }, `the file goes on from ${got.from}`);
        if ("refused" in got) return forView(await drawn(s, got.refused), `nothing added: ${got.refused}`);
        const { r, versions } = await edited(s, () => addFiles(s, [{ name: chunk.name, bytes: got.bytes }], { unique: true }));
        const v = await drawn(s, "refused" in r ? r.refused : undefined);
        if ("refused" in r) return forView(v, `nothing added: ${r.refused}`);
        if (r.saved === "draft") return forView({ ...v, added: r.paths[0] }, `added ${r.paths[0]} by hand in its view, beside the changes not built yet: the next build has it`);
        return forView({ ...v, added: r.paths[0], made: versions }, `added ${r.paths[0]} by hand in its view: version ${versions}`);
      });
    },
  );

  onDocument(
    "view_point",
    {
      description: "UI-only: chat view selection update (not for model; use pointed).",
      inputSchema: z.object({ pointed: z.record(z.string(), z.unknown()) }),
      annotations: EDIT,
      _meta: ONLY_THE_VIEW,
    },
    async ({ pointed }: { pointed: Record<string, unknown> }) => {
      const said = z.object(POINTING_FIELDS).safeParse(pointed);
      if (!said.success) return json({ ok: false, error: `not what the view points at: ${said.error.issues[0]?.message ?? "unknown"}` }, true);
      const s = await current();
      pointAt(s, { faces: said.data.faces ?? [], section: said.data.section });
      return forView({ document: s.id }, "kept: pointed shows it");
    },
  );

  onDocument(
    "view_annotate",
    {
      description: "UI-only: chat view 3D ink edit (not for model).",
      inputSchema: z.object({ edit: z.record(z.string(), z.unknown()) }),
      annotations: EDIT,
      _meta: ONLY_THE_VIEW,
    },
    async ({ edit }: { edit: Record<string, unknown> }) => {
      const asked = DRAWING_EDIT.safeParse(edit);
      if (!asked.success) {
        const issue = asked.error.issues[0];
        return refusedInView(`not an edit the view makes${issue ? `: ${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}` : ""}`);
      }
      const s = await bound();
      return inUse(s, async () => {
        const drawings = await keptByHand(s, asked.data);
        if (typeof drawings === "string") return refusedInView(drawings);
        return forView({ document: s.id, drawings }, "kept by hand in its view");
      });
    },
  );
}

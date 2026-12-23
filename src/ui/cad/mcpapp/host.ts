import { App, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type { Drawing, Edit as DrawingEdit } from "../../../cad/drawings";
import type { FaceNote } from "../../../cad/pointed";
import { SECTION_PLANE, type SectionPlane } from "../../../cad/section";
import type { DerivedInChat, MeshInChat, PictureInChat } from "../../../cad/shared";
import { brand } from "../../../shared/built";
import type { AppView, PanelEdit, ParamValue } from "../../../shared/types";
import { shrunk } from "@platform/ui/attachments.ts";
import { store } from "@platform/ui/store.ts";
import { buildMeshOf, type ShownMesh } from "../mesh";
import type { StandardView } from "../Viewport";

export type CadAppView = Omit<AppView, "stage"> & { stage: MeshInChat };
export type ControlEdit = Exclude<PanelEdit, { op: "source" }>;

export interface ListedDocument {
  id: string;
  title?: string;
  versions: number;
  updatedAt: number;
}

interface ShownRequest {
  view?: StandardView;
  section?: SectionPlane | false;
  apart?: number;
  motions?: Record<string, number>;
}

export interface PartHandle {
  show(asked: ShownRequest): Promise<string>;
}

interface Held {
  document?: string;
  view?: CadAppView;
  failed?: string;
  host?: McpUiHostContext;
  drawn: boolean;
  picking?: boolean;
}

/** How long a stage stays drawn once scrolled out of sight. */
export const LET_GO_MS = 1500;

/** How long a tool waits for the stage it acts on to be drawn again. */
const DRAWN_WITHIN_MS = 15_000;

/** Max base64 characters per file upload call (under the 256 KiB host tool limit). */
export const FILE_CHUNK = 180_000;

/** Photos larger than this are resized to JPEG before upload. */
const PHOTO_SIDE = 2560;
const PHOTO_BYTES = 4 << 20;

/** Max meshes cached in memory (current + previous, avoiding unbounded growth across param edits). */
const KEPT_MESHES = 2;

const SHOW_SCHEMA = z.object({
  view: z.enum(["iso", "front", "back", "left", "right", "top", "bottom"]).optional().describe("look from this side, the part framed"),
  section: z
    .union([SECTION_PLANE.pick({ axis: true, offset: true }), z.literal(false)])
    .optional()
    .describe("cut it open on this plane, mm along the axis, e.g. { axis: 'y', offset: 12 }; false puts it back together"),
  apart: z.number().min(0).max(1).optional().describe("an assembly's pieces pulled apart: 0 together, 1 all the way"),
  motions: z.record(z.string(), z.number()).optional().describe("its motions at these values, by name; {} back at rest"),
});

/** External store so host notifications and tools can update state before React mounts. */
function createHeldState() {
  const held = store<Held>({ drawn: true });
  return { ...held, set: (change: Partial<Held>) => held.set({ ...held.get(), ...change }) };
}
export type HostState = ReturnType<typeof createHeldState>;

function createExposedPart() {
  let handle: PartHandle | null = null;
  const waiting = new Set<(h: PartHandle) => void>();
  return {
    set(h: PartHandle | null) {
      handle = h;
      if (h) {
        for (const resolve of waiting) resolve(h);
        waiting.clear();
      }
    },
    async ready(): Promise<PartHandle> {
      if (handle) return handle;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(onReady);
          reject(new Error("the view is not drawn: scroll it into sight"));
        }, DRAWN_WITHIN_MS);
        const onReady = (h: PartHandle) => {
          clearTimeout(timer);
          resolve(h);
        };
        waiting.add(onReady);
      });
    },
  };
}

export const valueOf = (v: ParamValue): number | boolean | string | number[] => (v.kind === "vector" ? v.values : v.value);

export const saidOf = (edits: ControlEdit[]): string =>
  edits.map((e) => (e.op === "set" ? `set ${e.name} to ${JSON.stringify(e.value)}` : e.op === "number" ? `set the ${e.label} on line ${e.at.line} to ${e.value}` : e.op === "range" ? `set the range of ${e.name} to ${e.min}–${e.max} by ${e.step}` : e.op === "material" ? `set material to ${JSON.stringify(e.material)}` : "name" in e ? `reset ${e.name}` : `reset the group ${e.group || "at the top"}`)).join(", ");

const namedIn = (args: Record<string, unknown> | undefined): string | undefined => (typeof args?.document === "string" ? args.document : typeof args?.id === "string" ? args.id : undefined);

const textOf = (content: unknown): string | undefined => (content as Array<{ type: string; text?: string }> | undefined)?.find((c) => c.type === "text")?.text;

function answeredIn(content: unknown): string | undefined {
  try {
    const said = JSON.parse(textOf(content) ?? "") as { document?: unknown };
    return typeof said.document === "string" ? said.document : undefined;
  } catch {
    return undefined;
  }
}

export async function asSent(file: File): Promise<{ name: string; bytes: Uint8Array }> {
  const photo = /^image\/(jpeg|png|webp|heic|heif|avif|bmp)$/.test(file.type);
  if (photo) {
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (bitmap && (Math.max(bitmap.width, bitmap.height) > PHOTO_SIDE || file.size > PHOTO_BYTES)) {
      const canvas = shrunk(bitmap, PHOTO_SIDE);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.9));
      if (blob) return { name: file.name.replace(/\.[^.]*$/, "") + ".jpg", bytes: new Uint8Array(await blob.arrayBuffer()) };
    }
  }
  return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
}

export function base64Of(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += btoa(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  return out;
}

async function gunzipped(text: string): Promise<ArrayBuffer> {
  if (!text) return new ArrayBuffer(0);
  const zipped = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  return new Response(new Blob([zipped]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

export async function jpeg(picture: Blob, width: number): Promise<string> {
  return shrunk(await createImageBitmap(picture), width, Infinity).toDataURL("image/jpeg", 0.8);
}

/** Thrown when a document advances past the mesh currently streaming in chunks. */
export class MovedPast extends Error {}

const meshCache = new Map<string, Promise<ShownMesh>>();

export function readMesh(name: string, first: MeshInChat, askMesh: (mesh: string, from: number) => Promise<MeshInChat>): Promise<ShownMesh> {
  let kept = meshCache.get(name);
  if (kept) meshCache.delete(name);
  else {
    kept = meshFrom(first, askMesh);
    kept.catch(() => meshCache.delete(name));
  }
  meshCache.set(name, kept);
  for (const old of [...meshCache.keys()].slice(0, Math.max(0, meshCache.size - KEPT_MESHES))) meshCache.delete(old);
  return kept;
}

async function meshFrom(first: MeshInChat, askMesh: (mesh: string, from: number) => Promise<MeshInChat>): Promise<ShownMesh> {
  let text = first.chunk ?? "";
  while (text.length < (first.size ?? 0)) {
    const more = await askMesh(first.mesh!, text.length);
    if (more.mesh !== first.mesh || more.size !== first.size || !more.chunk) throw new MovedPast();
    text += more.chunk;
  }
  return { ...buildMeshOf(await gunzipped(text)), build: first.build ?? first.mesh!, motion: first.motion ?? first.mesh! };
}

interface DerivedTarget {
  askDerived: (derived: string, from: number) => Promise<DerivedInChat>;
  again: () => void;
  mesh?: string;
}

let derivedTarget: DerivedTarget | null = null;
let fetchInstalled = false;

export function setDerivedTarget(target: DerivedTarget) {
  derivedTarget = target;
}

/**
 * Intercept viewport `/api/session/<id>/mesh?...` requests and fulfill them via the host in chunks,
 * since the sandboxed MCP App iframe cannot reach server URLs directly.
 */
function installDerivedFetch() {
  if (fetchInstalled) return;
  fetchInstalled = true;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const derived = /^\/api\/session\/[^/?]+\/mesh(\?[^#]*)$/.exec(url);
    if (!derived || !derivedTarget) return nativeFetch(input, init);
    const { askDerived, again, mesh } = derivedTarget;
    let text = "";
    let of: string | undefined;
    for (;;) {
      const answer = await askDerived(derived[1], text.length);
      if (text && answer.of !== of) {
        text = "";
        continue;
      }
      of = answer.of;
      text = text.slice(0, answer.from) + answer.chunk;
      if (text.length < answer.size && answer.chunk) continue;
      if (of !== mesh) again();
      return new Response(await gunzipped(text), { headers: { "content-type": answer.type } });
    }
  };
}

function showPartSummary(asked: ShownRequest): string {
  const parts = [
    asked.view && `seen from the ${asked.view === "iso" ? "corner" : asked.view}`,
    asked.section === false ? "put back together" : asked.section && `cut across ${asked.section.axis} at ${asked.section.offset} mm`,
    asked.apart !== undefined && `pulled apart ${Math.round(asked.apart * 100)}%`,
    asked.motions && (Object.keys(asked.motions).length ? `posed at ${JSON.stringify(asked.motions)}` : "back at rest"),
  ].filter(Boolean);
  return parts.length ? `The person's view now shows the part ${parts.join(", ")}.` : "The person's view, as they see it.";
}

export interface McpHost {
  app: App;
  state: HostState;
  read: () => Promise<void>;
  edit: (edits: ControlEdit[]) => Promise<CadAppView>;
  addFileChunk: (args: { name: string; upload: string; size: number; from: number; data: string }) => Promise<CadAppView | { from: number }>;
  listDocuments: () => Promise<ListedDocument[]>;
  askMesh: (mesh: string, from: number) => Promise<MeshInChat>;
  askDerived: (derived: string, from: number) => Promise<DerivedInChat>;
  askPicture: () => Promise<PictureInChat>;
  point: (pointed: { faces: FaceNote[]; section?: SectionPlane }, told: string) => Promise<void>;
  annotate: (edit: DrawingEdit, told: (drawings: Drawing[]) => string) => Promise<Drawing[] | undefined>;
  tell: (sort: "edit" | "point" | "annotate" | "file", text: string) => void;
  expose: (handle: PartHandle | null) => void;
}

export async function connectMcpHost(): Promise<McpHost> {
  installDerivedFetch();
  const state = createHeldState();
  const part = createExposedPart();
  const lately: Record<"edit" | "point" | "annotate" | "file", string> = { edit: "", point: "", annotate: "", file: "" };

  const app = new App({ name: brand().name, version: "1" }, { availableDisplayModes: ["inline", "fullscreen"] }, { autoResize: true });

  const setDocument = (document: string | undefined) => {
    if (document && !state.get().document) state.set({ document });
  };
  app.ontoolinput = ({ arguments: args }) => setDocument(namedIn(args));
  app.ontoolresult = (result) => {
    setDocument(answeredIn(result.content));
    if (state.get().document) return;
    state.set(result.isError ? { failed: textOf(result.content) ?? "the call failed" } : { picking: true });
  };
  app.onhostcontextchanged = () => state.set({ host: app.getHostContext() });

  const call = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = await app.callServerTool({ name: tool, arguments: { document: state.get().document, ...args } });
    if (r.isError || !r.structuredContent) throw new Error(textOf(r.content) ?? `${tool} answered nothing`);
    return r.structuredContent as Record<string, unknown>;
  };

  const tell = (sort: "edit" | "point" | "annotate" | "file", text: string) => {
    lately[sort] = text;
    const said = Object.values(lately).filter(Boolean);
    void app.updateModelContext({ content: [{ type: "text", text: `In ${brand().name}'s view of document ${state.get().document} in the chat, by hand: ${said.join(" ")}` }] }).catch(() => undefined);
  };

  const read = () =>
    call("view_document", {}).then(
      (v) => state.set({ view: v as unknown as CadAppView, failed: undefined }),
      (e: unknown) => state.set({ failed: e instanceof Error ? e.message : String(e) }),
    );

  // Register before connect so hosts that query tools immediately on connect see show_part.
  app.registerTool(
    "show_part",
    {
      description:
        "Change what the person sees of the part in its view in the chat — the side it is seen from, a section cut, an assembly pulled apart, its motions posed — and see it: answers with a picture of the view as they now see it. Call it with nothing to see the view as it is. look shows you the part without changing their view.",
      inputSchema: SHOW_SCHEMA,
    },
    async (args: Record<string, unknown>) => {
      if (!state.get().document) return { content: [{ type: "text", text: "This view shows no document yet." }], isError: true };
      if (!state.get().view?.version) await read();
      if (!state.get().view?.version) return { content: [{ type: "text", text: "Nothing is built in this document yet: there is nothing to show until a version is built." }], isError: true };
      state.set({ drawn: true });
      try {
        const asked = SHOW_SCHEMA.parse(args) as ShownRequest;
        const picture = await (await part.ready()).show(asked);
        return {
          content: [
            { type: "text", text: showPartSummary(asked) },
            { type: "image" as const, mimeType: /^data:([^;]+)/.exec(picture)?.[1] ?? "image/png", data: picture.slice(picture.indexOf(",") + 1) },
          ],
        };
      } catch (e) {
        return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
      }
    },
  );

  // Let autoResize shrink short frames (e.g. an empty new document) to content height.
  document.documentElement.style.minHeight = document.body.style.minHeight = "0";
  await app.connect();
  state.set({ host: app.getHostContext() });

  return {
    app,
    state,
    read,
    edit: async (edits) => (await call("view_edit", { edits, sent: Date.now() })) as unknown as CadAppView,
    addFileChunk: async (args) => (await call("view_add_file", args)) as unknown as CadAppView | { from: number },
    listDocuments: async () => ((await call("view_documents", {})).documents ?? []) as ListedDocument[],
    askMesh: async (mesh, from) => ((await call("view_document", { mesh, from })).stage ?? {}) as MeshInChat,
    askDerived: async (derived, from) => ((await call("view_document", { derived, from })).stage ?? {}) as DerivedInChat,
    askPicture: async () => ((await call("view_document", { picture: true })).stage ?? {}) as PictureInChat,
    point: async (pointed, told) => {
      await call("view_point", { pointed });
      tell("point", told);
    },
    annotate: async (edit, told) => {
      const answer = (await call("view_annotate", { edit })) as { drawings?: Drawing[] };
      tell("annotate", told(answer.drawings ?? []));
      return answer.drawings;
    },
    tell,
    expose: part.set,
  };
}

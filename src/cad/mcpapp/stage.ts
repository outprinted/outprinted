import { memo, perProcess } from "@platform/shared/process.ts";
import { z } from "zod";
import type { Session } from "../../document/session";
import { streamMade } from "../../engine/build/outputs";
import type { BuildState } from "../../engine/build/state";
import type { DocumentView } from "../../shared/types";
import { buildMesh, meshName } from "../read";
import { derivedView } from "../routes";
import { type CadStage, type CadView, type DerivedInChat, MESH_CHUNK } from "../shared";
import { stagePicture } from "../sheet";

/** Lazily loads the self-contained MCP App HTML bundle. */
export const mcpAppPage = async (): Promise<string> => (await import("../../ui/cad/mcpapp/view.tsx?page")).default;

/**
 * A part's stage in a chat's view (`partStage`, the core's
 * mcp/appTools.ts `view_document`): the build on screen's mesh, as the
 * viewport reads it (/mesh/<name>, routes.ts BUILD_MESH), gzipped and in
 * base64, a chunk a call from where the view asks, with what the viewport
 * offers on that build (its take-apart slider, its motions, its pieces,
 * its hardware) and the drawings on the part, hidden ones among them for
 * Draw's list; and the views derived from it — pulled apart, posed, with
 * its hardware drawn — as /mesh answers them (routes.ts `derivedView`),
 * which the viewport asks for at that address and the view asks for here,
 * the frame reaching no address. Only the build the document shows, as
 * those routes: a view that asks for another mesh, one an edit since moved
 * past, is answered the one on screen from its start, and reads the
 * document again; each chunk of a derived view names the build's mesh it
 * is of (`of`), which the view starts again for, or reads the document
 * again where it is not the one it draws.
 */

/** What the view asks for more of: the mesh it is reading, or a view derived from the build, from where it got to. */
export const STAGE_ASKS = {
  mesh: z.string().optional().describe("the mesh being read"),
  derived: z.string().optional().describe("a derived view's query, as /mesh takes it"),
  from: z.number().int().min(0).optional().describe("where to go on from"),
  picture: z.boolean().optional().describe("the build's picture, where the view cannot draw it in 3D"),
};

/** The derived views a view may ask for, by /mesh's query's names. */
const DERIVED = ["explode", "poses", "hardware", "fit_map"] as const;

/** What was last packed, by name, so each chunk of one is cut from one packing: a mesh's name, or a derived view's query of a build, which never changes. */
const packed = perProcess("mcp-app-packed", () => memo<string, Promise<{ type: string; data: string }>>({ most: 8 }));

/** Bytes as they go to the view: gzipped, in base64. */
const pack = async (body: ReadableStream<Uint8Array>): Promise<string> => Buffer.from(await new Response(new Response(body).body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer()).toString("base64");

/** The chunk of `all` from `from`. */
const chunkOf = (all: string, from: number) => ({ size: all.length, from, chunk: all.slice(from, from + MESH_CHUNK) });

/**
 * The stage's fields of a document: a derived view where it asks for one;
 * else its mesh, from `from` where it asks for the one on screen, else from
 * the start, with what the viewport offers on it where the view of the
 * document is handed (the first answer).
 */
export async function partStage(doc: BuildState, asked: { mesh?: string; derived?: string; from?: number; picture?: boolean }, view?: DocumentView): Promise<CadStage> {
  if (asked.picture) return { picture: (await stagePicture(doc)) ?? undefined };
  if (asked.derived !== undefined) return derivedStage(doc, asked.derived, asked.from ?? 0);
  if (!doc.shown) return {};
  const mesh = await buildMesh(doc.shown);
  const { data } = await packed.get(mesh, async () => {
    const stream = await streamMade(mesh);
    if (!stream) throw new Error(`the mesh ${mesh} is not kept`);
    return { type: "application/octet-stream", data: await pack(stream) };
  });
  const cad = view as CadView | undefined;
  const offered = cad ? { ...(cad.build && cad.motion ? { build: cad.build, motion: cad.motion } : {}), ...(cad.explode ? { explode: cad.explode } : {}), ...(cad.motions?.length ? { motions: cad.motions } : {}), ...(cad.pieces ? { pieces: cad.pieces } : {}), ...(cad.panel.hardware ? { hardware: true as const } : {}), ...(cad.drawings?.length ? { drawings: cad.drawings } : {}) } : {};
  return { mesh, ...chunkOf(data, asked.mesh === mesh ? Math.min(asked.from ?? 0, data.length) : 0), ...offered };
}

/** A view derived from the build on screen, as /mesh answers the query (only its own names, each =1): the build's mesh it is of, by name, its type and bytes, from `from`. */
async function derivedStage(doc: BuildState, query: string, from: number): Promise<DerivedInChat> {
  const asked = new URLSearchParams(query);
  const kept = new URLSearchParams(DERIVED.filter((name) => asked.get(name) === "1").map((name) => [name, "1"]));
  // The core hands a stage the document itself (mcp/server.ts), which /mesh's answer settles and readies.
  const s = doc as Session;
  const { type, data } = await packed.get(`${doc.id}\n${doc.shown?.output ?? ""}\n${kept}`, async () => {
    const answer = await derivedView(s, kept);
    return { type: answer.headers.get("content-type") ?? "application/octet-stream", data: answer.body ? await pack(answer.body) : "" };
  });
  return { derived: `?${kept}`, of: doc.shown ? meshName(doc.shown.output) : "", type, ...chunkOf(data, Math.min(from, data.length)) };
}

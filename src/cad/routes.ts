import { createHash } from "node:crypto";
import { z } from "zod";
import { documentExists, ready, type Session, settled } from "../document/session";
import { streamMade } from "../engine/build/outputs";
import type { BuildState } from "../engine/build/state";
import { json, KEPT_FOR_GOOD } from "@platform/shared/response.ts";
import { hardwareMesh, hardwareView, treeFitMap, treeMoments, treePrintedPose } from "./build123d/tree";
import { EDIT } from "./drawings";
import { drawingsOn, keptByHand } from "./drawn";
import { assemblyView, explodeView } from "./explode";
import { withFields } from "./mesh/meshbin";
import { handlesOf } from "./handles";
import { FACE, POINTING_FIELDS } from "./pointed";
import { buildMesh, meshName, mountedHostOf } from "./read";
import { VIEW_NAMES } from "./shapes";
import type { MeshIdentity } from "./shared";
import { stagePicture, viewSheet } from "./sheet";
import { sourcesOf } from "./source";
import { pointAt } from "./stage";
import { cadOf, identityOf, onScreen } from "./state";

/**
 * CAD's routes under a document's id (routes/api/$.ts DOC_ROUTES
 * registers them), run as the core's routes there are: for the person
 * asking, on their document, where it is held.
 */

/** Per-document route handler context (`/api/session/$id/*`). */
type Call = { request: Request; params: { id: string } & Record<string, string>; open(): Promise<Session> };

/**
 * Derived mesh views (`/mesh?explode=1|poses=1|hardware=1`): streams binary
 * varint meshes (`mesh/meshbin.ts`) with request fields spliced into the header.
 */
export const MESH = {
  GET: async ({ request, open }: Call) => derivedView(await open(), new URL(request.url).searchParams),
};

/** A view derived from the document's build, as /mesh answers it: what a chat's view of the document asks for too (mcpapp/stage.ts). */
export async function derivedView(s: Session, query: URLSearchParams): Promise<Response> {
  const first = await answer(s, query);
  if (first) return first;
  // A view whose mesh the store no longer keeps — swept a week on, under a document this process held all along — is made again, once: of the build on screen, or of its Hardware view.
  const of = query.get("hardware") ? hardwareView(onScreen(s)) : onScreen(s);
  if (of) {
    const views = cadOf(of);
    delete views.explode;
    delete views.spin;
  }
  return (await answer(s, query)) ?? json({ empty: true, error: "that view is no longer kept: ask again after the next build" });
}

/** The answer to a request for the document's mesh, or null where the mesh of a view it names is no longer kept. */
async function answer(s: Session, query: URLSearchParams): Promise<Response | null> {
  // A view derived from the document — pulled apart, posed, with its
  // hardware drawn — is of the build on screen (state.ts onScreen):
  // where the latest edit did not build, the last good one, which the page
  // shows. It names the geometry it is of (state.ts identityOf), read in
  // the same step that starts its render: an edit that lands while it
  // renders leaves the name with what was rendered.
  // ?hardware=1, alone or with explode or poses: the same view of the
  // part with its bought parts drawn, as its language draws them
  // (build123d/tree.ts hardwareView) — none where it draws none, and says it is
  // the hardware view.
  const derived = async <T>(render: (of: BuildState) => T | null | Promise<T | null>): Promise<{ named: MeshIdentity & { hardware?: true }; made: T | null }> => {
    if (!query.get("hardware")) {
      await settled(s);
      const shown = onScreen(s);
      return { named: await identityOf(shown), made: await render(shown) };
    }
    await ready(s);
    const shown = onScreen(s);
    const named = { ...(await identityOf(shown)), hardware: true as const };
    const of = hardwareView(shown);
    return { named, made: of && (await render(of)) };
  };
  // ?explode=1: lightweight explode vectors and body names applied to the rest mesh on the GPU.
  if (query.get("explode")) {
    const { named, made: view } = await derived(explodeView);
    if (!view) return json({ empty: true });
    return json({ ...named, explode: view.map });
  }
  if (query.get("poses")) {
    const { named, made } = await derived((of) => {
      const motions = treeMoments(of);
      const printed = treePrintedPose(of);
      return motions || printed ? { ...(motions ? { motions } : {}), ...(printed ? { printed } : {}) } : null;
    });
    return json(made ? { ...named, ...made } : { empty: true });
  }
  if (query.get("fit_map")) {
    await ready(s);
    const shown = onScreen(s);
    const named = { ...(await identityOf(shown)), hardware: true as const };
    const mapped = await treeFitMap(shown, (await assemblyView(shown))?.pieces);
    if (!mapped) return json({ empty: true });
    const host = shown.shown ? await mountedHostOf(shown.shown).catch(() => null) : null;
    return streamed(mapped.mesh, { ...named, fitMap: mapped.stats, ...(host ? { host } : {}) });
  }
  if (query.get("hardware")) {
    const { named, made: shown } = await derived((of) => (of.shown ? { of, shown: of.shown } : null));
    if (!shown) return json({ empty: true });
    const host = await mountedHostOf(shown.shown).catch(() => null);
    return streamed((await hardwareMesh(shown.of)) ?? (await buildMesh(shown.shown)), { ...named, ...(host ? { host } : {}) });
  }
  return json({ error: "name a view: ?explode=1, ?poses=1, ?fit_map=1 or ?hardware=1 (the build's own mesh is /mesh/<name>, the document's view its document route)" }, 400);
}

/** The mesh kept under `name`, streamed with `fields` in its header; null where it is no longer kept. */
async function streamed(name: string, fields: Record<string, unknown>): Promise<Response | null> {
  const stored = await streamMade(name);
  return stored && new Response(withFields(stored, fields), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
}

/**
 * Streams a part build's immutable binary mesh by its content-addressed name
 * (`meshName`, cached by the browser via `KEPT_FOR_GOOD`). Returns 404 when
 * `params.name` does not match the document's current shown build.
 */
export const BUILD_MESH = {
  GET: async ({ params, open }: Call) => {
    const s = await ready(await open());
    if (!s.shown || meshName(s.shown.output) !== params.name) return json({ ok: false, error: "that is not the build this document shows: read the document again" }, 404);
    return (await sent(streamMade(await buildMesh(s.shown)))) ?? json({ ok: false, error: "the build's mesh is not kept: build the part again" }, 404);
  },
};

/** The mesh `stored` streams, to be kept by the browser for good; null where nothing is kept under its name. */
async function sent(stored: Promise<ReadableStream<Uint8Array> | null>): Promise<Response | null> {
  const body = await stored;
  return body && new Response(body, { headers: { "content-type": "application/octet-stream", "cache-control": KEPT_FOR_GOOD } });
}

/** The widths a list's picture of a part is drawn at: a card at 1x to a wide one at 2x. */
const LISTED = { least: 160, most: 1280 } as const;

/**
 * Render PNG of the shown build (`/picture`): full view sheet for non-WebGL
 * fallback, or `?width=<160..1280>` single-view render with ETag caching (204
 * if unbuilt), optionally scoped by `?view=<name>` and `?hardware=1|true`.
 */
export const PICTURE = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: false, error: "no such document" }, 404);
    const query = new URL(request.url).searchParams;
    const asked = query.get("width");
    const hwParam = query.get("hardware");
    const hardware = hwParam === "1" || hwParam === "true";
    const viewParam = query.get("view");
    if (viewParam !== null && !(VIEW_NAMES as readonly string[]).includes(viewParam)) {
      return json({ ok: false, error: `unknown view "${viewParam}"; valid views: ${VIEW_NAMES.join(", ")}` }, 400);
    }
    const s = await ready(await open());
    if (asked === null) {
      const picture = await stagePicture(s, { ...(hardware ? { hardware: true } : {}), ...(viewParam ? { views: [viewParam] } : {}) });
      if (!picture) return json({ ok: false, error: "nothing is built to picture" }, 404);
      return new Response(Buffer.from(picture.slice(picture.indexOf(",") + 1), "base64"), { headers: { "content-type": "image/png", "cache-control": "no-cache" } });
    }
    const width = Math.round(Math.min(LISTED.most, Math.max(LISTED.least, Number(asked) || LISTED.least)));
    const views = [viewParam ?? "isometric"];
    const sheet = s.shown ? await viewSheet(onScreen(s), { views, width, ...(viewParam === "section" ? { section: cadOf(s).section } : {}), ...(hardware ? { hardware: true } : {}) }) : null;
    if (!sheet || typeof sheet === "string") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    const png = Buffer.from(sheet.dataUrl.slice(sheet.dataUrl.indexOf(",") + 1), "base64");
    const tag = `"${createHash("sha256").update(png).digest("hex").slice(0, 32)}"`;
    if (request.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers: { etag: tag } });
    return new Response(png, { headers: { "content-type": "image/png", etag: tag, "cache-control": "no-cache" } });
  },
};

/** Document 3D drawings route (`/drawings`): GET returns drawings, POST applies one validated edit. */
export const DRAWINGS = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: false, error: "no such document" }, 404);
    return json({ ok: true, drawings: drawingsOn(await open()) });
  },
  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: false, error: "no such document" }, 404);
    const edit = EDIT.safeParse(await request.json().catch(() => null));
    if (!edit.success) {
      const issue = edit.error.issues[0];
      return json({ ok: false, error: `that is not an edit of the drawings${issue ? `: ${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}` : ""}` }, 400);
    }
    const drawings = await keptByHand(await open(), edit.data);
    if (typeof drawings === "string") return json({ ok: false, error: drawings }, 400);
    return json({ ok: true, drawings });
  },
};

const POINTING_BODY = z.object(POINTING_FIELDS);

/** Ephemeral viewport selection/drawing state (`/pointing`) synced for MCP agents. */
export const POINTING = {
  PUT: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: false, error: "no such document" }, 404);
    const body = POINTING_BODY.safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ ok: false, error: "the faces are not what the page sends" }, 400);
    const s = await open();
    const { faces = [], section, drawn } = body.data;
    pointAt(s, { faces, section, ...(drawn !== undefined ? { drawn } : {}) });
    return json({ ok: true });
  },
};

/** How many faces' code is asked for at once. */
const FACES_ASKED = 64;

/** `POST /source {faces}`: the calls of main.py each face of the build on screen came by (source.ts), null for one nothing is known of. */
export const SOURCE = {
  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const body = z.object({ faces: z.array(FACE).min(1).max(FACES_ASKED) }).safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: "the faces are not what the page sends" }, 400);
    return json({ faces: await sourcesOf(onScreen(await ready(await open())), body.data.faces) });
  },
};

/** `POST /source/handles {face}`: the handles a face of the build on screen is dragged by (handles.ts). */
export const HANDLES = {
  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const body = z.object({ face: FACE }).safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: "the face is not what the page sends" }, 400);
    return json({ handles: await handlesOf(onScreen(await ready(await open())), body.data.face) });
  },
};

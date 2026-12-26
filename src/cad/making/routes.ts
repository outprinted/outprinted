import { json } from "@platform/shared/response.ts";
import { ready, type Session } from "../../document/session";
import { streamMade } from "../../engine/build/outputs";
import { buildAllMesh } from "../read";
import { makingPlanOf } from "./plan";

type Call = { params: Record<string, string>; open(): Promise<Session> };

/** `GET /api/session/:id/making`: how the build on screen is made and put together (making/types.ts). */
export const MAKING_ROUTE = {
  GET: async ({ open }: Call) => {
    const plan = await makingPlanOf(await ready(await open()));
    return plan ? json({ ok: true, plan }) : json({ ok: false, error: "nothing is built to make" }, 404);
  },
};

/** `GET …/making/mesh/<build>`: the build's mesh with its bought parts drawn, each solid by its place, which the plan's steps name them by. Of the build asked for or none: one that landed meanwhile has other solids in those places. */
export const MAKING_MESH_ROUTE = {
  GET: async ({ params, open }: Call) => {
    const { shown } = await ready(await open());
    if (shown && shown.report.build !== params.build) return json({ ok: false, error: "that is not the build this document shows: read the document again" }, 404);
    const body = shown && (await streamMade(await buildAllMesh(shown)));
    return body ? new Response(body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }) : json({ ok: false, error: "nothing is built to make" }, 404);
  },
};

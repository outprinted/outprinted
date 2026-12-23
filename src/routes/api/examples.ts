import { handled } from "./-guard";
import { openExample } from "../../document/examples";
import { claim } from "../../shared/limits";
import { json } from "@platform/shared/response.ts";

/**
 * POST `{ id }` opens a built-in example as a new document and returns its id.
 * The list of examples is compiled into each language's page half.
 */
export const HANDLERS = handled({
  POST: async ({ request }) => {
    let id: unknown;
    try {
      id = ((await request.json()) as { id?: unknown }).id;
    } catch {
      return json({ ok: false, error: "body is not JSON" }, 400);
    }
    if (typeof id !== "string") return json({ ok: false, error: "id is required" }, 400);
    const slot = claim("render");
    if ("response" in slot) return slot.response;
    try {
      const r = await openExample(id);
      return r.ok ? json({ ok: true, id: r.session.id }) : json(r, 404);
    } finally {
      slot.release();
    }
  },
});

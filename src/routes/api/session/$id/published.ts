import { onDocument } from "../../-guard";
import { chosen, offerOf, publish, publishedOf, unpublish } from "../../../../commands/publish";
import { siteOrigin } from "../../../../commands/site";
import { claim } from "../../../../shared/limits";
import { json } from "@platform/shared/response.ts";

/**
 * The document's page on the site (commands/publish.ts), which the person's
 * Publish and Unpublish act on (src/ui/workbench/Publish.tsx): GET says
 * whether it has one and what was chosen for it, the site, and what the
 * dialog offers — the request to show, how many sliders sharing the program
 * takes; POST
 * `{ listed, program, request, license, category }` publishes the part as it is
 * built now, so chosen, at its own link again where it has one; DELETE
 * takes the page down. A refusal that signing in answers says `signIn`.
 */
export const HANDLERS = onDocument({
  GET: async ({ params, open }) => {
    const s = await open();
    const site = siteOrigin() ?? null;
    return json({ ok: true, published: publishedOf(params.id) ?? null, site, offer: await offerOf(s) });
  },

  POST: async ({ request, open }) => {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ ok: false, error: "the body is what was chosen, as JSON" }, 400);
    // Its files are the part's exports, each a render.
    const slot = claim("render");
    if ("response" in slot) return slot.response;
    try {
      const made = await publish(await open(), chosen(body));
      return "refused" in made ? json({ ok: false, error: `Not published: ${made.refused}.`, ...(made.signIn ? { signIn: true } : {}) }, made.signIn ? 401 : 409) : json({ ok: true, published: made });
    } finally {
      slot.release();
    }
  },

  DELETE: async ({ params, open }) => {
    await open();
    const down = await unpublish(params.id);
    if (typeof down === "object") return json({ ok: false, error: `Still published: ${down.refused}.`, ...(down.signIn ? { signIn: true } : {}) }, down.signIn ? 401 : 502);
    return json({ ok: true, published: null });
  },
});

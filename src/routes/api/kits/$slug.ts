import { handled } from "../-guard";
import { askFirst, readKit } from "../../../commands/kits";
import { siteOrigin } from "../../../commands/site";
import { kitPage } from "../../../shared/kits";
import { json } from "@platform/shared/response.ts";

/**
 * A kit read for its install (commands/kits.ts `readKit`): the site's word
 * on it, its newest files, their digest and what their code reaches, its
 * picture and its page, for the install dialog to show before anything is
 * installed; the site gives its files to an app signed in alone, so a read
 * this one is not signed in for says `signIn`. Installing is the
 * document's (session/$id/kits.ts), from this very read, named by its
 * digest. PUT `{ askFirst }`: the person wants to be asked before the agent
 * installs it by itself, or no longer does. It needs
 * no confirming header as sending a report does: a page of another site is
 * refused before it (account.ts `fromOutside`), and the agent's tools send
 * the app no request.
 */
export const HANDLERS = handled({
  GET: async ({ params }) => {
    const read = await readKit(params.slug);
    if ("refused" in read) return json({ ok: false, error: `It could not be read: ${read.refused}.`, ...(read.signIn ? { signIn: true } : {}) }, read.signIn ? 401 : 502);
    return json({ ok: true, ...read, page: kitPage(siteOrigin()!, read.kit.slug) });
  },
  PUT: async ({ params, request }) => {
    const body = (await request.json().catch(() => null)) as { askFirst?: unknown } | null;
    if (typeof body?.askFirst !== "boolean") return json({ ok: false, error: "the body is { askFirst }" }, 400);
    const refused = askFirst(params.slug, body.askFirst);
    return refused ? json({ ok: false, error: `Not changed: ${refused.refused}.` }, 409) : json({ ok: true });
  },
});

import { handled } from "../-guard";
import { accountNow, signOut, startSignIn } from "../../../commands/site";
import { json } from "@platform/shared/response.ts";

/**
 * The person's account at the site on this computer (commands/site.ts), as
 * Settings and the dialogs that publish show it: GET says who is signed in,
 * or the sign-in under way, or how the last one ended; POST starts a
 * sign-in and answers with the page of the site that approves it, which the
 * page opens in the person's browser while the server waits on the site;
 * DELETE signs out. The token never leaves the server.
 */
export const HANDLERS = handled({
  GET: () => json({ ok: true, ...accountNow() }),

  POST: async () => {
    const started = await startSignIn();
    return "refused" in started ? json({ ok: false, error: `Not signed in: ${started.refused}.` }, 502) : json({ ok: true, ...started });
  },

  DELETE: async () => {
    await signOut();
    return json({ ok: true, ...accountNow() });
  },
});

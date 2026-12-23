import { handled } from "../-guard";
import { kitList, LOOKED_AT, searchKits, shownKits } from "../../../commands/kits";
import { siteOrigin } from "../../../commands/site";
import { json } from "@platform/shared/response.ts";

/**
 * The kits people published, as Kits lists them (src/ui/workbench/Kits.tsx):
 * this computer's copy of the site's list (commands/kits.ts `kitList`, asked
 * of the site again where it is over `LOOKED_AT` old), searched here by `?q=`,
 * which never leaves the computer; each with whether the agent may install
 * it by itself (`shownKits`); with when the copy was made, the site it is
 * of, and why it could not be made afresh where it could not.
 */
export const HANDLERS = handled({
  GET: async ({ request }) => {
    const { kits, at, refused } = await kitList(LOOKED_AT);
    const q = new URL(request.url).searchParams.get("q") ?? "";
    return json({ ok: true, kits: shownKits(searchKits(kits, q)), at, site: siteOrigin() ?? null, ...(refused ? { error: `The list could not be brought up to date: ${refused}.` } : {}) });
  },
});

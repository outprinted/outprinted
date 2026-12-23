import { onDocument } from "../../-guard";
import { json } from "@platform/shared/response.ts";
import { compareVersions, historyChanges } from "../../../../document/changes";

/**
 * What each version of the document changed from the one before it, by its
 * index, as the History tab lists it (document/changes.ts): `{ changes }`,
 * null for the first version and for one whose files cannot be read. With
 * `?version=<n>`, version n against the one before it, or against
 * `&against=<m>`, as Changes on a version shows it: `{ compared }`, its
 * files' changed lines and the two builds compared among them.
 *
 *   curl http://localhost:3010/api/session/<id>/changes
 *   curl 'http://localhost:3010/api/session/<id>/changes?version=5'
 */
export const HANDLERS = onDocument({
  GET: async ({ request, open }) => {
    const asked = new URL(request.url).searchParams;
    if (!asked.has("version")) return json({ changes: await historyChanges(await open()) });
    const version = Number(asked.get("version"));
    const against = asked.has("against") ? Number(asked.get("against")) : version - 1;
    if (![version, against].every((n) => Number.isInteger(n) && n >= 1)) return json({ ok: false, error: "version and against are versions' numbers, from 1; version 1 has none before it" }, 400);
    const compared = await compareVersions(await open(), version - 1, against - 1, { builds: true });
    return "refused" in compared ? json({ ok: false, error: compared.refused }, 404) : json({ compared });
  },
});

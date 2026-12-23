import { handled } from "../-guard";
import { openShared, readShared } from "../../../commands/open";
import { claim } from "../../../shared/limits";
import { json } from "@platform/shared/response.ts";

/**
 * A part someone published on the site, by its id (commands/open.ts): GET
 * reads it for the Open dialog — the part, who published it, its picture,
 * and, where its program is shared, its files and what their code reaches;
 * it changes nothing here, so the site's "Open in outprinted" link, which
 * only brings the dialog up, never opens anything by itself. POST
 * `{ digest }` opens what the GET of that digest read as a new document,
 * built, and answers with its id: a change, which a page of another site
 * cannot ask for (account.ts `fromOutside`).
 */
export const HANDLERS = handled({
  GET: async ({ params }) => {
    const read = await readShared(params.id);
    if ("refused" in read) return json({ ok: false, error: `It could not be read: ${read.refused}.`, ...(read.signIn ? { signIn: true } : {}) }, read.signIn ? 401 : 502);
    const { program, ...rest } = read;
    return json({ ok: true, ...rest, program: program ? { files: program.files.map((f) => (f.text === undefined ? { path: f.path, size: Math.floor((f.base64!.length * 3) / 4) } : { path: f.path, text: f.text })) } : null });
  },

  POST: async ({ params, request }) => {
    const body = (await request.json().catch(() => null)) as { digest?: unknown } | null;
    if (typeof body?.digest !== "string") return json({ ok: false, error: "the body names the read it opens: { digest }" }, 400);
    // The new document builds, and a build is a program's run.
    const slot = claim("render");
    if ("response" in slot) return slot.response;
    try {
      const made = await openShared(params.id, body.digest);
      return "refused" in made ? json({ ok: false, error: `It was not opened: ${made.refused}.` }, 409) : json({ ok: true, ...made });
    } finally {
      slot.release();
    }
  },
});

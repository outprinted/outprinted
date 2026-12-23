import { z } from "zod";
import { onDocument } from "../../-guard";
import { markIntended, unmarkIntended } from "../../../../document/session";
import { json } from "@platform/shared/response.ts";

/** A fault as the status bar's item names it (shared/types.ts Fault). */
const FAULT = z.object({ kind: z.string().min(1), place: z.string().optional(), size: z.number().optional(), worse: z.enum(["more", "less"]).optional() });

/** A mark as the page sends it: the fault, the words it shows it in, and, putting back one Undo took away, when it was marked. */
const MARK = FAULT.extend({ said: z.string().min(1), at: z.number().optional() });

/**
 * The faults the person marks intended (engine/checks/intended.ts), as the
 * status bar's report marks and unmarks them. POST a fault with the words
 * the report shows it in marks it, in place of any mark of its kind and
 * place; a mark the page puts back with Undo comes with when it was made,
 * and is kept as it was. DELETE `?kind=&place=` takes back the mark of that
 * kind and place (Unmark), and answers it, which Undo sends again. Each is
 * written down with the document and told to every open page as it is;
 * nothing is built.
 *
 *   curl -X POST -H 'content-type: application/json' -d '{"kind":"open-surface","place":"lid","size":4,"worse":"more","said":"lid: not watertight — 4 open edges"}' http://localhost:3010/api/session/<id>/intended
 */
export const HANDLERS = onDocument({
  POST: async ({ request, open }) => {
    const parsed = MARK.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ ok: false, error: `not a fault: ${parsed.error.issues[0]?.message ?? "the body is { kind, place?, size?, worse?, said }"}` }, 400);
    const { at, ...mark } = parsed.data;
    const s = await open();
    await markIntended(s, { ...mark, at: at ?? Date.now() });
    return json({ ok: true, rev: s.rev });
  },

  DELETE: async ({ request, open }) => {
    const asked = new URL(request.url).searchParams;
    const kind = asked.get("kind");
    if (!kind) return json({ ok: false, error: "?kind= names the fault, with its &place= where it has one" }, 400);
    const s = await open();
    const was = await unmarkIntended(s, { kind, ...(asked.get("place") ? { place: asked.get("place")! } : {}) });
    return was ? json({ ok: true, rev: s.rev, was }) : json({ ok: false, error: "no fault of that kind and place is marked intended" }, 404);
  },
});

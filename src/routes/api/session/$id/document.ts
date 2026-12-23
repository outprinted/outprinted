import { onDocument } from "../../-guard";
import { z } from "zod";
import { removeDocument } from "../../-remove";
import { isDesktop } from "../../../../account/desktop";
import { afterReadAhead, prepareSoon, ready, revert, revertTurn, setTitle, settled, viewOf } from "../../../../document/session";
import { PANEL_EDITS } from "../../../../engine/params/panel";
import { claim } from "../../../../shared/limits";
import { json } from "@platform/shared/response.ts";
import { TITLE_MAX, titleOf } from "../../../../shared/types";
import { opened } from "../../../../store/opened";
import { handEdit, panelEdit } from "../../../../commands/draft";

const BODY = z.union([
  z.object({ op: z.literal("edit"), edits: PANEL_EDITS, coalesce: z.union([z.boolean(), z.string()]).optional(), sent: z.number().optional(), label: z.string().optional(), turn: z.string().optional(), keep: z.boolean().optional() }),
  z.object({ op: z.literal("revert"), index: z.number().int() }),
  z.object({ op: z.literal("revertTurn"), turn: z.string() }),
  z.object({ op: z.literal("title"), title: z.string().max(TITLE_MAX, `a name is at most ${TITLE_MAX} characters`) }),
]);

/** What a value answers that a newer one of its parameter took the place of (draft.ts supersede): nothing was changed, and nothing is to be said of it. */
const REPLACED = { ok: false, superseded: true, error: "a newer value replaced this one" };

/**
 * GET returns the document's `DocumentView`. `?have=` signals a read after a
 * change so background preparation (`prepareSoon`) starts only once the page
 * holds the document, not on initial open.
 * POST applies direct panel edits, reverts, or title renames.
 * DELETE removes the document and everything kept with it (`-remove.ts`).
 * On the desktop, a document opened or changed is the one its window opens
 * on next (src/store/opened.ts).
 */
export const HANDLERS = onDocument({
  GET: async ({ request, open }) => {
    const s = await ready(await open());
    if (new URL(request.url).searchParams.has("have")) prepareSoon(s);
    else if (isDesktop()) opened(s.id);
    afterReadAhead(s);
    return json({ view: await viewOf(s) });
  },

  POST: async ({ request, open }) => {
    // Read the body BEFORE taking the slot. A malformed one throws, and a
    // throw between the claim and the try below never reaches the release:
    // eight bad requests would retire the render ceiling for the life of the
    // process, and every edit and export after that gets a 429.
    let body: z.infer<typeof BODY>;
    try {
      const parsed = BODY.safeParse(await request.json());
      if (!parsed.success) return json({ ok: false, error: `not an edit: ${parsed.error.issues[0]?.message ?? "unknown op"}` }, 400);
      body = parsed.data;
    } catch {
      return json({ ok: false, error: "body is not JSON" }, 400);
    }

    if (body.op === "title") {
      const named = titleOf(body.title);
      if (!named) return json({ ok: false, error: "a name needs words" }, 400);
      const s = await open();
      if (isDesktop()) opened(s.id);
      await setTitle(s, named, "person");
      return json({ ok: true, rev: s.rev, title: named });
    }

    // Each of the rest renders, and a render is a program's run.
    const slot = claim("render");
    if ("response" in slot) return slot.response;

    try {
      const s = await open();
      if (isDesktop()) opened(s.id);
      const op = body;
      // A hand edit waits for no build and is not merged with unfinished
      // work: while a turn runs it is refused, and an unfinished draft is
      // dropped so this edit is what the next turn starts from (draft.ts).
      const r =
        op.op === "edit"
          ? await panelEdit(s, op.edits, op).then((made) => ("superseded" in made ? made : made.limit ? { ...made.r, limit: made.limit } : made.r))
          : await (async () => {
              await settled(s);
              return handEdit(s, () => (op.op === "revert" ? revert(s, op.index) : revertTurn(s, op.turn)));
            })();
      if ("superseded" in r) return json(REPLACED);
      if ("refused" in r) return json({ ok: false, error: "by" in r && r.by === "program" ? `${r.refused.charAt(0).toUpperCase()}${r.refused.slice(1)}.` : `The agent is working on this document: ${r.refused}.`, ...("at" in r ? { at: r.at } : {}) }, 409);
      return json({ ...r, rev: s.rev });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    } finally {
      slot.release();
    }
  },

  DELETE: async ({ params }) => {
    const r = await removeDocument(params.id);
    return r ? json({ ok: false, error: `Not deleted: ${r.refused}.` }, 409) : json({ ok: true });
  },
});

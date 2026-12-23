import { onDocument } from "../../-guard";
import { previewEdits } from "../../../../document/session";
import { PANEL_EDITS } from "../../../../engine/params/panel";
import { json } from "@platform/shared/response.ts";

/**
 * The panel as it would be with edits not built yet (session.ts
 * previewEdits): Manual's, held until Render, or a drag's on its way. The
 * program is read, not rendered, and the edits apply to it as it stands —
 * after a write from elsewhere too, so held edits are kept on top of it, not
 * dropped. It waits for no build: a render in progress has not changed the
 * program yet. An edit it cannot take is refused (409) with `at`, which of
 * them it was.
 */
export const HANDLERS = onDocument({
  POST: async ({ request, open }) => {
    const body = await request.json().catch(() => null);
    const edits = PANEL_EDITS.safeParse(body?.edits);
    if (!edits.success) return json({ ok: false, error: "edits is not what the panel sends" }, 400);
    const r = await previewEdits(await open(), edits.data);
    if ("refused" in r) return json({ ok: false, error: `${r.refused.charAt(0).toUpperCase()}${r.refused.slice(1)}.`, at: r.at }, 409);
    return json({ ok: true, ...r });
  },
});

import { onDocument } from "../../-guard";
import { requestNamed, requests } from "../../../../commands/requests";
import { documentExists, ready } from "../../../../document/session";
import { json } from "@platform/shared/response.ts";

/**
 * The words a button of the page asks with, for the page to copy where it
 * has no conversation (src/ui/workbench/copy.tsx): `?for=` a request of the
 * table (commands/requests.ts) — `fix`, Fix's, for every problem the
 * checks flag, and each a plugin words, `&text=` what the button says with
 * it — worded for the document as it stands, with `prompt`, the MCP prompt that sends the same words, which
 * the page names. Where there is nothing to ask, 409 with the
 * sentence that refuses it, as the prompt and the app's agent refuse. A GET:
 * it changes nothing of the document.
 *
 *   curl http://localhost:3010/api/session/<id>/request?for=fix
 */
export const HANDLERS = onDocument({
  GET: async ({ params, request, open }) => {
    if (!(await documentExists(params.id))) return json({ ok: false, error: "no such document" }, 404);
    const query = new URL(request.url).searchParams;
    const name = query.get("for") ?? "";
    const asking = requestNamed(name);
    if (!asking) return json({ ok: false, error: `for is one of ${requests().map((r) => r.name).join(", ")}` }, 400);
    const asked = await asking.words(await ready(await open()), query.get("text") ?? "");
    return "refused" in asked ? json({ ok: false, prompt: name, error: asked.refused }, 409) : json({ ok: true, prompt: name, text: asked.text });
  },
});

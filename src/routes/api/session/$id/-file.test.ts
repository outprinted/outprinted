import { describe, expect, it } from "vitest";
import { block, py } from "../../../../cad/build123d/programs.testing";
import { getSession, mutateCode } from "../../../../document/session";
import { installed } from "../../../../testing/restart";
import { cannotRender } from "../../../../engine/build/runner";
import { filesOf } from "../../../../store/project";
import { HANDLERS } from "./file";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * A note written through the file route as the server calls it (the
 * leading "-" keeps this file from being taken for a route).
 */
const put = (id: string, path: string, text: string, was: string | null) => HANDLERS.PUT({ params: { id }, request: new Request(`http://app.test/api/session/${id}/file?path=${path}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, was }) }) });

describe.skipIf(!!cannotRender())("a note written", () => {
  it("is refused, not written over, where another save read from the same text came first, however close together the two are", async () => {
    const id = `note-${Date.now()}`;
    const s = await getSession(id);
    await mutateCode(s, () => py(`show(${block(10)})`), "write program");
    const saves = await Promise.all(["from one tab", "from another"].map(async (text) => ({ text, status: (await put(id, "notes/fit.md", text, null)).status })));
    expect(saves.map((r) => r.status).sort()).toEqual([200, 409]);
    const kept = (await filesOf(s.filesId)).get("notes/fit.md");
    expect(new TextDecoder().decode(kept)).toBe(saves.find((r) => r.status === 200)!.text);
  });
});

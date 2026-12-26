import { describe, expect, it } from "vitest";
import { block, py } from "../../../../cad/build123d/programs.testing";
import { installed } from "../../../../testing/restart";
import { getSession, mutateCode } from "../../../../document/session";
import { cannotRender } from "../../../../engine/build/runner";
import { NOTHING_TO_FIX } from "../../../../engine/checks/checks";
import { HANDLERS } from "./request";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * The request route, as the page without a conversation reads it
 * (src/ui/workbench/copy.tsx): the words, the prompt it names, and a
 * refusal in its sentence. The words themselves are the MCP prompts', held
 * in src/mcp/server.test.ts. The leading "-" keeps this file from being
 * taken for a route.
 */
const asked = async (id: string, query: string) => {
  const r = await HANDLERS.GET({ params: { id }, request: new Request(`http://app.test/api/session/${id}/request?${query}`) });
  return [r.status, await r.json()];
};

describe.skipIf(!!cannotRender())("the request route", () => {
  it("answers Fix's words with the prompt that sends them, refuses in the prompt's sentence once there is nothing to fix, takes what was said with one, and knows only its requests", async () => {
    const s = await getSession(`request-route-${Date.now()}`);
    // Two warnings of the program's own.
    await mutateCode(s, () => py(`echo("WARNING: the lid is loose")\necho("WARNING: the hinge is weak")\nshow(${block(10)})`), "two warnings");
    expect(await asked(s.id, "for=fix")).toEqual([200, { ok: true, prompt: "fix", text: expect.stringMatching(/^Fix all 2 problems the checks flag on version #1:\n- [^\n]+\n- [^\n]+$/) }]);
    await mutateCode(s, () => py(`show(${block(10)})`), "one cube");
    expect(await asked(s.id, "for=fix")).toEqual([409, { ok: false, prompt: "fix", error: NOTHING_TO_FIX }]);
    expect(await asked(s.id, "for=adversarial-review")).toEqual([400, { ok: false, error: "for is one of fix, shop, ams, try, steps, study, safety" }]);
    // What the person said with it is in the words (the bar's dashed studies, cad/tabs/suggest.ts).
    expect(await asked(s.id, "for=study&text=how+fast+it+runs+dry")).toEqual([200, { ok: true, prompt: "study", text: expect.stringContaining("how fast it runs dry") }]);
    expect(await asked(`request-route-none-${Date.now()}`, "for=fix")).toEqual([404, { ok: false, error: "no such document" }]);
  });
});

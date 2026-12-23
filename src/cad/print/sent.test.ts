import { afterEach, describe, expect, it, vi } from "vitest";
import { getSession, listDocuments, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { HANDLERS } from "../../routes/api/session/$id/export";
import { block, py } from "../build123d/programs.testing";

await installed();

afterEach(() => vi.useRealTimers());

const exported = (id: string, format: string) => HANDLERS.GET({ params: { id }, request: new Request(`http://127.0.0.1/api/session/${id}/export?format=${format}`) });

describe.skipIf(cannotRender())("a part sent toward a printer", () => {
  it("is listed with when its Bambu project was handed over, and one exported only as an STL is not", async () => {
    const s = await getSession(`sent-${Date.now()}`);
    await mutateCode(s, () => py(`show(${block(20)})`), "write program");
    const listed = async () => (await listDocuments()).find((d) => d.id === s.id);
    expect((await exported(s.id, "stl")).status).toBe(200);
    expect((await listed())?.printed).toBeUndefined();
    // Held at a time: a computer's clock may step back as it is set.
    const at = Date.now() + 60_000;
    vi.useFakeTimers({ toFake: ["Date"], now: at });
    expect((await exported(s.id, "3mf-bambu")).status).toBe(200);
    expect((await listed())?.printed).toBe(at);
  });
});

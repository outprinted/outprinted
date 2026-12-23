import { describe, expect, it, vi } from "vitest";
import { block, py } from "../../../../cad/build123d/programs.testing";
import { getSession, mutateCode } from "../../../../document/session";
import { installed } from "../../../../testing/restart";
import * as box from "../../../../engine/build/box";
import { cannotRender } from "../../../../engine/build/runner";
import { HANDLERS } from "./params";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * The panel's Check ranges, through the route as the server calls it (the
 * leading "-" keeps this file from being taken for a route).
 */
const post = (id: string) => HANDLERS.POST({ params: { id }, request: new Request(`http://app.test/api/session/${id}/params`, { method: "POST" }) });

describe.skipIf(!!cannotRender())("Check ranges", () => {
  it("keeps the document it checks in memory until it answers, however many others are read meanwhile, so the verdict is the document's", async () => {
    const id = `check-ranges-held-${Date.now()}`;
    const s = await getSession(id);
    // A program no other run has swept, so the sweep renders.
    await mutateCode(s, () => `${py(`show(${block("size")})`, "size = 10  # [5:20]")}# ${id}\n`, "write program");
    let arrived = () => {};
    const sweeping = new Promise<void>((resolve) => (arrived = resolve));
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const real = box.run;
    const renders = vi.spyOn(box, "run").mockImplementation(async (job) => (arrived(), await held, real(job)));
    try {
      const asked = post(id);
      await sweeping;
      for (let i = 0; i < 64; i++) await getSession(`${id}-other-${i}`);
      release();
      expect((await asked).status).toBe(200);
    } finally {
      renders.mockRestore();
    }
    expect(await getSession(id)).toBe(s);
  }, 120_000);
});

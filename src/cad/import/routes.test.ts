import { describe, expect, it, vi } from "vitest";
import { changeFiles, standing } from "../../commands/draft";
import { getSession } from "../../document/session";
import { JobFailed } from "../../engine/build/jobs";
import { stlOf } from "../../engine/build/standin.testing";
import { installed } from "../../testing/restart";
import { importJobs } from "./jobs";

await installed();

/** Invoke `/api/*` router directly. */
const { handleApi } = await import("../../routes/api/router");

describe("Use in part, at its route", () => {
  it("answers a model file whose job of the box failed in the job's words, 422, and places nothing", async () => {
    const s = await getSession(`use-in-part-failed-${Date.now()}`);
    const v = [0, 1].flatMap((x) => [0, 1].flatMap((y) => [0, 1].map((z) => [x * 10, y * 10, z * 10])));
    const faces = [[0, 3, 2], [0, 1, 3], [4, 7, 5], [4, 6, 7], [0, 5, 1], [0, 4, 5], [2, 7, 6], [2, 3, 7], [0, 6, 4], [0, 2, 6], [1, 7, 3], [1, 5, 7]];
    // A header of its own, so no answer kept for the same file is read in place of asking the box.
    const cube = await stlOf({ tris: new Float32Array(faces.flatMap((f) => f.flatMap((i) => v[i]))), count: 12, colors: new Array(12).fill(null) }, s.id);
    await changeFiles(s, { add: new Map([["assets/cube.stl", cube]]) }, "add assets/cube.stl");
    const before = await standing(s);
    // Force import.model to fail as if the engine timed it out.
    const realInBox = importJobs.inBox.bind(importJobs);
    const failing = vi.spyOn(importJobs, "inBox").mockImplementation((job, ...args) => (job === "model" ? Promise.reject(new JobFailed("import.model ran past 120 s and was stopped")) : (realInBox as (...a: unknown[]) => Promise<unknown>)(job, ...args)) as never);
    try {
      const path = `session/${s.id}/files/import`;
      const used = await handleApi(new Request(`http://app.test/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "assets/cube.stl" }) }));
      expect({ status: used.status, body: await used.json() }).toEqual({ status: 422, body: { ok: false, error: "import.model ran past 120 s and was stopped" } });
    } finally {
      failing.mockRestore();
    }
    expect(await standing(s)).toEqual(before);
  });
});

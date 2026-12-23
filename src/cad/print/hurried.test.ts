import { describe, expect, it } from "vitest";
import { block, py } from "../build123d/programs.testing";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { getSession, mutateCode } from "../../document/session";
import { allCommands } from "../../commands/table";
import type { Doc } from "../../commands/commands";
import { PRINTABLE } from "./printable";
import { cannotSlice } from "./slice";

await installed();

/**
 * A part some of which goes up faster than its filament sets, as check_print
 * and the status bar warn of it. What of a plate's G-code counts as that is
 * toolpaths.test.ts's.
 */
describe.skipIf(cannotRender() || cannotSlice())("a thin pin on its own at the top of a part", () => {
  const checked = async (part: string) => {
    const s = await getSession(`check-print-hurried-${Math.random().toString(36).slice(2)}`);
    await mutateCode(s, () => py(part), "write program");
    const doc: Doc = { id: () => s.id, current: async () => s, link: (path) => `http://app.test${path}`, bring: async () => ({ error: "nothing is fetched here" }), asked: new Set() };
    const { lines, next } = await allCommands().check_print.run(doc, {});
    const items = (await PRINTABLE.items!(s)).filter((i) => i.id.startsWith("print-hurried"));
    return { lines, next, items };
  };
  const stand = `stand = ${block(20, 20, 3)} + Pos(0, 0, 3) * ${block(2, 2, 8)}`;

  it("is warned of, with what mends it, and passes the check; beside something as tall it prints as it should", async () => {
    const alone = await checked(`${stand}\nshow(stand)`);
    expect(alone.lines[0]).toMatch(/^printable: watertight/);
    expect(alone.lines).toContainEqual(expect.stringMatching(/^warning: the top [78](\.\d)? mm of part may come out soft and misshapen: a layer there prints in 0\.\d s, and Bambu PLA Basic wants \d+ s to set — make it thicker there, or print something as tall beside it: /));
    expect(alone.next).toBe("it prints, but what is warned of may spoil it: repair that, or tell the person, first; export_model (3mf-bambu)");
    expect(alone.items).toEqual([
      {
        id: "print-hurried:0",
        level: "warn",
        title: expect.stringMatching(/^The top [78](\.\d)? mm of part may come out soft and misshapen$/),
        detail: expect.stringMatching(/^A layer there prints in .* — make it thicker there, or print something as tall beside it\.$/),
        fault: { kind: "prints-hurried", place: expect.stringMatching(/^The top/) },
      },
    ]);

    const beside = await checked(`${stand}\nstand.label = "stand"\nring = Pos(30, 0, 0) * (Cylinder(10, 11, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(8, 11, align=(Align.CENTER, Align.CENTER, Align.MIN)))\nring.label = "cooling ring"\nring.support = True\nshow(stand, ring)`);
    expect(beside.lines[0]).toMatch(/^printable: watertight/);
    expect(beside.lines.filter((l) => l.startsWith("warning:"))).toEqual([]);
    expect([beside.next, beside.items]).toEqual(["it prints; export_model (3mf-bambu)", []]);
  }, 240_000);
});

import { describe, expect, it } from "vitest";
import { numberAt, placeOf } from "./numberAt";

const CODE = `width = 60  # [40:1:120]
body = fillet(body.edges(), 3)
M3 = Pos(-21.0, x1 - 5, 2 * -4.5) * Cylinder(1e-1, .5)
`;
const place = (text: string, from = 0, code = CODE) => {
  const start = code.indexOf(text, from);
  return placeOf(code, start, start + text.length);
};

describe("a number in the program's text", () => {
  it("is found by its line, and read back as it is turned", () => {
    const at = place("3", CODE.indexOf("fillet"))!;
    expect(at).toEqual({ line: 2, shape: "body = fillet(body.edges(), #)", index: 0 });
    const turned = CODE.replace("edges(), 3)", "edges(), 12.5)");
    expect(numberAt(turned, at)).toMatchObject({ value: 12.5, line: 2 });
  });

  it("holds its own sign and no other's, and no digit of a name", () => {
    const after = { "Pos(": "-21.0", "x1 - ": "5", "5, ": "2", "2 * ": "-4.5", "Cylinder(": "1e-1", "1e-1, ": ".5" };
    const line = CODE.indexOf("M3");
    const values = Object.entries(after).map(([before, number]) => {
      const at = place(number, CODE.indexOf(before, line) + before.length)!;
      return [at.index, numberAt(CODE, at)!.value];
    });
    expect(values).toEqual([[0, -21], [1, 5], [2, 2], [3, -4.5], [4, 0.1], [5, 0.5]]);
    expect(place("3", CODE.indexOf("M3"))).toBeNull();
  });

  it("follows its line where an edit above moved it, to the nearest that reads the same", () => {
    const at = place("3", CODE.indexOf("fillet"))!;
    expect(numberAt(`# a note\n\n${CODE}`, at)).toMatchObject({ value: 3, line: 4 });
    const twice = `${CODE}\n\n\nbody = fillet(body.edges(), 9)\n`;
    expect(numberAt(twice, at)).toMatchObject({ value: 3, line: 2 });
    expect(numberAt(CODE.replace("fillet", "chamfer"), at)).toBeNull();
  });

  it("keeps its place on lines that end as Windows writes them", () => {
    const code = CODE.replaceAll("\n", "\r\n");
    const start = code.indexOf("edges(), 3)") + 9;
    const at = placeOf(code, start, start + 1)!;
    expect(at.shape).toBe("body = fillet(body.edges(), #)");
    expect(numberAt(code, at)).toMatchObject({ start, value: 3 });
  });
});

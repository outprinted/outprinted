import { describe, expect, it } from "vitest";
import { carried, type FaceGroup } from "./mesh";
import { draggedTo, labelAt } from "./picked";

const handle = (rate: number) => ({ turns: { name: "width" }, value: 60, at: [0, 0, 0] as [number, number, number], dir: [1, 0, 0] as [number, number, number], rate });

describe("a face dragged by its handle", () => {
  it("gives the number what takes the face that far, on its step and inside its range", () => {
    // Grown from its middle, the end goes half as far as the width.
    expect(draggedTo({ handle: handle(0.5), step: 1 }, 60, 5.2)).toBe(70);
    expect(draggedTo({ handle: handle(0.5), step: 1, min: 40, max: 65 }, 60, 5.2)).toBe(65);
    // In from an edge: out along its way makes it less.
    expect(draggedTo({ handle: handle(-1), step: 0.5 }, 9, 2)).toBe(7);
    // Steps are counted from the range's start, with no float noise left on the number.
    expect(draggedTo({ handle: handle(1), step: 0.1, min: 0.25 }, 0.25, 0.21)).toBe(0.45);
  });
});

describe("a face picked, as the next build has it", () => {
  const face = (i: number, x: number, over: Partial<FaceGroup> = {}) => ({ faceId: `m${i}@${x}`, kind: "planar", body: 0, start: 0, count: 3, area: 1, center: [x, 0, 0], surface: { kind: "plane", normal: [1, 0, 0] }, ...over }) as FaceGroup;
  const was = [face(0, 0), face(1, 10)];

  it("is the same face, moved by the size turned", () => {
    expect(carried(was[1]!, was, [face(0, 0), face(1, 12)]).center).toEqual([12, 0, 0]);
  });

  it("stays as it was picked where the part is another", () => {
    expect(carried(was[1]!, was, [face(0, 0), face(1, 12), face(2, 14)])).toBe(was[1]);
    expect(carried(was[1]!, was, [face(0, 0), face(1, 12, { surface: { kind: "sphere", radius: 1, center: [0, 0, 0] } })])).toBe(was[1]);
    const posed = { ...was[1]!, motions: { lid: 30 } };
    expect(carried(posed, was, [face(0, 0), face(1, 12)])).toBe(posed);
  });
});

describe("a handle's label", () => {
  const label = { w: 240, h: 22 };
  const stage = { w: 700, h: 800 };
  const ways = Array.from({ length: 24 }, (_, i) => ({ x: Math.cos((i * Math.PI) / 12), y: Math.sin((i * Math.PI) / 12) }));

  it("is off its grip and whole on the stage, whichever way it is dragged and however near an edge", () => {
    for (const x of [20, 350, 680]) {
      for (const y of [20, 400, 780]) {
        for (const way of ways) {
          const at = labelAt({ x, y }, way, label, stage);
          const off = Math.abs(at.x - x) - label.w / 2 >= 14 || Math.abs(at.y - y) - label.h / 2 >= 14;
          const whole = at.x >= label.w / 2 && at.x <= stage.w - label.w / 2 && at.y >= label.h / 2 && at.y <= stage.h - label.h / 2;
          expect({ x, y, way, off, whole }).toEqual({ x, y, way, off: true, whole: true });
        }
      }
    }
  });

  it("is past the grip where there is room", () => {
    expect(labelAt({ x: 350, y: 400 }, { x: 1, y: 0 }, label, stage)).toEqual({ x: 488, y: 400 });
    expect(labelAt({ x: 350, y: 400 }, { x: 0, y: -1 }, label, stage)).toEqual({ x: 350, y: 371 });
  });
});

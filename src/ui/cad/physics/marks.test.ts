import { describe, expect, it } from "vitest";
import { type Mark, placeMarks, type Rect } from "./marks";

const area = { w: 800, h: 600 };
const dock: Rect = { x: 200, y: 540, w: 400, h: 50 };
const mark = (id: string, x: number, y: number, over: Partial<Mark> = {}): Mark => ({ id, at: { x, y }, label: { w: 120, h: 34 }, ...over });
const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("the marks over the stage", () => {
  it("stands a label over its point", () => {
    const { label, side } = placeMarks([mark("tilt", 400, 300)], area, [dock]).get("tilt")!;
    expect(side).toBe("up");
    expect(label.y + label.h).toBeLessThan(300);
    expect(label.x + label.w / 2).toBe(400);
  });

  it("lays marks whose points are close together clear of each other and of the dock", () => {
    const placed = placeMarks([mark("a", 400, 480), mark("b", 420, 470), mark("c", 390, 500), mark("drag", 405, 460)], area, [dock]);
    expect([...placed.keys()]).toContain("a");
    expect(placed.size).toBeGreaterThanOrEqual(2);
    const rects = [...placed.values()].map((p) => p.label);
    rects.forEach((a, i) => {
      expect(meet(a, dock)).toBe(false);
      for (const b of rects.slice(i + 1)) expect(meet(a, b)).toBe(false);
    });
  });

  it("never runs a stem over the words of another mark", () => {
    const placed = placeMarks([mark("a", 400, 300), mark("b", 408, 312)], area, [dock]);
    const [a, b] = [placed.get("a")!, placed.get("b")!];
    // Its point is all but the same, so it goes the other way.
    expect([a.side, b.side]).toEqual(["up", "down"]);
    expect(b.label.y).toBeGreaterThan(312);
  });

  it("goes under its point at the top of the stage, and is not shown where its point is off it or behind the dock", () => {
    const placed = placeMarks([mark("top", 400, 40), mark("off", 900, 300), mark("behind", 400, 560)], area, [dock]);
    expect(placed.get("top")!.side).toBe("down");
    expect([...placed.keys()]).toEqual(["top"]);
  });

  it("keeps a mark on the side it was on while it fits there", () => {
    const under = placeMarks([mark("a", 400, 60)], area, []);
    expect(under.get("a")!.side).toBe("down");
    expect(placeMarks([mark("a", 400, 200)], area, [], under).get("a")!.side).toBe("down");
    expect(placeMarks([mark("a", 400, 200)], area, []).get("a")!.side).toBe("up");
  });

  describe("about a part", () => {
    // A mug tree seen across a kitchen: narrower than the words on it.
    const tree: Rect = { x: 380, y: 230, w: 90, h: 150 };
    const drag = mark("drag", 425, 250, { label: { w: 82, h: 36 } });

    it("stand clear of it, each with a line that reaches its point", () => {
      const placed = placeMarks([mark("nudge", 425, 330), mark("tilt", 425, 240), drag], area, [dock], new Map(), tree);
      expect([...placed.keys()]).toEqual(["nudge", "tilt", "drag"]);
      const ends: Record<string, [number, number]> = { nudge: [425, 330], tilt: [425, 240], drag: [425, 250] };
      const labels = [...placed.values()].map((p) => p.label);
      for (const [id, { label, line }] of placed) {
        expect(meet(label, tree), id).toBe(false);
        const [x, y] = ends[id]!;
        // One end at the point, and the other at the label.
        expect(meet({ x: x - 2, y: y - 2, w: 4, h: 4 }, line), id).toBe(true);
        expect(meet({ x: label.x - 1, y: label.y - 1, w: label.w + 2, h: label.h + 2 }, line), id).toBe(true);
        for (const other of labels) if (other !== label) expect([meet(label, other), meet(line, other)], id).toEqual([false, false]);
      }
    });

    it("go to the side where that is much nearer than over it", () => {
      expect(placeMarks([mark("a", 460, 340)], area, [dock], new Map(), tree).get("a")!.side).toBe("right");
      expect(placeMarks([mark("a", 425, 235)], area, [dock], new Map(), tree).get("a")!.side).toBe("up");
    });

    it("keep off what stands by it where there is another way", () => {
      const mugs: Rect[] = [{ x: 300, y: 310, w: 70, h: 90 }, { x: 480, y: 310, w: 70, h: 90 }];
      const by = (things: Rect[]) => placeMarks([mark("a", 460, 340)], area, [dock], new Map(), tree, things).get("a")!;
      expect(by(mugs).side).not.toBe("right");
      for (const mug of mugs) expect(meet(by(mugs).label, mug)).toBe(false);
      // Hemmed in, it is laid over one of them and not over the part.
      const hemmed = by([{ x: 0, y: 0, w: 800, h: 600 }]);
      expect([hemmed.side, meet(hemmed.label, tree)]).toEqual(["right", false]);
    });

    it("stand clear of a large one as well, while there is room beside it", () => {
      const large: Rect = { x: 160, y: 90, w: 480, h: 380 };
      const placed = placeMarks([mark("a", 400, 300), { ...drag, at: { x: 300, y: 200 } }], area, [dock], new Map(), large);
      expect(placed.size).toBe(2);
      for (const [id, { label }] of placed) expect(meet(label, large), id).toBe(false);
    });

    it("lie on it where there is none, with a line to their point all the same", () => {
      const filled: Rect = { x: 4, y: 20, w: 790, h: 500 };
      const { label, line } = placeMarks([mark("a", 400, 300)], area, [dock], new Map(), filled).get("a")!;
      expect(meet(label, filled)).toBe(true);
      expect(line.h).toBeGreaterThan(0);
    });

    it("have a line to a point that is off the part, and keep off that", () => {
      for (const at of [{ x: 425, y: 170 }, { x: 560, y: 300 }, { x: 425, y: 440 }]) {
        const { label, line } = placeMarks([mark("a", at.x, at.y)], area, [dock], new Map(), tree).get("a")!;
        expect(meet(label, { x: at.x - 5, y: at.y - 5, w: 10, h: 10 })).toBe(false);
        expect(Math.max(line.w, line.h)).toBeGreaterThan(8);
        expect(meet(label, tree)).toBe(false);
      }
    });
  });
});

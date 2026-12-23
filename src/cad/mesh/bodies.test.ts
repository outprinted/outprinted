import { type ParsedMesh } from "./triangles";
import { concatMeshes } from "./triangles.testing";
import { describe, expect, it } from "vitest";
import { cadJob } from "../jobs.testing";
import type { Vec3 } from "../shapes";
import { box, boxFaces, mesh } from "./mesh.testing";

/** Separate cubes of these volumes, in a row, apart, as one render: the bodies a build's report counts. */
const cubes = (...volumes: number[]): ParsedMesh => {
  let x = 0;
  return concatMeshes(
    volumes.map((v) => {
      const s = Math.cbrt(v);
      const b = box([x, 0, 0], [x + s, s, s]);
      x += s + 5;
      return b;
    }),
  );
};

/** What a build's report says of its bodies. */
const said = async (...objects: ParsedMesh[]) => (await cadJob("measureBuild", objects, "k")).diagnostics.filter((d) => d.code === "separate-bodies" || d.code === "fragment-candidate");

/** Which of a render's bodies are inserts, largest first. */
const inserts = async (m: ParsedMesh) => (await cadJob("measureSetting", [m], "x")).bodyDetail!.map((b) => b.insert);

describe("bodies", () => {
  it("reports each body's volume, largest first", async () => {
    const m = await cadJob("measureBuild", [concatMeshes([box([0, 0, 0], [10, 10, 10]), box([20, 0, 0], [22, 2, 2])])], "k");
    expect(m.solidCount).toBe(2);
    expect(m.bodyVolumes!.map(Math.round)).toEqual([1000, 8]);
  });

  it("reports separate bodies as a fact and tiny ones as candidate fragments", async () => {
    expect(await said(cubes(1000))).toEqual([]);
    const three = await said(cubes(1000, 400, 120));
    expect(three).toEqual([expect.objectContaining({ code: "separate-bodies", category: "geometry", severity: "info", measurements: { bodies: 3, inserts: 0 } })]);
    // Bodies that share space are separate too, so not that they do not touch.
    expect(three[0].message).toMatch(/3 separate bodies .*if these should be one piece, nothing joins them/);
    const sliver = await said(cubes(1000, 400, 0.5));
    expect(sliver.map((d) => d.code)).toEqual(["separate-bodies", "fragment-candidate"]);
    expect(sliver[1]).toMatchObject({ severity: "warning", measurements: { volume: 0.5 } });
    // A candidate, not a verdict: the request may want a small piece.
    expect(sliver[1].message).toMatch(/0\.50 mm³ .*unless it is meant to be a small piece/);
    expect((await said(cubes(1000, 0.5))).map((d) => d.code)).toEqual(["fragment-candidate"]);
    const volumes = [1000, ...Array.from({ length: 78 }, (_, i) => 500 - i)];
    const many = await said(cubes(...volumes));
    expect(many[0].message).toMatch(/79 separate bodies .*… 71 more.*may not be touching/);
    // Eight listed, with where each is, and the rest counted: not all 79.
    expect(many[0].message.length).toBeLessThan(700);
    // As many as an assembly has pieces are its pieces, however many.
    const car = (await said(...volumes.map((v, i) => ({ ...cubes(v), name: `piece ${i}` }))))[0].message;
    expect(car).toMatch(/79 separate bodies .*… 71 more.*, in an assembly of 79 pieces — separate pieces if the request is for pieces/);
    expect(car).not.toMatch(/may not be touching/);
  });

  it("calls a small solid piece a piece, and only a thin or tiny body a fragment", async () => {
    const main = box([0, 0, 0], [36, 36, 120]);
    // Both under the ratio of the main body: a 14.6 mm square ring 0.73 mm thick is a piece, a 0.0075 mm skin a cut's leftover.
    const ring = box([50, 0, 0], [64.6, 14.6, 0.73]);
    const skin = box([80, 0, 0], [100, 20, 0.0075]);
    expect((await said(concatMeshes([main, ring]))).map((d) => d.code)).toEqual(["separate-bodies"]);
    // One body and a sliver is one piece, so only the sliver is reported.
    expect((await said(concatMeshes([main, skin]))).map((d) => d.code)).toEqual(["fragment-candidate"]);
  });

  it("counts colored inserts apart from pieces", async () => {
    // A plate and two pads in pockets of its top: one piece, no separate-bodies fact.
    const plate = box([0, 0, 0], [40, 40, 4], "#1a1a1a");
    const pads = [box([5, 5, 3], [10, 10, 4], "#00965e"), box([25, 25, 3], [30, 30, 4], "#00965e")];
    expect(await said(concatMeshes([plate, ...pads]))).toEqual([]);
  });
});

describe("a render's bodies", () => {
  it("judges an inlay by the main body's own color, so a second inlay is not a fragment once the first is welded on", async () => {
    const handle = box([0, 0, 0], [40, 40, 4], "#1a1a1a");
    const welded = box([0, 0, 4], [5, 5, 6], "#00965e");
    // In a pocket of the handle, a hair clear of it: inside the handle's box.
    const loose = box([30, 30, 2.5], [34, 34, 4], "#00965e");
    expect(await inserts(concatMeshes([handle, welded, loose]))).toEqual([false, true]);
  });

  it("calls a body of another color beside the main one a piece, not an insert", async () => {
    // A steel ring a millimeter past the end of a black handle: the ring is a piece.
    const handle = box([0, 0, 0], [40, 40, 100], "#1a1a1a");
    const ring = box([4, 4, 101], [36, 36, 115], "#b7b8ba");
    // A pad set into the handle's side is an insert.
    const pad = box([-0.5, 10, 20], [1.5, 30, 40], "#16a079");
    expect(await inserts(concatMeshes([handle, ring, pad]))).toEqual([false, false, true]);
  });

  it("calls a body standing clear inside another's box a piece, in a render and among an exact build's solids", async () => {
    // A gear over a plate whose wall rises past it: inside their box, touching neither.
    const plate = box([0, 0, 0], [60, 60, 4], "#4a5560");
    // Its bottom corners are the plate's top ones at y = 0, so the two are one body.
    const wall = box([0, 0, 4], [60, 4, 20], "#4a5560");
    const gear = box([20, 20, 5], [40, 40, 10], "#e0a030");
    expect(await inserts(concatMeshes([plate, wall, gear]))).toEqual([false, false]);
    const built = await cadJob("measureBuild", [{ ...concatMeshes([plate, wall]), name: "plate" }, { ...gear, name: "gear" }], "k");
    expect([built.bodyVolumes?.length, built.insertVolumes]).toEqual([2, undefined]);
  });

  it("keeps a solid standing on a larger one a piece, where its language says no pieces: only a solid set in another is its insert", async () => {
    // A letter standing proud on a plate, and a lid set beside them: a letter on its plate is a lid resting on its box.
    const plate = { ...box([0, 0, 0], [100, 50, 4], "#d6d7d9"), name: "plate" };
    const letter = { ...box([10, 10, 4], [20, 20, 6], "#3a3c40"), name: "letter" };
    const lid = { ...box([120, 0, 0], [160, 50, 2], "#2b2d42"), name: "lid" };
    expect((await cadJob("measureBuild", [plate, letter, lid], "k")).insertVolumes).toBeUndefined();
  });

  it("counts an inlay as an insert of the solid it is set in, and a solid its program says is a piece of its own as one", async () => {
    // A two-color coaster built as two labelled solids, the star set into the coaster's top.
    const coaster = { ...box([0, 0, 0], [100, 100, 5], "#2b2d42"), name: "coaster" };
    const star = { ...box([20, 20, 3.8], [40, 40, 5], "#edc531"), name: "star" };
    const set = await cadJob("measureBuild", [coaster, star], "k");
    expect([set.solidCount, set.bodyVolumes?.length, set.insertVolumes?.length, set.diagnostics.some((d) => d.code === "separate-bodies")]).toEqual([2, 1, 1, false]);
    // The star a piece of its own, as an exact build's program says its pieces.
    const apart = await cadJob("measureBuild", [coaster, star], "k", { hosts: [-1, -1] });
    expect([apart.solidCount, apart.bodyVolumes?.length, apart.insertVolumes]).toEqual([2, 2, undefined]);
  });

  it("calls no piece of an exact build a fragment of another, however small, as it does a body of one render", async () => {
    // A letter 0.3 mm deep in a tag, a piece of its own as its program says: under the share of the tag, and thin.
    const tag = { ...box([0, 0, 0], [100, 100, 5], "#ffffff"), name: "tag" };
    const letter = { ...box([20, 20, 4.7], [22, 22, 5], "#ff0000"), name: "letter 1" };
    const codes = async (...args: Parameters<typeof cadJob<"measureBuild">>) => (await cadJob(...args)).diagnostics.map((d) => d.code);
    expect(await codes("measureBuild", [tag, letter], "k", { hosts: [-1, -1] })).not.toContain("fragment-candidate");
    const loose = box([120, 0, 0], [122, 2, 0.3], "#ffffff");
    expect(await codes("measureBuild", [concatMeshes([tag, loose])], "k")).toContain("fragment-candidate");
  });
});

describe("the status line's bodies", () => {
  it("names one body, pieces, inserts and the fragments the report warns of, and no other", async () => {
    const { buildLine } = await import("../checks");
    const line = async (m: ParsedMesh) => buildLine(await cadJob("measureBuild", [m], "k"))?.split(" · ")[2];
    expect(await line(cubes(1000))).toBe("1 body");
    expect(await line(cubes(1000, 400, 300, 200))).toBe("4 pieces");
    expect(await line(cubes(1000, 400, 300, 0.5, 0.2))).toBe("3 pieces + 2 fragments");
    const plate = box([0, 0, 0], [40, 40, 4], "#1a1a1a");
    const pads = [box([5, 5, 3], [10, 10, 4], "#00965e"), box([25, 25, 3], [30, 30, 4], "#00965e")];
    expect(await line(concatMeshes([plate, ...pads, box([60, 0, 0], [60.8, 0.8, 0.8], "#1a1a1a")]))).toBe("1 body + 2 inserts + 1 fragment");
    // Under 0.2% of the part, but neither tiny nor thin: a piece, as the report warns of no fragment, where the line once counted one.
    expect(await line(cubes(10000, 8))).toBe("2 pieces");
    expect(await line(cubes(1000, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5))).toBe("1 body + 6 fragments");
  });
});

/** A box 10 mm high whose top is a grid of `cells` by `cells` squares: a part of as many triangles as a test asks for. */
function fine(name: string, x: number, cells: number): ParsedMesh {
  const faces: Vec3[][] = boxFaces([x, 0, 0], [x + 10, 10, 10]).filter((f) => !f.every((p) => p[2] === 10));
  const at = (i: number, j: number): Vec3 => [x + (10 * i) / cells, (10 * j) / cells, 10];
  for (let i = 0; i < cells; i++) for (let j = 0; j < cells; j++) faces.push([at(i, j), at(i + 1, j), at(i + 1, j + 1)], [at(i, j), at(i + 1, j + 1), at(i, j + 1)]);
  return { ...mesh(faces, "#4a5560"), name };
}

describe("a heavy part", () => {
  const heavy = async (...objects: ParsedMesh[]) => (await cadJob("measureBuild", objects, "k")).diagnostics.filter((d) => d.code === "heavy-part");

  it("is said with the pieces most of its triangles are in, as information", async () => {
    const [said, ...more] = await heavy(fine("tread", 0, 400), fine("grip", 20, 500), fine("tread", 40, 400), { ...box([60, 0, 0], [70, 10, 10]), name: "base" });
    expect(more).toEqual([]);
    expect(said).toMatchObject({ category: "geometry", severity: "info" });
    expect(said.message).toMatch(/^a heavy part of 1\.1 million triangles \(tread 0\.6 million, grip 0\.5 million\), so every build and look of it takes longer\./);
  });

  it("is none of a million triangles or fewer", async () => {
    expect(await heavy(fine("tread", 0, 500), fine("grip", 20, 400))).toEqual([]);
  });
});

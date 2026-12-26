import { describe, expect, it } from "vitest";
import type { CadView, PartEntry } from "../../../cad/shared";
import { studyIdeas } from "./suggest";

const piece = (name: string, kind: PartEntry["kind"] = "printed"): PartEntry => ({ id: `${kind}:${name}`, name, kind, count: 1, bodies: [0], solidNames: [name] });
const of = (title: string, pieces: PartEntry[] = [], studies: string[] = []) =>
  studyIdeas({ title, parts: pieces, studies: studies.map((name, i) => ({ id: `study_${i + 1}`, name })) } as unknown as CadView).map((i) => i.id);

describe("studyIdeas", () => {
  it("offers what the part's name says it deals in, the most telling first", () => {
    expect(of("Rain water tank")).toEqual(["water"]);
    expect(of("Tea light lantern stand")).toEqual(["heat", "weight"]);
    expect(of("Card box")).toEqual([]);
  });

  it("reads the printed pieces' names after the title, and not the bought ones'", () => {
    expect(of("Desk set", [piece("wall_bracket"), piece("Kettle", "bought")])).toEqual(["weight"]);
  });

  it("is not taken in by a word that means something else", () => {
    expect(of("Tank with working tracks")).toEqual([]);
    expect(of("Raspberry Pi case", [piece("tray"), piece("lid")])).toEqual(["heat"]);
    expect(of("Bottle opener")).toEqual([]);
  });

  it("offers nothing the part has a study of, and two of them at most with the ones it has", () => {
    expect(of("Rain water tank", [], ["How fast it empties"])).toEqual([]);
    expect(of("Kettle stand", [], ["Its color"])).toEqual(["heat"]);
    expect(of("Kettle stand", [], ["Its color", "Its cost"])).toEqual([]);
  });
});

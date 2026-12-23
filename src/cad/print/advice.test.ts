import { describe, expect, it } from "vitest";
import { adviceAsked } from "../../engine/output/advice";
import { storeFiles } from "../../store/project";
import { cube, py } from "../build123d/programs.testing";
import { PRINTING } from "./advice";

describe("print's printing advice", () => {
  it("is asked by a request to print, and not by what a drawing has printed on it", () => {
    const asked = [
      "a phone case to 3D print",
      "print it in PLA",
      "a printed case for my phone",
      "printed on the bed face down",
      "make it printable on my Bambu A1",
      "in two filaments",
      "a bracket for FDM, 0.4 nozzle",
      "a hook in PETG",
      "a gear in ABS",
      "קופסה להדפסה בתלת ממד",
      "תדפיס לי מתלה",
      "eine Halterung für den 3D-Druck",
      "una caja para imprimir",
      "打印一个手机支架",
    ];
    const not = [
      "All dimensions are millimeters. Read the printed dimensions; do not scale off the image.",
      "match the values printed on the drawing",
      "a blueprint holder",
      "a steel bracket with three 5 mm holes",
      "a 3D model of a chair",
    ];
    expect([...asked, ...not].filter((r) => PRINTING.asked(r))).toEqual(asked);
  });

  it("is asked of a project made to print where the request does not say, and of none where the request rules it out", async () => {
    const asks = (request: string, code: string, filesId?: string) => adviceAsked(request, { code, filesId });
    const set = py("show(Box(1, 1, 1))", '# [Print]\nmaterial = "PETG"');
    const steps = await storeFiles("advice-steps", new Map([["how-to-print.md", new TextEncoder().encode("# How to print\n")]]));
    const laid = py("def printed(part):\n    return part\n\nshow(Box(1, 1, 1))");
    expect(await asks("make it taller", cube(10))).toEqual([]);
    expect(await asks("make it taller", set)).toEqual(["printing"]);
    expect(await asks("make it taller", laid)).toEqual(["printing"]);
    expect(await asks("make it taller", cube(10), steps)).toEqual(["printing"]);
    expect(await asks("it is machined now, not for 3D printing", set)).toEqual(["!printing"]);
    expect(await asks("won't be printed, just for rendering", set)).toEqual(["!printing"]);
  });
});

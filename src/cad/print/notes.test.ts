import { describe, expect, it } from "vitest";
import { buildPart } from "../kind.testing";
import { cannotRender } from "../../engine/build/runner";
import type { BuildState } from "../../engine/build/state";
import { storeFiles } from "../../store/project";
import { installed } from "../../testing/restart";
import { STEPS_NOTE } from "./notes";
import { block, py } from "../build123d/programs.testing";

await installed();

describe.skipIf(cannotRender())("what the steps read that the part does not give them", () => {
  const note = `Pull {pull}, sizes {sizes}, weight {weight}.
<!-- if pull_at_tab > 5 -->
Use two magnets.
<!-- end -->
`;
  const said = async (code: string) => {
    const filesId = await storeFiles("report-steps", new Map([["how-to-print.md", new TextEncoder().encode(note)]]));
    const { report, build } = await buildPart({ code, filesId });
    const s: BuildState = { id: "report-steps", code, filesId, history: [], report, shown: build };
    return (await STEPS_NOTE.of(s))?.split("\n") ?? [];
  };

  it("tells apart a name not echoed, one echoed in a form the steps cannot read, one a parameter too, and a condition that compares a string with a number", async () => {
    const lines = await said(
      py(`echo(pull=pull * 2)\necho(pull_at_tab="4.2 N")\necho(sizes=[1, 2])\nshow(${block(1)})`, "pull = 4  # [1:10]"),
    );
    expect(lines).toEqual([
      expect.stringMatching(/^how-to-print\.md reads \{weight\}, which is no parameter of the panel and nothing the program echoes/),
      expect.stringMatching(/^how-to-print\.md reads \{sizes\}, which the program echoes but the steps cannot read \(a list\)/),
      expect.stringMatching(/^how-to-print\.md reads \{pull\}, which is a parameter and echoed by the program too, so the steps show the parameter's value/),
      expect.stringMatching(/^how-to-print\.md's condition `pull_at_tab > 5` holds neither way with pull_at_tab = "4\.2 N"/),
    ]);
  });

  it("says nothing of a number echoed alone by its name", async () => {
    expect(await said(py(`echo(pull_at_tab=4.2, sizes="2 × 3", weight=12)\nshow(${block(1)})`, "pull = 4  # [1:10]"))).toEqual([]);
  });

  it("says nothing of what a passage switched off reads where the program gives it at the setting the passage shows at, and names what it gives at none", async () => {
    const note = `<!-- if screw_hole -->
Use one {screw} screw, {screww} deep.
<!-- picture screw_head -->
<!-- end -->
`;
    const filesId = await storeFiles("report-steps-off", new Map([["how-to-print.md", new TextEncoder().encode(note)]]));
    const code = py(`if screw_hole:\n    echo(screw="M4 × 20")\n    echo(screw_head=Vector(0, 0, 10))\nshow(${block(1)})`, "screw_hole = False");
    const { report, build } = await buildPart({ code, filesId });
    const s: BuildState = { id: "report-steps-off", code, filesId, history: [], report, shown: build };
    expect((await STEPS_NOTE.of(s))?.split("\n")).toEqual([expect.stringMatching(/^how-to-print\.md reads \{screww\}, which is no parameter of the panel and nothing the program echoes/)]);
  });

  it("reads single-token backticked {param} names while ignoring multi-token code spans", async () => {
    const filesId = await storeFiles(
      "report-steps-backtick",
      new Map([["how-to-print.md", new TextEncoder().encode("Clearance is `{slip_fit}` (`echo(x={ignored})` stays literal); `{missing_val}` is missing.\n")]]),
    );
    const code = py(`echo(slip_fit="0.2 mm")\nshow(${block(1)})`);
    const { report, build } = await buildPart({ code, filesId });
    const s: BuildState = { id: "report-steps-backtick", code, filesId, history: [], report, shown: build };
    const lines = (await STEPS_NOTE.of(s))?.split("\n") ?? [];
    expect(lines).toEqual([expect.stringMatching(/^how-to-print\.md reads \{missing_val\}, which is no parameter of the panel and nothing the program echoes/)]);
  });
});

describe.skipIf(cannotRender())("what keeps the steps' cards from showing", () => {
  const said = async (code: string, note: string) => {
    const filesId = await storeFiles("report-cards", new Map([["how-to-print.md", new TextEncoder().encode(note)]]));
    const { report, build } = await buildPart({ code, filesId });
    const s: BuildState = { id: "report-cards", code, filesId, title: "Key box", history: [], report, shown: build };
    return (await STEPS_NOTE.of(s))?.split("\n") ?? [];
  };
  // A box and its lid as one part: nothing to pull apart.
  const code = py(`echo(hinge=Vector(0, 10, 10))\necho(tab=4)\nshow(${block(20, 20, 10)} + Pos(0, 0, 10) * ${block(20, 20, 2)})`);

  it("names a picture line that does not read, a point the program does not echo as one, a pause in no piece, a step with no picture and one too long for its card", async () => {
    const lines = await said(code, `## Magnets
Dot down.
<!-- picture pause lid_magnets -->

## Tab
<!-- picture tab from inside -->

## Pin
<!-- picture tab -->

## Free
<!-- picture pin_entry -->

## Test it
Close the lid, then open it again and close it again, and look all round the rim where the lid meets the box: there should be a hairline gap everywhere, the same all the way round the box, and nowhere should the lid touch the rim.
`);
    expect(lines).toEqual([
      expect.stringMatching(/^how-to-print\.md's step "Magnets" pictures a pause in "lid_magnets", which is no piece of the part.*\(Key box\)$/),
      expect.stringMatching(/^how-to-print\.md's picture line `<!-- picture tab from inside -->` in step "Tab" does not read: from takes one of/),
      expect.stringMatching(/^how-to-print\.md's step "Pin" puts its picture's mark at tab, which the program echoes as a value, not a point/),
      expect.stringMatching(/^how-to-print\.md's step "Free" puts its picture's mark at pin_entry, which the program echoes nowhere, so its card has no picture/),
      expect.stringMatching(/^how-to-print\.md's step "Test it" names no picture/),
      expect.stringMatching(/^how-to-print\.md's step "Test it" is 4\d words under its heading; a card holds two short lines/),
    ]);
  });

  it("names a pause's piece as the export does, which a pause's card is matched by: a part of one piece is named by its title", async () => {
    expect(await said(code, `## Lid in\nDot down.\n<!-- picture pause lid -->\n`)).toEqual([expect.stringMatching(/^how-to-print\.md's step "Lid in" pictures a pause in "lid", which is no piece of the part.*\(Key box\)$/)]);
  });

  it("says nothing of steps whose pictures it can draw", async () => {
    expect(await said(code, `## Lid in\nDot down.\n<!-- picture pause key box -->\n\n## Close it\nShut the lid.\n<!-- picture hinge from left -->\n\n## Look\n<!-- picture -->\n`)).toEqual([]);
  });

  it("says a step pictures the part apart where nothing comes apart, and not where one piece comes off the bought part it goes on", async () => {
    const note = "## Mount it\nPush it on the motor.\n<!-- picture hinge apart -->\n";
    expect(await said(code, note)).toEqual([expect.stringMatching(/^how-to-print\.md's step "Mount it" pictures the part apart, but it is one piece with no bought part, nothing to pull apart, so its card has no picture: leave out apart$/)]);
    const mounted = py(`mount = ${block(20, 20, 4)}\nmotor = Pos(10, 10, 4) * Cylinder(6, 20, align=(Align.CENTER, Align.CENTER, Align.MIN))\nmotor.label = "motor"\nmotor.bought = True\necho(hinge=Vector(0, 10, 2))\nshow(mount, motor)`);
    expect(await said(mounted, note)).toEqual([]);
  });

  it("measures conditional step cards by their longest branch rather than summing mutually exclusive branches", async () => {
    const condCode = py(`echo(hinge=Vector(0, 10, 10))\nshow(${block(20, 20, 10)})`, `chips = "full set"  # [full set, 1]`);
    const okNote = `## Load matching filaments
<!-- if chips == "full set" -->
Load ivory, red, green, and black spools into your multi-color unit, or pick a single value under *Denominations shown* to print with three colors.
<!-- else -->
Load the three filament colors for the {chips} chip, or switch *Denominations shown* to full set for all four colors.
<!-- end -->
<!-- picture hinge -->
`;
    expect(await said(condCode, okNote)).toEqual([]);

    const longBranch = `## Load matching filaments
<!-- if chips == "full set" -->
Load four spools.
<!-- else -->
Close the lid, then open it again and close it again, and look all round the rim where the lid meets the box: there should be a hairline gap everywhere, the same all the way round the box, and nowhere should the lid touch the rim.
<!-- end -->
<!-- picture hinge -->
`;
    expect(await said(condCode, longBranch)).toEqual([
      expect.stringMatching(/^how-to-print\.md's step "Load matching filaments" is 4\d words under its heading; a card holds two short lines/),
    ]);
  });
});

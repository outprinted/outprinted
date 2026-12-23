import { describe, expect, it } from "vitest";
import type { Value } from "../../shared/echo";
import { cardsOf, namesRead, pauseWords, readPicture, stepsOf, valueText, type Scope } from "./steps";

const scope = (values: Record<string, Value>): Scope => new Map(Object.entries(values).map(([k, v]) => [k, { value: v, text: valueText(v) }]));

describe("the steps of how-to-print.md", () => {
  it("shows a passage while its condition holds, the other side of its else otherwise, and every passage whose condition it cannot read", () => {
    const text = `# Magnets
<!-- if magnets == "glued" -->
Glue each one in.
<!-- else -->
At the pause, drop each one in.
<!-- if pairs > 2 and not tight -->
Space them evenly.
<!-- end -->
<!-- end -->
<!-- if nobody_echoes_this -->
Shown, since nothing says otherwise.
<!-- end -->
Done.`;
    const embedded = stepsOf(text, scope({ magnets: "embedded", pairs: 3, tight: false }));
    expect(embedded).toBe("# Magnets\nAt the pause, drop each one in.\nSpace them evenly.\nShown, since nothing says otherwise.\nDone.");
    const glued = stepsOf(text, scope({ magnets: "glued", pairs: 3, tight: false }));
    expect(glued).toBe("# Magnets\nGlue each one in.\nShown, since nothing says otherwise.\nDone.");
    expect(stepsOf(text, scope({ magnets: "embedded", pairs: 2, tight: false }))).not.toContain("Space them");
  });

  it("reads a condition written in Python: and, or, not, True, False and 'strings'", () => {
    const text = `<!-- if camera_control == "window" or buttons == 'cutouts' -->
Either.
<!-- end -->
<!-- if pairs > 2 and not tight == True -->
Loose.
<!-- end -->`;
    expect(namesRead(text)).toEqual(["camera_control", "buttons", "pairs", "tight"]);
    expect(stepsOf(text, scope({ camera_control: "flush", buttons: "cutouts", pairs: 3, tight: false }))).toBe("Either.\nLoose.");
    expect(stepsOf(text, scope({ camera_control: "flush", buttons: "caps", pairs: 3, tight: true }))).toBe("");
  });

  it("fills in each {name} it has, including single-token backticked tokens, and leaves multi-token code spans, fences, and unknown names as written", () => {
    const s: Scope = new Map([
      ["pull", { value: "4.2 N", text: "4.2 N" }],
      ["size", { value: "4x2", text: "4 × 2 mm *disc*" }],
      ["slip_fit", { value: "0.2 mm", text: "0.2 mm" }],
    ]);
    expect(stepsOf("About {pull} at the tab with {size}; `{slip_fit}` fits, `{other}` and {other} stay, `echo(pull={pull})` too.\n```\n{pull}\n```", s)).toBe(
      "About 4.2 N at the tab with 4 × 2 mm \\*disc\\*; `0.2 mm` fits, `{other}` and {other} stay, `echo(pull={pull})` too.\n```\n{pull}\n```",
    );
  });

  it("lists the names it reads, including single-token backticked tokens but not multi-token code spans or fences", () => {
    const text = 'Pull: {pull}, `{slip_fit}`, {pairs} pairs.\n<!-- if magnets == "glued" and depth > 1 -->\nx\n<!-- end -->\n`echo(x={in_code})`\n```\n{fenced}\n```';
    expect(namesRead(text)).toEqual(["pull", "slip_fit", "pairs", "magnets", "depth"]);
  });
});

describe("the steps as cards", () => {
  const text = `Before any heading.

<!-- if magnets == "embedded" -->
## Magnets into the lid
Dot down: the lid prints upside down.
<!-- picture pause lid_part -->
<!-- end -->

# Assemble
You need a spoon.

## Tape the liner
Wrap the band round its walls.
<!-- picture liner_rim apart -->
<!-- picture never_this -->

\`\`\`
## not a step
# nor a group
<!-- picture nor_this -->
\`\`\`

# Test
## Test it
Call your phone inside.

# Print
## Mark the magnets
Dot each top face.

# assemble
## Lock ring in
Ribs out.`;

  it("makes a card of each ## heading, with the words under it and its first picture line, in the group of the # heading above it, Print first with the steps under no heading", () => {
    expect(cardsOf(stepsOf(text, scope({ magnets: "embedded" })))).toEqual([
      {
        title: "Print",
        intro: "Before any heading.",
        cards: [
          { title: "Magnets into the lid", body: "Dot down: the lid prints upside down.", picture: "pause lid_part" },
          { title: "Mark the magnets", body: "Dot each top face." },
        ],
      },
      {
        title: "Assemble",
        intro: "You need a spoon.",
        cards: [
          { title: "Tape the liner", body: "Wrap the band round its walls.\n\n```\n## not a step\n# nor a group\n<!-- picture nor_this -->\n```", picture: "liner_rim apart" },
          { title: "Lock ring in", body: "Ribs out." },
        ],
      },
      { title: "Test", intro: "", cards: [{ title: "Test it", body: "Call your phone inside." }] },
    ]);
    expect(cardsOf(stepsOf(text, scope({ magnets: "glued" })))[0].cards.map((c) => c.title)).toEqual(["Mark the magnets"]);
    // With no steps, Print is there to hold the plates.
    expect(cardsOf("")).toEqual([{ title: "Print", intro: "", cards: [] }]);
  });

  it("reads a picture line: a point, a side and apart, a pause in a piece or any, and says what does not read", () => {
    expect(readPicture("pin_entry from left")).toEqual({ at: "pin_entry", from: "left" });
    expect(readPicture("apart liner_rim")).toEqual({ at: "liner_rim", apart: true });
    expect(readPicture("from top")).toEqual({ from: "top" });
    expect(readPicture("pause lid part")).toEqual({ pause: "lid part" });
    expect(readPicture("pause")).toEqual({ pause: "" });
    expect(readPicture("pin_entry from inside")).toEqual({ wrong: expect.stringContaining("from takes one of top, bottom, front, back, left, right") });
    expect(readPicture("pin_entry liner_rim")).toEqual({ wrong: expect.stringContaining('"liner_rim" is not') });
  });

  it("words each pause by the step that pictures it, by its piece's name in any spelling or by a pause alone, and leaves the others as steps", () => {
    const cards = [
      { title: "Lid", body: "Dot down.", picture: "pause Lid_Part" },
      { title: "Any other", body: "Push them in.", picture: "pause" },
      { title: "Tape", body: "Wrap it.", picture: "liner_rim" },
      { title: "Hinge", body: "Pin it." },
    ];
    const { words, rest } = pauseWords([{ pieces: ["box part"] }, { pieces: ["lid part"] }, { pieces: ["ring part"] }], cards);
    expect(words.map((w) => w?.title)).toEqual(["Any other", "Lid", "Any other"]);
    expect(rest.map((c) => c.title)).toEqual(["Tape", "Hinge"]);
    // With no pause to word, every step stands as a card of its own.
    expect(pauseWords([], cards).rest).toEqual(cards);
  });
});

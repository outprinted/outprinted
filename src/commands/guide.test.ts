import { describe, expect, it } from "vitest";
import { LABS_COMMANDS } from "../commands/table";
import { external as externalSections, guide, guideTopic, type Guide } from "./guide";

// The guide as the doors have it, the app's language's sections in it: build123d's among them.
/** The whole guide, as read_guide gives it for "all". */
const whole = (g: Guide): string => {
  const got = guideTopic(g, "all");
  return "text" in got ? got.text : got.error;
};
const external = () => whole(externalSections());
const inApp = () => whole(guide());

describe("the guide for clients outside the app", () => {
  it("says nothing only the in-app agent is told", () => {
    const text = external();
    expect(text).not.toMatch(/when you end your turn|Leave these checks to it|completion gate/);
    expect(text).toContain("## How you work");
    expect(text).toContain("## Handing over");
    expect(text).toContain("## One piece or an assembly");
    expect(text).toContain("One part per piece, each a single closed solid with its own `label`");
    expect(text).toContain("revolve(face, Axis.Z)");
  });

  it("sends sizes a part must fit to a measuring sheet, in both guides, and a product's published sizes to a lookup", () => {
    for (const text of [inApp(), external()]) {
      expect(text).toContain("## Fitting a part to an object the person has");
      expect(text).toContain("Ask for them with measure, a measuring sheet");
      expect(text).toContain("A part that fits a product with published sizes (a phone, a board with a datasheet) has them looked up before main.py is written, even where the person gives sizes of their own");
      expect(text).toContain("Measure what already fits first");
      expect(text).toContain("takes its sizes from the standard");
    }
    expect(guide().measuring).toContain("never asked as a choice");
    // Where they disagree, the agent asks before it builds: said in the core, which every agent reads, as an agent that skipped "fitting" built on one of them.
    expect(guideTopic(guide(), "core")).toMatchObject({ text: expect.stringContaining("build nothing yet, and do not pick one yourself, theirs included") });
  });

  it("reads a model file with import_model and checks a rebuild with compare_model, in both guides", () => {
    for (const text of [inApp(), external()]) {
      expect(text).toContain("## Working from a model file");
      expect(text).toContain("is read with import_model");
      expect(text).toContain("After each build, compare_model says what is missing or extra and where");
    }
  });

  it("keeps both doors building through build_project", () => {
    for (const text of [inApp(), external()]) {
      expect(text).toContain("never by running build123d directly as the final build");
      expect(text).toContain("Call build_project to compile and render the workspace as a new version and get the build's report");
    }
    // A client names the document with every call; the app's agent has its turn's document and is told nothing of it.
    expect(external()).toContain("pass document, the id open_document returned, with every call");
    expect(inApp()).not.toContain("pass document");
  });

  it("leaves the checks of a finished part to the app's completion gate in the app, and to the client outside it", () => {
    // The app's turn ends at its gate, which runs every check and sends back what fails (agent/turn/gate.ts):
    // its agent is told so and not to run them all again before it ends.
    const app = inApp();
    expect(app).toContain("When you end your turn, the app builds what is left unbuilt and checks the finished part");
    expect(app).toContain("Leave these checks to it, all but a mechanism's motion (below)");
    expect(app).not.toMatch(/before you hand (the work|the part|it|one) over/);
    // A client outside the app has no gate: the checks are its to run.
    expect(external()).toContain("Run the checks below that apply before you hand the work over");
    expect(external()).toContain("check_print checks a part to print: run it before you hand one over");
  });

  it("opens every section with its heading, which the list of topics names it by", () => {
    for (const sections of [guide(), externalSections()]) for (const [id, text] of Object.entries(sections)) expect([id, text]).toEqual([id, expect.stringMatching(/^## \S/)]);
    const got = guideTopic(externalSections(), "topics");
    expect(got).toMatchObject({ text: expect.stringMatching(/^- building \(\d+ chars\): How a part is made$/m) });
  });

  it("documents fit(gap) and reading a photo off inspect_file's grid, not a Pillow script's", () => {
    for (const text of [inApp(), external()]) {
      expect(text).toContain("`fit(gap)`");
      expect(text).not.toContain("`fit()`");
      expect(text).toContain("`grid: true`");
      expect(text).toContain("`brighten: true`");
      // Pillow is named once, in the app's line on running Python packages through uv below.
      expect(text.split("\n").filter((line) => /pillow/i.test(line) && !/uv run/.test(line))).toEqual([]);
    }
  });

  it("tells the app's agent alone that its python is the app's own, and to run other packages through uv: a client outside has its own environment", () => {
    const told = (text: string) => text.split("\n").filter((line) => /uv run/.test(line));
    expect(told(inApp())).toEqual([expect.stringMatching(/^- `python` and `python3` in your commands are the app's own Python, .*`uv run -q --with pillow python script\.py`/)]);
    expect(told(external())).toEqual([]);
  });

  it("explains that report_issue drafts reports locally for explicit user review and send", () => {
    for (const text of [inApp(), external()]) {
      expect(text).toContain("report_issue drafts a report locally for the user to review and optionally send");
      expect(text).toContain("nothing is sent until they click Send report");
    }
    expect(external()).toContain("give them the review link report_issue returned");
  });

  it("documents default-print, native color pickers, one_piece vs Explode, and # [Print] boundaries", () => {
    const core = guideTopic(guide(), "core");
    expect("text" in core).toBe(true);
    if (!("text" in core)) return;
    expect(core.text).toContain("Design for 3D printing by default unless the person says otherwise");
    expect(core.text).toContain("native color picker");
    expect(core.text).toContain("# [Colors]");
    expect(core.text).toContain("`# [Print]` holds only named slicer settings");
    expect(core.text.length).toBeLessThan(21_000);
    expect(guide().assembly).toContain("disables Explode");
    expect(guide().print).toContain("Never put geometry or assembly parameters");
  });

  it("exposes the on-demand physics topic in both app and external guides while keeping core under budget", () => {
    for (const sections of [guide(), externalSections()]) {
      const physics = guideTopic(sections, "physics");
      expect("text" in physics).toBe(true);
      if (!("text" in physics)) return;
      expect(physics.text).toContain("couple(");
      expect(physics.text).toContain("exclude_collision");
      expect(physics.text).toContain("check_physics");
      expect(sections.motion).toContain('read_guide({ topic: "physics" })');
      expect(sections.motion).toContain("check_physics");

      const core = guideTopic(sections, "core");
      expect("text" in core).toBe(true);
      if (!("text" in core)) return;
      expect(core.text).toContain("- physics:");
      expect(core.text).not.toContain("## Physics simulation");
      expect(core.text.length).toBeLessThan(21_000);
    }

    for (const sections of [guide(LABS_COMMANDS), externalSections(LABS_COMMANDS)]) {
      expect(sections.physics).toBeUndefined();
      expect(sections.motion).not.toContain("check_physics");
      expect(sections.motion).not.toContain('topic: "physics"');
      const core = guideTopic(sections, "core");
      expect("text" in core).toBe(true);
      if (!("text" in core)) return;
      expect(core.text).not.toContain("- physics:");
      expect("error" in guideTopic(sections, "physics")).toBe(true);
      expect(sections.tabs).toContain("`build_step(");
      expect(guideTopic(sections, "all")).toMatchObject({ text: expect.not.stringMatching(/Try it|\btrials?\b/) });
    }
  });

  it("sends every agent to what fills the tabs beside the model, unasked, and names the helpers there", () => {
    for (const sections of [guide(), externalSections()]) {
      expect(guideTopic(sections, "core")).toMatchObject({ text: expect.stringMatching(/declare what fits the part without being asked: .*read_guide `tabs`/) });
      const tabs = guideTopic(sections, "tabs");
      for (const helper of ["`trial`", "`readout`", "`before_start(", "`build_step(", "made_by", "`@study`"]) expect(tabs).toMatchObject({ text: expect.stringContaining(helper) });
    }
  });
});

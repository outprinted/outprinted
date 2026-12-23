import { describe, expect, it } from "vitest";
import { failureSummary, toolSummary } from "./tool-summary";

describe("a command's card", () => {
  it("reads the first line of its answer, without the colon of one that opens a list", () => {
    expect(toolSummary("check_params", {}, { text: "Swept 24 parameters in 88 renders; 3 problems:\n- embed changes nothing" })).toBe("Swept 24 parameters in 88 renders; 3 problems");
    expect(toolSummary("check_motion", {}, { text: "lid_open: 25 positions from 0 to 180, all clear\nnext: the mechanism runs clear." })).toBe("lid_open: 25 positions from 0 to 180, all clear");
  });

  it("says what a library lookup looked up, running and answered", () => {
    expect(toolSummary("library_docs", { query: "fit" }, undefined)).toBe("fit");
    expect(toolSummary("library_docs", { query: "fit" }, { text: "fit(gap, moving=False) — function, build123d (from build123d import *)\nBuilt-in runner helper." })).toBe("fit");
  });
});

describe("a failed call's card", () => {
  it("reads the error a build names, not the line over it nor what the agent is told next", () => {
    const build = "the build did not build\nerror: TypeError: sweep() got an unexpected keyword argument 'frenet', at line 164\nThe program did not build, so the previous geometry is still showing.\nnext: fix the error above, then build_project.";
    expect(failureSummary(build)).toBe("TypeError: sweep() got an unexpected keyword argument 'frenet', at line 164");
    expect(failureSummary("No document has that id.\nnext: list_documents shows yours.")).toBe("No document has that id.");
    expect(failureSummary("Exit code 1")).toBe("Exit code 1");
    // A command's: its code, and the last line it printed, where a traceback ends on its error.
    expect(failureSummary("Exit code 1\nTraceback (most recent call last):\n  File \"probe.py\", line 1\nImportError: cannot import name 'TColStd_Array1OfReal'\n")).toBe("Exit code 1 · ImportError: cannot import name 'TColStd_Array1OfReal'");
  });
});

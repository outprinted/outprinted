import { describe, expect, it } from "vitest";
import { keptBeside, snapshotOf } from "./kept";
import type { BuildState } from "./state";

/**
 * What is kept beside a document, and how the completion gate hands back
 * what it worked out on a copy (checks/verify.ts completionUnmet): an entry
 * the copy's work replaced is copied back where the document still holds
 * what it held when the copy was made, and never over what a reader put
 * there meanwhile, in every cache at once, and only when the gate keeps it.
 */

const views = keptBeside<{ frames?: string; pieces?: string; section?: string }>("kept-test-views");
const results = keptBeside<{ sweep?: string }>("kept-test-results");
const doc = (): BuildState => ({ id: "kept-test", code: "cube(1);", history: [], report: null });

describe("a snapshot of a document", () => {
  it("starts from what the document keeps, and hands back what its work replaced, in every cache, where nothing replaced it meanwhile", () => {
    const s = doc();
    views(s).pieces = "pieces at rest";
    views(s).section = "z = 2";
    const { copy, keep } = snapshotOf(s);
    expect(views(copy)).toEqual({ pieces: "pieces at rest", section: "z = 2" });
    // The gate's work on the copy, and a reader of the document's meanwhile.
    views(copy).frames = "the copy's frames";
    views(copy).pieces = "the copy's pieces";
    results(copy).sweep = "the copy's sweep";
    views(s).pieces = "a reader's pieces";
    keep();
    expect(views(s)).toEqual({ frames: "the copy's frames", pieces: "a reader's pieces", section: "z = 2" });
    expect(results(s)).toEqual({ sweep: "the copy's sweep" });
  });

  it("hands back nothing until the gate keeps it", () => {
    const s = doc();
    const { copy } = snapshotOf(s);
    results(copy).sweep = "worked out, then thrown away";
    expect(results(s).sweep).toBeUndefined();
  });
});

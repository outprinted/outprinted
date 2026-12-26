import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { problemsOf } from "../../engine/checks/checks";
import { installed } from "../../testing/restart";
import type { DocumentView } from "../../shared/types";
import type { CadReport, CadView } from "../shared";
import { locatePython } from "./run";

/**
 * build123d's examples in examples/: each builds clean, closed, as its expected
 * pieces with zero check problems, and its picture matches its program hash.
 */
const DIR = join(import.meta.dirname, "examples");
const examples: Array<{ id: string }> = JSON.parse(readFileSync(join(DIR, "examples.json"), "utf8"));

/** Each example's pieces, by their labels, largest first. */
const PIECES: Record<string, string[]> = {
  "wall-bracket": [],
  "toy-car": ["body", "driver", "wheel 1", "wheel 2", "wheel 3", "wheel 4"],
  "desk-speaker": ["cabinet", "back", "grille"],
  "self-watering-planter": ["tank", "pot"],
  "threaded-jar": ["jar", "lid"],
  // One piece, its inlays set in it.
  "two-color-coaster": [],
  pillbox: ["insert", "tray", "lid"],
};

describe("the examples' pictures", () => {
  it("are one for each example, made from its program as it is now", () => {
    const madeFrom: Record<string, string> = JSON.parse(readFileSync(join(DIR, "pictures.json"), "utf8"));
    const now = Object.fromEntries(examples.map(({ id }) => [id, createHash("sha256").update(readFileSync(join(DIR, `${id}.py`))).digest("hex")]));
    expect(madeFrom, "a picture is of another program: make them again with scripts/example-pictures.ts").toEqual(now);
    for (const { id } of examples) expect({ id, picture: existsSync(join(DIR, `${id}.png`)) }).toEqual({ id, picture: true });
  });
});

describe.skipIf(!locatePython())("the examples, opened in the app", () => {
  afterAll(installed);

  for (const { id } of examples) {
    it(`${id} builds clean, closed, as its pieces`, { timeout: 120_000 }, async () => {
      const { openExample } = await import("../../document/examples");
      const { startChecks, viewOf } = await import("../../document/session");
      const { cadAfterRead } = await import("../read");
      const opened = await openExample(id);
      if (!opened.ok) throw new Error(`${id} did not open`);
      const s = opened.session;
      const report = s.report as CadReport;
      expect(report.ok, report.error).toBe(true);
      expect(report.diagnostics.filter((d) => d.severity !== "info").map((d) => d.message)).toEqual([]);
      expect(report.printability?.openEdges).toBe(0);
      await new Promise<void>((done) => void cadAfterRead(s, done).then(done));
      await startChecks(s);
      const view = (await viewOf(s)) as CadView & Pick<DocumentView, "checks">;
      expect(view.pieces ?? []).toEqual(PIECES[id]);
      expect(problemsOf(view.checks).map((c) => c.title)).toEqual([]);
    });
  }
});

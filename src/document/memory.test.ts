import { describe, expect, it } from "vitest";
import { collected } from "../shared/collect.testing";
import { cannotRender } from "../engine/build/runner";
import { checkMotions } from "../cad/checks/loop";
import { printPlan } from "../cad/print/file";
import { py } from "../cad/build123d/programs.testing";
import { afterRead, getSession, mutateCode, ready, type Session, viewOf } from "./session";
import { installed } from "../testing/restart";
import type { CadReport } from "../cad/shared";
import { cadOf } from "../cad/state";

// Initialize runtime before checking whether rendering is available.
await installed();

/**
 * Verifies the server holds only the program and output names in memory — not
 * triangle meshes — so heap growth stays under 2 MB even for large assemblies.
 */

/** What the process holds once it has collected: its heap and what lies under its typed arrays, MB. */
async function held(): Promise<number> {
  await collected();
  const { heapUsed, external } = process.memoryUsage();
  return (heapUsed + external) / 2 ** 20;
}

/** A ball circling a dome that lifts off, the dome ringed with `beads` beads: an assembly that moves, as large as its beads make it. */
const part = (beads: number) =>
  py(
    `ball = Pos(30, 0, 0) * Sphere(12)
ball.label = "ball"
dome = Sphere(20) - Box(50, 50, 25, align=(Align.CENTER, Align.CENTER, Align.MAX))
for i in range(${beads}):
    dome = dome + Rot(0, 0, 360.0 * i / ${beads}) * Pos(22, 0, 2) * Sphere(2.5)
dome.label = "dome"

def exploded():
    dome.location = Pos(0, 0, -40) * dome.location

def circle(angle):  # [0:360]
    ball.location = Rot(0, 0, angle) * ball.location

show(dome, ball)`,
  );

/** The document built, read by the page, pulled apart, its motion checked and planned for print: what its page and its agent ask of it. */
async function opened(id: string, code: string): Promise<Session> {
  const s = await getSession(id);
  await mutateCode(s, () => code, "write program");
  await viewOf(await ready(s));
  await afterRead(s);
  await checkMotions(s);
  await printPlan(s);
  return s;
}

describe.skipIf(cannotRender())("what the server holds of a large part", () => {
  it("is its program and the names of what it made: under 2 MB more after its build, its pulled-apart view, its motion and its print plan", async () => {
    // A small one first, through every step, so the modules and the engine are in what the process holds already.
    await opened("memory-warm", part(4));
    const before = await held();
    const s = await opened("memory-large", part(60));
    const after = await held();
    expect((s.report as CadReport | null)?.faceCount).toBeGreaterThan(45_000);
    expect(cadOf(s).explode?.pieces?.names).toEqual(["dome", "ball"]);
    // Held whole, the build alone was some 4 MB of this, and Play over a hundred.
    expect(after - before).toBeLessThan(2);
  }, 300_000);
});

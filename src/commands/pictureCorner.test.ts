import { describe, expect, it } from "vitest";
import { py } from "../cad/build123d/programs.testing";
import { buildPart } from "../cad/kind.testing";
import { exportFile } from "../engine/output/export";
import { cannotRender } from "../engine/build/runner";
import { installed } from "../testing/restart";
import { pictureCorner } from "./pictureCorner";

await installed();

/** The corner a hook is pictured from, beside a wall that stands at `wall` where there is one, bought unless `printed`. */
async function cornerOf(wall?: [number, number], printed = false) {
  const code = py(`hook = Box(20, 20, 20)
hook.label = "hook"
parts = [hook]
${
  wall
    ? `wall = Pos(${wall.join(", ")}, 20) * Box(${wall[0] ? "10, 160" : "160, 10"}, 120)
wall.label = "wall"
${printed ? "" : 'wall.bought = "after"\nwall.have = True\n'}parts.append(wall)`
    : ""
}
show(Compound(children=parts, label="hook on a wall"))`);
  const { report, build } = await buildPart({ code });
  const glb = await exportFile({ id: "picture-corner", code, title: "Hook", history: [], report, shown: build }, "glb");
  if (!glb || "refused" in glb) throw new Error("no GLB");
  return pictureCorner(new Uint8Array(await new Response(glb.body as BodyInit).arrayBuffer()));
}

describe.skipIf(!!cannotRender())("the corner a published part is pictured from", () => {
  it("is the viewport's, and another only where something bought hides the part there", async () => {
    const [alone, behind, right, front, printed] = await Promise.all([cornerOf(), cornerOf([0, 20]), cornerOf([20, 0]), cornerOf([0, -20]), cornerOf([20, 0], true)]);
    expect({ alone, behind, right, front, printed }).toEqual({ alone: "front-right", behind: "front-right", right: "front-left", front: "back-right", printed: "front-right" });
  }, 120_000);
});

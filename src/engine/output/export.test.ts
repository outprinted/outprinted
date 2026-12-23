import { describe, expect, it } from "vitest";
import { block, py } from "../../cad/build123d/programs.testing";
import { cadOf } from "../../cad/state";
import { explodeView } from "../../cad/explode";
import { getSession, mutateCode, setTitle } from "../../document/session";
import { cannotRender } from "../build/runner";
import { installed } from "../../testing/restart";
import { unzip } from "../../shared/unzip.testing";
import { exportFile } from "./export";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/** A row of `n` pieces, named a, b, c…, each a block 10 mm wider than the one before. */
const row = (n: number) =>
  py(
    `${Array.from({ length: n }, (_, i) => `${"abc"[i]} = Pos(${i * 40}, 0, 0) * ${block(10 * (i + 1), 10, 10)}\n${"abc"[i]}.label = "${"abc"[i]}"`).join("\n")}\nshow(Compound(label="row", children=[${"abc".slice(0, n).split("").join(", ")}]))`,
  );

/** A GLB's meshes by name. */
function meshes(body: Uint8Array): string[] {
  const length = new DataView(body.buffer, body.byteOffset).getUint32(12, true);
  return (JSON.parse(new TextDecoder().decode(body.subarray(20, 20 + length))) as { meshes: Array<{ name: string }> }).meshes.map((m) => m.name);
}

describe.skipIf(!!cannotRender())("an export", () => {
  it("is of the version it was asked of, named after it, while the next lands", async () => {
    const s = await getSession(`export-landing-${Date.now()}`);
    await mutateCode(s, () => row(2), "two");
    setTitle(s, "Row");
    // The export waits on the pieces pulled apart, held until the next version has landed, as a slow one's does.
    const view = await explodeView(s);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    cadOf(s).explode = { ...cadOf(s).explode!, view: held.then(() => view) };
    const exporting = exportFile(s, "glb");
    await mutateCode(s, () => row(3), "three");
    release();
    const file = (await exporting) as { filename: string; body: Uint8Array };
    // Named after the version it is of: before, "Row v2.glb" of version 1's two pieces.
    expect([file.filename, meshes(file.body)]).toEqual(["Row v1.glb", ["b", "a"]]);
    expect(s.history).toHaveLength(2);
  }, 120_000);

  it("has the same files to print whatever the finish and the glass of the piece", async () => {
    const piece = (look: string) => py(`part = ${block(20, 20, 10)}\npart.label = "part"\npart.color = ${look}\nshow(part)`);
    const printed: Array<[Uint8Array, Map<string, Uint8Array>]> = [];
    for (const [i, code] of [piece('Color("#38414D")'), piece('Color("#38414D", alpha=0.4)\npart.finish = "chrome"')].entries()) {
      const s = await getSession(`export-looks-${i}-${Date.now()}`);
      await mutateCode(s, () => code, "look");
      setTitle(s, "Piece");
      const [stl, threemf] = await Promise.all(["stl", "3mf"].map(async (format) => ((await exportFile(s, format)) as { body: Uint8Array }).body));
      // The 3MF's files, not its bytes: its zip is dated by the second it was made, which two exports may straddle.
      printed.push([stl, await unzip(threemf)]);
    }
    expect(printed[0][1].size).toBeGreaterThan(0);
    expect(printed[0]).toEqual(printed[1]);
  }, 120_000);
});

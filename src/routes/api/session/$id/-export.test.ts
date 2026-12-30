import { describe, expect, it } from "vitest";
import { block, py } from "../../../../cad/build123d/programs.testing";
import { getSession, mutateCode, setTitle } from "../../../../document/session";
import { cannotRender } from "../../../../engine/build/runner";
import { cadOf } from "../../../../cad/state";
import { HANDLERS } from "./export";
import { installed } from "../../../../testing/restart";

// Whether anything renders here is the box's to say, which the plugins answer: installed before it is asked, as the file is collected.
await installed();

/**
 * The export route with a setting, called as the server calls it.
 */
const get = (id: string, query: string) => HANDLERS.GET({ params: { id }, request: new Request(`http://app.test/api/session/${id}/export?${query}`) });
const params = (setting: unknown) => `params=${encodeURIComponent(JSON.stringify(setting))}`;

describe.skipIf(!!cannotRender())("the export route at a setting", () => {
  it("exports the part at the setting its link carries, named after it, and leaves the document as it was", async () => {
    const s = await getSession(`export-route-${Date.now()}`);
    await mutateCode(s, () => py(`cubes = ${block(10)}\nif side == "both":\n    cubes = cubes + Pos(20, 0, 0) * ${block(10)}\nshow(cubes)`, 'side = "both"  # [both, left]'), "two cubes");
    setTitle(s, "Two cubes");
    const { code, shown } = s;
    const r = await get(s.id, `format=stl&${params({ side: "left" })}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toContain('filename="Two cubes v1 side=left.stl"');
    // The left cube alone: twelve triangles of 50 bytes after the 84-byte header.
    expect((await r.arrayBuffer()).byteLength).toBe(84 + 12 * 50);
    // Rendered on a document of its own: no version, the same program and build, and none of that render's pieces cached here.
    expect(s.history).toHaveLength(1);
    expect(s.code).toBe(code);
    expect(s.shown).toBe(shown);
    expect(cadOf(s).explode).toBeUndefined();
    // As a GLB, the same cube, a part of one piece under the document's node, as three.js reads it.
    const glb = await get(s.id, `format=glb&${params({ side: "left" })}`);
    expect([glb.status, glb.headers.get("content-type")]).toEqual([200, "model/gltf-binary"]);
    const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
    const [part] = (await new GLTFLoader().parseAsync(await glb.arrayBuffer(), "")).scene.children;
    const [cube] = part.children as Array<import("three").Mesh>;
    expect([part.name, part.children.length, cube.name, cube.geometry.index!.count / 3]).toEqual(["Two_cubes", 1, "part", 12]);
  });

  it("names the file after the setting without what a file name cannot hold", async () => {
    const s = await getSession(`export-route-name-${Date.now()}`);
    await mutateCode(s, () => py(`show(${block(1)})`, 'label = "x"'), "cube");
    setTitle(s, "Case/lid");
    const r = await get(s.id, `format=3mf-bambu&${params({ label: 'a/b:c"d\te|f?' })}`);
    expect(r.headers.get("content-disposition")).toContain('filename="Case-lid v1 label=abcdef bambu.3mf"');
    // A long title is cut between characters: cut inside an emoji, the name held half of one, which the header's encoding threw on, and the route answered 500.
    setTitle(s, `${"a".repeat(79)}😀😀`);
    const long = await get(s.id, "format=zip");
    expect([long.status, long.headers.get("content-disposition")]).toEqual([200, `attachment; filename="${"a".repeat(79)} v1.zip"; filename*=UTF-8''${"a".repeat(79)}%20v1.zip`]);
  });

  it("answers 400, in one sentence, for a setting it cannot export", async () => {
    const s = await getSession(`export-route-refused-${Date.now()}`);
    await mutateCode(s, () => py(`assert size < 40, "too big to print"\nshow(${block("size")})`, 'side = "both"  # [both, left]\nsize = 10  # [5:50]'), "cube");
    const said = async (query: string) => {
      const r = await get(s.id, query);
      return [r.status, await r.text()];
    };
    expect(await said(`format=stl&${params({ side: "right" })}`)).toEqual([400, 'side: "right" is not one of: both, left']);
    expect(await said(`format=zip&${params({ side: "left" })}`)).toEqual([400, "zip is the project's files and takes no params: export it without them, or the part as step, 3mf, 3mf-bambu, stl, glb, svg, mjcf or sheet with them"]);
    const [status, text] = await said(`format=stl&${params({ size: 45 })}`);
    expect(status).toBe(400);
    expect(text).toMatch(/^the part does not build at that setting: .*too big to print/);
    for (const bad of ["%7Bshow", encodeURIComponent('["left"]'), "5"]) expect(await said(`format=stl&params=${bad}`)).toEqual([400, 'params is not a JSON object of parameter names and values, such as {"size": 20}']);
    expect(s.history).toHaveLength(1);
  });
});

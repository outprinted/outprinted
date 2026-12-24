import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { py, sized } from "../cad/build123d/programs.testing";
import { getSession, mutateCode } from "../document/session";
import { cannotRender } from "../engine/build/runner";
import { pixelsOf } from "../engine/build/standin.testing";
import { isMeshBinary, readPublishedScene } from "../cad/publishedScene";
import { readPublishedPart, readPublishedProgram } from "../shared/published";
import { installed } from "../testing/restart";
import { removeDocument } from "../routes/api/-remove";
import { chosen, offerOf, publish, publishedOf, unpublish } from "./publish";
import { accountNow, signOut, startSignIn } from "./site";
import { standInSite } from "./site.testing";

await installed();

const site = await standInSite();
afterAll(() => site.close());
let n = 0;
const doc = async (code = sized(20, "size", "[10:1:40]")) => {
  const s = await getSession(`publish-${Date.now()}-${n++}`);
  expect((await mutateCode(s, () => code, "write program")).ok).toBe(true);
  s.title = "Test block";
  return s;
};
const text = (b: Uint8Array | undefined) => new TextDecoder().decode(b);

beforeAll(async () => {
  vi.stubEnv("APP_SITE", site.origin);
  const started = await startSignIn();
  if ("refused" in started) throw new Error(started.refused);
  site.approve();
  await vi.waitFor(() => expect(accountNow().name).toBe("Ada"), { timeout: 5000 });
});

describe("what Publish is sent", () => {
  it("holds each box to what it may say, unticked by default", () => {
    expect(chosen({})).toEqual({ listed: false, program: false, license: "cc-by-4.0" });
    expect(chosen({ listed: true, program: "yes", request: "  a block  ", license: "cc0-1.0" })).toEqual({ listed: true, program: false, request: "a block", license: "cc0-1.0" });
    expect(chosen({ request: "   ", license: "mine" })).toEqual({ listed: false, program: false, license: "cc-by-4.0" });
    expect(chosen({ category: "storage" })).toEqual({ listed: false, program: false, license: "cc-by-4.0", category: "storage" });
    expect(chosen({ category: "everything" })).toEqual({ listed: false, program: false, license: "cc-by-4.0" });
  });
});

describe.skipIf(cannotRender())("publishing a part", () => {
  it("puts the part as built on a page, its program and request only as ticked, and again at the same link", async () => {
    vi.stubEnv("APP_SITE", site.origin);
    const s = await doc();
    expect(await offerOf(s)).toEqual({ request: "", sliders: 1 });

    const first = await publish(s, chosen({ license: "cc-by-sa-4.0" }));
    if ("refused" in first) throw new Error(first.refused);
    const id = first.url.split("/p/")[1]!;
    expect(first).toMatchObject({ url: `${site.origin}/p/${id}`, version: 1, chose: { listed: false, program: false, license: "cc-by-sa-4.0" } });
    const page = site.parts.get(id)!;
    expect(page.owner).toBe("u1");
    expect([...page.files.keys()].sort()).toEqual(["og.png", "part.3mf", "part.glb", "part.json", "part.mesh", "part.png", "part.step", "part.stl", "scene.json"]);
    const ogPng = page.files.get("og.png")!;
    expect([...ogPng.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ogView = new DataView(ogPng.buffer, ogPng.byteOffset, ogPng.byteLength);
    expect([ogView.getUint32(16, false), ogView.getUint32(20, false)]).toEqual([1200, 630]);
    expect(Buffer.compare(ogPng, page.files.get("part.png")!)).not.toBe(0);
    expect(text(page.files.get("part.step")).startsWith("ISO-10303-21;")).toBe(true);
    expect(isMeshBinary(page.files.get("part.mesh")!)).toBe(true);
    expect(readPublishedScene(text(page.files.get("scene.json")))).toMatchObject({ format: 1 });
    expect(readPublishedPart(text(page.files.get("part.json")))).toMatchObject({ format: 2, name: "Test block", size: [20, 20, 20], pieces: 1, listed: false, license: "cc-by-sa-4.0", sliders: [] });
    expect(readPublishedPart(text(page.files.get("part.json")))?.request).toBeUndefined();

    // Again, with every box ticked: the same page, its program and the request as edited with it.
    const again = await publish(s, chosen({ listed: true, program: true, request: "a 20 mm block", license: "cc0-1.0", category: "workshop" }));
    if ("refused" in again) throw new Error(again.refused);
    expect(again.url).toBe(first.url);
    expect(site.parts.size).toBe(1);
    expect(site.asked.filter((a) => a.startsWith("PUT /api/parts/"))).toEqual([`PUT /api/parts/${id}`]);
    const part = readPublishedPart(text(page.files.get("part.json")))!;
    expect(part).toMatchObject({ listed: true, request: "a 20 mm block", license: "cc0-1.0", category: "workshop", sliders: [{ name: "size", value: "20", range: "10 to 40" }] });
    expect(readPublishedProgram(text(page.files.get("program.json")))?.files).toEqual([{ path: "main.py", text: s.code }]);
    expect(publishedOf(s.id)).toMatchObject({ url: first.url, chose: { listed: true, program: true } });

    // Taken down on the site meanwhile: published again at a new link.
    site.parts.delete(id);
    const anew = await publish(s, chosen({}));
    if ("refused" in anew) throw new Error(anew.refused);
    expect(anew.url).not.toBe(first.url);

    expect(await unpublish(s.id)).toBe(true);
    expect(site.parts.size).toBe(0);
    expect(publishedOf(s.id)).toBeUndefined();
    expect(await unpublish(s.id)).toBe(false);
  });

  it("takes the page down with its document, and refuses a second at once, or without a sign-in or a build", async () => {
    vi.stubEnv("APP_SITE", site.origin);
    const s = await doc();
    const [made, twice] = await Promise.all([publish(s, chosen({})), publish(s, chosen({}))]);
    if ("refused" in made) throw new Error(made.refused);
    expect(twice).toEqual({ refused: "it is being published already: wait for that to finish" });
    expect(await removeDocument(s.id)).toBeUndefined();
    expect(site.parts.size).toBe(0);

    const broken = await getSession(`publish-broken-${n++}`);
    await mutateCode(broken, () => py("show(Box(1, 1)"), "write program");
    expect(await publish(broken, chosen({}))).toEqual({ refused: "nothing is built yet: there is no part to publish" });

    const kept = await doc();
    await signOut();
    expect(await publish(kept, chosen({}))).toEqual({ refused: `sign in to ${new URL(site.origin).host} first`, signIn: true });
  });

  it("publishes bought hardware tagged in part.glb while keeping printed piece count in part.json", async () => {
    vi.stubEnv("APP_SITE", site.origin);
    const started = await startSignIn();
    if ("refused" in started) throw new Error(started.refused);
    site.approve();
    await vi.waitFor(() => expect(accountNow().name).toBe("Ada"), { timeout: 5000 });

    const s = await doc(
      py(`plate = Box(30, 20, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate.label = "plate"
plate.color = Color("#3b4654")
bolt = Pos(0, 0, 6) * Cylinder(3, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
bolt.label = "bolt"
bolt.color = Color("#cfd5de")
bolt.bought = True
show(Compound(children=[plate, bolt], label="mount"))`),
    );
    const made = await publish(s, chosen({}));
    if ("refused" in made) throw new Error(made.refused);
    const id = made.url.split("/p/")[1]!;
    const page = site.parts.get(id)!;
    expect(readPublishedPart(text(page.files.get("part.json")))?.pieces).toBe(1);
    expect(isMeshBinary(page.files.get("part.mesh")!)).toBe(true);
    expect(isMeshBinary(page.files.get("hardware.mesh")!)).toBe(true);
    expect(readPublishedScene(text(page.files.get("scene.json")))).toMatchObject({ format: 1, hasHardware: true });
    const glb = page.files.get("part.glb")!;
    const jsonLen = new DataView(glb.buffer, glb.byteOffset, glb.byteLength).getUint32(12, true);
    const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
      nodes: Array<{ name?: string; extras?: { hardware?: boolean } }>;
    };
    expect(gltf.nodes.find((n) => n.name === "bolt")?.extras?.hardware).toBe(true);
    expect(await unpublish(s.id)).toBe(true);
  });

  it("pictures the part from where the desk it hangs on does not hide it", async () => {
    vi.stubEnv("APP_SITE", site.origin);
    const s = await doc(
      py(`hook = Box(20, 20, 20)
hook.label = "hook"
hook.color = Color("#ff2020")
desk = Pos(60, 0, 20) * Box(100, 160, 60)
desk.label = "desk"
desk.bought = "after"
desk.have = True
show(Compound(children=[hook, desk], label="desk hook"))`),
    );
    const made = await publish(s, chosen({}));
    if ("refused" in made) throw new Error(made.refused);
    const { data } = await pixelsOf(site.parts.get(made.url.split("/p/")[1]!)!.files.get("part.png")!, "image/png");
    let red = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i]! > 90 && data[i + 1]! < data[i]! / 3) red++;
    // Hidden behind the desk from the front right, where its near face alone is thousands of pixels from the front left.
    expect(red).toBeGreaterThan(5_000);
    expect(await unpublish(s.id)).toBe(true);
  });
});

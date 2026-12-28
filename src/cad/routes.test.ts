import { describe, expect, it, vi } from "vitest";
import { getSession, mutateCode, viewOf } from "../document/session";
import * as engineBox from "../engine/build/box";
import { cannotRender } from "../engine/build/runner";
import { readMesh } from "./mesh/meshbin";
import { cannotSlice } from "./print/slice";
import type { CadView, FitMapStats } from "./shared";
import { restart, installed } from "../testing/restart";
import { block, py } from "./build123d/programs.testing";
import { HANDLERS as DocumentHandlers } from "../routes/api/session/$id/document";
import { handleApi } from "../routes/api/router";

await installed();

/**
 * Derived CAD mesh routes tested through `src/routes/api/router.ts`. A derived
 * view names the geometry it is of, and an edit landing while it renders must
 * not change that name: the page keeps a
 * view only for the geometry it names.
 */
/** Invoke a `/api/session/$id/*` route through the API router. */
const asked = (id: string, path: string, router = handleApi) => router(new Request(`http://app.test/api/session/${id}/${path}`));
const get = (id: string, query: string) => asked(id, `mesh?${query}`);
/** The document's view, as the page reads it after a change (document.ts). */
const view = (id: string, query: string) => DocumentHandlers.GET({ params: { id }, request: new Request(`http://app.test/api/session/${id}/document?${query}`) });
/** A build's mesh by its kept name, of the router as a process that has just started holds it: `router` is that router. */
const named = (id: string, name: string, router = handleApi) => asked(id, `mesh/${name}`, router);
/** Fetch motion check results for Play (`/api/session/$id/motion`). */
const motion = (id: string, name: string) => asked(id, `motion?motion=${name}`);

/** A binary mesh response, read as the page reads it (meshbin.ts): its header, and how high its positions reach. */
async function read(r: Response): Promise<{ header: Record<string, unknown>; top: number }> {
  const { mesh: { positions }, header } = readMesh(new Uint8Array(await r.arrayBuffer()));
  let top = -Infinity;
  for (let i = 2; i < positions.length; i += 3) top = Math.max(top, positions[i]);
  return { header, top: Math.round(top) };
}

/** A box with a screw in it, bought: the hardware the Hardware switch draws. */
const box = (size: number) =>
  py(`body = ${block("size")}\nbody.label = "body"\nscrew = Pos(size / 2, size / 2, 2) * Cylinder(1.5, 12)\nscrew.label = "screw"\nscrew.bought = True\nshow(Compound(children=[body, screw], label="box"))`, `size = ${size}`);
/** A bar `length` long turning about z once round. */
const bar = (length: number) => py(`bar = Box(${length}, 5, 5)\nbar.label = "bar"\nshow(bar)\n\ndef turn(angle):  # [0:360]\n    bar.location = Rot(0, 0, angle) * bar.location`);

describe.skipIf(!!cannotRender())("the mesh route's derived views", () => {
  it("names the hardware view by the build on screen, drawn with that build, so asking for it asks nothing of the box", async () => {
    const s = await getSession(`mesh-route-${Date.now()}`);
    await mutateCode(s, () => box(10), "box");
    const drawn = (await viewOf(s)) as CadView;
    const asked = [vi.spyOn(engineBox, "run"), vi.spyOn(engineBox, "inBox")];
    const { header, top } = await read(await get(s.id, "hardware=1"));
    expect({ build: header.build, hardware: header.hardware }).toEqual({ build: drawn.build, hardware: true });
    // The 10 mm box, the screw drawn in it.
    expect(top).toBe(10);
    for (const spy of asked) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  }, 30_000);

  it("are of the build on screen while the latest edit does not build: where its motion moves it, named so, the run Play shows, and Play offered", async () => {
    const s = await getSession(`mesh-failed-${Date.now()}`);
    await mutateCode(s, () => bar(24), "bar");
    const built = (await viewOf(s)) as CadView;
    // Kept to be fixed, as a model's failed edit is, and moving no more.
    expect((await mutateCode(s, () => py(`assert False, "broken"\nshow(${block(5)})`), "broken")).ok).toBe(false);
    expect(((await viewOf(s)) as CadView).panel.moves).toBe(true);
    const poses = await (await get(s.id, "poses=1")).json();
    expect({ build: poses.build, motions: poses.motions.map((m: { name: string }) => m.name) }).toEqual({ build: built.build, motions: ["turn"] });
    expect(await (await motion(s.id, "turn")).json()).toMatchObject({ moves: true, ok: true });
  }, 90_000);

  it("serves lightweight JSON for ?explode=1, printed() transforms on ?poses=1, and signed-distance mesh + stats on ?fit_map=1", async () => {
    const s = await getSession(`mesh-assembly-routes-${Date.now()}`);
    const code = py(`
holder = Box(30, 30, 10, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(0, 0, 2) * Box(12, 12, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
holder.label = "holder"
cap = Pos(0, 0, 10) * Box(30, 30, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
cap.label = "cap"
chip = hardware(Pos(0, 0, 2.2) * Box(11.4, 11.4, 7, align=(Align.CENTER, Align.CENTER, Align.MIN)), "chip", after=True)
show(Compound(children=[holder, cap, chip], label="box"))

def printed():
    cap.location = Pos(40, 0, -10) * cap.location
`);
    const made = await mutateCode(s, () => code, "assembly routes");
    expect(made.ok, made.error).toBe(true);
    const drawn = (await viewOf(s)) as CadView;
    expect(drawn.hasPrintedPose).toBe(true);

    // ?explode=1 returns lightweight JSON (vectors & names only, no duplicated binary mesh).
    const expRes = await get(s.id, "explode=1");
    expect(expRes.headers.get("content-type")).toContain("application/json");
    const expJson = await expRes.json();
    expect(expJson.build).toBe(drawn.build);
    expect(expJson.explode.names).toEqual(["holder", "cap"]);
    expect(expJson.explode.vectors).toHaveLength(2);

    // ?poses=1 includes printed() rigid transforms alongside motions.
    const posesJson = await (await get(s.id, "poses=1")).json();
    expect(posesJson.printed).toHaveLength(2);
    expect(posesJson.printed[0]).toBeNull();
    expect(posesJson.printed[1][3]).toBeCloseTo(40, 3);

    // ?fit_map=1 returns the fit map's colored binary mesh with its figures in its header, each printed piece by its name.
    const fitRes = await get(s.id, "fit_map=1");
    expect(fitRes.status).toBe(200);
    const { header } = await read(fitRes);
    expect(header.build).toBe(drawn.build);
    // The chip stands 0.2 mm over the holder's floor; the cap is 0.8 mm over it, out of the map's reach.
    expect(header.fitMap).toMatchObject({ interferingAreaMm2: 0, pairs: [{ printed: "holder", bought: "chip", gap: 0.2 }] });
    expect((header.fitMap as FitMapStats).pairs).toHaveLength(1);
  }, 90_000);
});

describe.skipIf(!!cannotRender() || !!cannotSlice())("a version left on screen", () => {
  it("is sliced only when asked", async () => {
    const s = await getSession(`mesh-prepare-${Date.now()}`);
    await mutateCode(s, () => bar(30), "bar");
    const runs = vi.spyOn(engineBox, "run");
    const count = () => ({ renders: runs.mock.calls.filter(([job]) => job.kind === "render").length, slices: runs.mock.calls.filter(([job]) => job.kind === "slice").length });
    // A page that holds the document reads it after the change; nothing starts while it may still change.
    await view(s.id, "have=");
    expect(count()).toEqual({ renders: 0, slices: 0 });
    const made = count();
    // The slices as the Print tab opens: none of its plate, and nothing sliced it.
    expect((await (await asked(s.id, "print/slices")).json()).slicing.plates).toEqual([null]);
    expect(count()).toEqual({ ...made, slices: 0 });
    // Slice asks for it.
    const slice = await handleApi(new Request(`http://localhost/api/session/${s.id}/print/slice`, { method: "POST", body: JSON.stringify({ plate: 1 }) }));
    expect((await slice.json()).slicing.plates).toEqual([{ sliced: expect.objectContaining({ key: expect.any(String) }) }]);
    expect(count()).toEqual({ ...made, slices: 1 });
    runs.mockRestore();
  }, 90_000);
});

describe.skipIf(!!cannotRender())("a build's mesh by its kept name", () => {
  it("is sent from what is kept, for the browser to keep for good, with nothing built", async () => {
    const id = `mesh-named-${Date.now()}`;
    const s = await getSession(id);
    await mutateCode(s, () => py(`show(${block(20, 10, 5)})`), "block");
    const name = ((await viewOf(s)) as CadView).mesh!;
    expect(name).toBeTruthy();

    // Another process after a restart: the kept mesh is served without running any box job.
    await restart();
    const { handleApi: router } = await import("../routes/api/router");
    const box = await import("../engine/build/box");
    const asked = [vi.spyOn(box, "run"), vi.spyOn(box, "inBox")];
    const sent = await named(id, name, router);
    expect(sent.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect((await read(sent)).top).toBe(5);
    for (const spy of asked) expect(spy).not.toHaveBeenCalled();
  }, 30_000);

  it("is sent by the document's process while nothing kept says it is the build on screen, and is no build of the document's under any other name", async () => {
    const id = `mesh-unkept-${Date.now()}`;
    const { documentStore } = await import("../store/store");
    // As a document written before its view was kept with it: the build its process makes is the one it sends.
    documentStore.save(id, { id, code: py(`show(${block(4)})`), updatedAt: 1 });
    const s = await getSession(id);
    const name = (await (await view(id, "")).json()).view.mesh as string;
    expect((await read(await named(id, name))).top).toBe(4);
    await mutateCode(s, () => py(`show(${block(6)})`), "bigger");
    expect((await named(id, name)).status).toBe(404);
  }, 30_000);

  it("is sent with its bought parts for Build it by the build it is of, and not where another has landed meanwhile", async () => {
    const s = await getSession(`mesh-making-${Date.now()}`);
    const built = async (size: number) => {
      await mutateCode(s, () => box(size), "box");
      return ((await viewOf(s)) as CadView).build;
    };
    const small = await built(10);
    expect((await read(await asked(s.id, `making/mesh/${small}`))).top).toBe(10);
    const large = await built(20);
    expect((await asked(s.id, `making/mesh/${small}`)).status).toBe(404);
    expect((await read(await asked(s.id, `making/mesh/${large}`))).top).toBe(20);
  }, 30_000);
});

describe.skipIf(!!cannotRender())("the picture a list shows a part by", () => {
  it("is a PNG of the build on screen, asked again by its tag; nothing for a document with nothing built", async () => {
    const id = `picture-listed-${Date.now()}`;
    const s = await getSession(id);
    expect((await asked(id, "picture?width=200")).status).toBe(204);
    await mutateCode(s, () => `${py(`show(${block("size")})`, "size = 10  # [5:20]")}# ${id}\n`, "write program");
    const first = await asked(id, "picture?width=200");
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await first.arrayBuffer()).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    const again = await handleApi(new Request(`http://app.test/api/session/${id}/picture?width=200`, { headers: { "if-none-match": first.headers.get("etag")! } }));
    expect(again.status).toBe(304);
  }, 60_000);

  it("supports ?hardware=1|true and validated ?view=<name> on /picture", async () => {
    const id = `picture-hw-${Date.now()}`;
    const s = await getSession(id);
    // Screw rises well above the box so the hardware render visibly differs from the printed-only render.
    const code = py(
      `body = ${block(10)}\nbody.label = "body"\nscrew = Pos(5, 5, 10) * Cylinder(3, 14, align=(Align.CENTER, Align.CENTER, Align.MIN))\nscrew.label = "screw"\nscrew.color = Color("#ff0000")\nscrew.bought = True\nshow(Compound(children=[body, screw], label="box"))`,
    );
    await mutateCode(s, () => `${code}# ${id}\n`, "box with screw");
    const plain = await asked(id, "picture?view=front&width=200");
    const hw1 = await asked(id, "picture?view=front&width=200&hardware=1");
    const hwTrue = await asked(id, "picture?view=front&width=200&hardware=true");
    expect([plain.status, hw1.status, hwTrue.status]).toEqual([200, 200, 200]);
    const [bPlain, bHw1, bHwTrue] = await Promise.all([plain, hw1, hwTrue].map(async (r) => Buffer.from(await r.arrayBuffer())));
    expect(bHw1.equals(bPlain)).toBe(false);
    expect(bHwTrue.equals(bHw1)).toBe(true);
    // Without width, ?view and ?hardware still return a valid PNG.
    const sheetHw = await asked(id, "picture?hardware=1&view=top");
    expect(sheetHw.status).toBe(200);
    expect([...new Uint8Array(await sheetHw.arrayBuffer()).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // Unknown view names are rejected with 400.
    const bad = await asked(id, "picture?view=diagonal");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ ok: false, error: expect.stringContaining('unknown view "diagonal"') });
  }, 60_000);

  it("includes mounted host metadata on /mesh?hardware=1 and /studies for a fixed desk host", async () => {
    const id = `mesh-host-${Date.now()}`;
    const s = await getSession(id);
    await mutateCode(
      s,
      () =>
        py(`desk = hardware(Pos(-35, 0, 14) * Box(70, 70, 28), "Bamboo desk edge", have=True, fixed=True)
mount = Pos(10, 0, -4) * Box(40, 30, 8)
mount.label = "mount"
show(Compound(children=[mount, desk]))`),
      "fixed desk host",
    );
    const hwRes = await asked(id, "mesh?hardware=1");
    expect(hwRes.status).toBe(200);
    const { header } = readMesh(new Uint8Array(await hwRes.arrayBuffer()));
    expect(header.host).toMatchObject({ kind: "desk", dAxis: 0, frontSign: 1, zMin: 0, zMax: 28 });

    const studiesRes = await asked(id, "studies");
    expect(studiesRes.status).toBe(200);
    const studiesJson = await studiesRes.json();
    expect(studiesJson.host).toMatchObject({ kind: "desk", dAxis: 0, frontSign: 1 });
  }, 60_000);
});

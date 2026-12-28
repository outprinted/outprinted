import { describe, expect, it, vi } from "vitest";
import { deleteDocument, getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { handleApi } from "../../routes/api/router";
import { entryText } from "../../shared/unzip.testing";
import { installed } from "../../testing/restart";
import { py } from "../build123d/programs.testing";
import { madeOf } from "../build123d/poses";
import * as explode from "../explode";
import { moved } from "../moves";
import { assemblyGuideOf } from "../print/assembly/guide";
import { printPlates } from "../print/file";
import { printable } from "../print/printable";
import { platesOf } from "./lies";
import { makingPlanOf, thingsOf } from "./plan";

await installed();

const BOX = `with BuildPart() as b:
    Box(70, 50, 24, align=(Align.CENTER, Align.CENTER, Align.MIN))
    with Locations((0, 0, 3)):
        Box(50, 30, 24, align=(Align.CENTER, Align.CENTER, Align.MIN), mode=Mode.SUBTRACT)
    with Locations(*[(x, y, 24) for x in (-30, 30) for y in (-20, 20)]):
        Cylinder(2.1, 8, align=(Align.CENTER, Align.CENTER, Align.MAX), mode=Mode.SUBTRACT)
body = b.part
body.label = "body"
with BuildPart() as p:
    with Locations((0, 0, 24)):
        Box(70, 50, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
    with Locations(*[(x, y, 24) for x in (-30, 30) for y in (-20, 20)]):
        Cylinder(1.7, 10, mode=Mode.SUBTRACT)
panel = p.part
panel.label = "panel"
panel.made_by = "laser"
panel.material = "birch"
at = [(x, y) for x in (-30, 30) for y in (-20, 20)]
inserts = heat_set_insert("M3", [Pos(x, y, 24 - 5.7) for x, y in at])
screws = fastener("shcs", "M3", 8, [Pos(x, y, 27) for x, y in at])
before_start("Cut the panel before you print the body.")
echo(bom="M4 hex nut, ISO 4032")
show(Compound(children=[body, panel, inserts, screws]))`;

describe.skipIf(cannotRender())("the plan of making a part", () => {
  it("prints what is printed, cuts what is cut, and puts it together by the steps the assembly guide has", async () => {
    const id = `making-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(s, () => py(BOX), "build");
      expect(s.report?.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const plan = (await makingPlanOf(s))!;
      expect(plan.pieces.map((p) => [p.name, p.process, p.count])).toEqual([["body", "print", 1], ["panel", "laser", 1], ["M3 Heat-Set Insert", "buy", 4], ["M3x8 SHCS", "buy", 4]]);
      expect(plan.before[0]).toBe("Cut the panel before you print the body.");
      expect(plan.buy.map((b) => [b.name, b.count])).toEqual([["M4 hex nut, ISO 4032", 1], ["M3 Heat-Set Insert", 4], ["M3x8 SHCS", 4]]);
      // The nut is only listed, so its wrench is no step's to ask for.
      expect(plan.tools.map((t) => t.kind)).toEqual(expect.arrayContaining(["hex-key", "soldering-iron", "wrench"]));

      const [printed, cut] = plan.groups;
      expect(plan.groups).toHaveLength(2);
      expect(printed).toMatchObject({ title: "Print the body", process: "print", plate: 0 });
      // Nothing is sliced, so no time and no weight is said.
      expect(printed).not.toHaveProperty("minutes");
      expect(printed).not.toHaveProperty("grams");
      expect(cut).toMatchObject({ title: "Cut the panel", process: "laser", material: "Hardwood birch", how: ["Cut the panel from a sheet 3 mm thick: it takes 70 × 50 mm."] });
      // The body stands on its plate, within it.
      const lie = printed!.lies!.find((l) => l.solid === 0)!.move;
      const corner = moved(lie, [-35, -25, 0]), far = moved(lie, [35, 25, 0]);
      expect(corner[2]).toBeCloseTo(0, 3);
      expect(Math.min(corner[0], far[0], corner[1], far[1])).toBeGreaterThan(0);
      expect(Math.max(corner[0], far[0])).toBeLessThan(printed!.bed![0]);

      // No file made to print holds the panel.
      const plates = await printPlates(s);
      expect(plates && "pieces" in plates ? plates.pieces.map((p) => p.name) : plates).toEqual(["body"]);

      expect(plan.steps.map((x) => x.title)).toEqual(["Press in 4 × M3 Heat-Set Insert into the body", "Fit the panel onto the body", "Fasten with 4 × M3x8 SHCS"]);
      const guide = await assemblyGuideOf(s);
      if (!guide || "refused" in guide) throw new Error("no guide");
      expect(guide.steps.map((x) => x.title)).toEqual(plan.steps.map((x) => x.title));
    } finally {
      await deleteDocument(id);
    }
  });

  it("takes what is bought as one thing as one, whatever its solids are called, and a pack of loose ones by the piece", async () => {
    const id = `making-one-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(s, () => py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
stand = Box(80, 60, 10, align=low)
stand.label = "stand"
body, screen = Pos(0, 0, 10) * Box(70, 9, 140, align=low), Pos(0, -5, 14) * Box(64, 1, 130, align=low)
body.label, screen.label = "body", "screen"
phone = hardware(Compound(children=[body, screen]), "Phone")
pins = [Pos(x, 20, 10) * Cylinder(2, 12, align=low) for x in (-30, 30)]
pins[0].label, pins[1].label = "short pin", "long pin"
pack = hardware(Compound(children=pins), "Pack of pins")
build_step("Set in the pins", pack.children[1], pack.children[0])
build_step("Stand the phone in", phone)
show(Compound(children=[stand, phone, pack]))`), "build");
      const plan = (await makingPlanOf(s))!;
      expect(plan.pieces.map((p) => [p.name, p.count, p.copies.map((c) => c.length)])).toEqual([["stand", 1, [1]], ["Phone", 1, [2]], ["short pin", 1, [1]], ["long pin", 1, [1]]]);
      expect(plan.buy.map((b) => [b.name, b.count])).toEqual([["Phone", 1], ["Pack of pins", 1]]);
      expect(plan.steps.map((x) => x.takes.map((t) => t.id))).toEqual([["bought:long pin", "bought:short pin"], ["bought:Phone"]]);
      expect(plan.steps[1]!.moves).toHaveLength(1);
    } finally {
      await deleteDocument(id);
    }
  });

  it("asks for a nut driver where the steps turn a nut by one, and for the wrench only where one is used", async () => {
    const id = `making-nut-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(s, () => py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
base = Box(60, 30, 10, align=low) + Pos(-15, 0, 10) * Cylinder(2.4, 8, align=low)
base.label = "base"
show(Compound(children=[base, fastener("flange_nut", "M5", loc=Pos(-15, 0, 10))]))`), "build");
      expect(s.report?.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const plan = (await makingPlanOf(s))!;
      expect(plan.steps[0]!.moves[0]![0]!.tool).toMatchObject({ kind: "nut-driver", sizeMm: 8 });
      expect(plan.tools.map((t) => [t.name, t.kind])).toEqual([["8 mm nut driver", "nut-driver"]]);
    } finally {
      await deleteDocument(id);
    }
  });

  it("lays into each plate what is on it, ticks off by a plate only what it makes all of, and gives steps that take the same a tick each", async () => {
    const id = `making-plates-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`parts = []
for x in (0, 220):
    tray = Pos(x, 0, 0) * Box(200, 200, 8, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(x, 0, 4) * Cylinder(5.2, 3.2) - Pos(x, 60, 8) * Cylinder(1.7, 12)
    tray.label = "tray"
    magnet = Pos(x, 0, 4) * Cylinder(5, 3)
    magnet.label = "magnet"
    magnet.bought = True
    screw = fastener("shcs", "M3", 8, [Pos(x, 60, 8)])
    build_step(f"Fasten the tray at {x}", screw)
    parts += [tray, magnet, screw]
show(*parts)`),
        "build",
      );
      const plan = (await makingPlanOf(s))!;
      expect(plan.groups.map((g) => g.ticks)).toEqual([["plate 1"], ["plate 2"]]);
      for (const g of plan.groups) expect(g.how.find((h) => h.includes("lay in"))).toMatch(/: lay in the magnet, then/);
      expect(plan.steps.map((x) => x.title).slice(-2)).toEqual(["Fasten the tray at 0", "Fasten the tray at 220"]);
      const ticks = plan.steps.map((x) => x.tick);
      expect(new Set(ticks).size).toBe(ticks.length);
      const guide = await assemblyGuideOf(s);
      if (!guide || "refused" in guide) throw new Error("no guide");
      expect(guide.steps.map((x) => x.tick)).toEqual(ticks);
      expect(guide.tools.map((t) => t.id)).toEqual(plan.tools.map((t) => t.id));
    } finally {
      await deleteDocument(id);
    }
  });

  it("lays in what the print closes over as it prints, and puts in after what still has a way in", async () => {
    const id = `making-in-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`block = Box(50, 30, 12, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Pos(-12, 0, 5) * Cylinder(5.2, 3.2) - Pos(12, 0, 12) * Cylinder(6.2, 6)
block.label = "block"
magnet = Pos(-12, 0, 5) * Cylinder(5, 3)
magnet.label = "magnet"
magnet.bought = True
badge = Pos(12, 0, 10.5) * Cylinder(6, 3)
badge.label = "badge"
badge.bought = True
show(block, magnet, badge)`),
        "build",
      );
      const plan = (await makingPlanOf(s))!;
      const [plate] = plan.groups;
      expect(plate!.lies!.map((l) => [l.solid, l.with])).toEqual([[0, undefined], [1, 0]]);
      expect(plate!.how[0]).toMatch(/^It pauses at [68](\.\d)? mm: lay in the magnet, then let it go on\.$/);
      expect(plan.steps.map((x) => x.title)).toEqual(["Fit the badge into the block"]);
      expect(plan.steps[0]!.moves[0]![0]!.from[2]).toBeGreaterThan(0);
    } finally {
      await deleteDocument(id);
    }
  });

  it("returns no plan and 404 for a build with empty geometry", async () => {
    const id = `making-empty-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(s, () => py(`show(Box(10, 10, 10) - Box(20, 20, 20))`), "empty");
      expect(await makingPlanOf(s)).toBeNull();
      const res = await handleApi(new Request(`http://app.test/api/session/${id}/making`));
      expect(res.status).toBe(404);
    } finally {
      await deleteDocument(id);
    }
  });

  it("returns a 200 plan with before notes and assembly steps for a bought-only build", async () => {
    const id = `making-bought-only-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
plate = Box(60, 40, 4, align=low) - Cylinder(1.7, 10)
plate = hardware(plate, "Aluminum plate")
bolt = fastener("shcs", "M3", 12, loc=Pos(0, 0, 4))
nut = fastener("hex_nut", "M3", loc=Pos(0, 0, -2.4))
before_start("Check every fastener before assembly.")
build_step("Fasten the plate with the bolt and nut", bolt, nut)
show(Compound(children=[plate, bolt, nut]))`),
        "bought only",
      );
      const res = await handleApi(new Request(`http://app.test/api/session/${id}/making`));
      expect(res.status).toBe(200);
      const { plan } = (await res.json()) as { plan: NonNullable<Awaited<ReturnType<typeof makingPlanOf>>> };
      expect(plan.before).toContain("Check every fastener before assembly.");
      expect(plan.groups).toEqual([]);
      expect(plan.pieces.every((p) => p.process === "buy")).toBe(true);
      expect(plan.steps.map((step) => step.title)).toContain("Fasten the plate with the bolt and nut");
    } finally {
      await deleteDocument(id);
    }
  });

  it("refuses print exports and plates for a single non-printed piece, alone or with bought parts", async () => {
    const cases = [
      {
        name: "single laser panel",
        code: `panel = Box(70, 50, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
panel.label = "panel"
panel.made_by = "laser"
show(panel)`,
      },
      {
        name: "single laser panel with bought screw",
        code: `panel = Box(70, 50, 3, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(1.7, 10)
panel.label = "panel"
panel.made_by = "laser"
screw = fastener("shcs", "M3", 8, loc=Pos(0, 0, 3))
show(Compound(children=[panel, screw]))`,
      },
    ];
    for (const [index, entry] of cases.entries()) {
      const id = `making-laser-only-${index}-${Date.now()}`;
      const s = await getSession(id);
      try {
        await mutateCode(s, () => py(entry.code), entry.name);
        expect(s.report?.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        const [bambu, plates, threemf, stl, making] = await Promise.all([
          handleApi(new Request(`http://app.test/api/session/${id}/export?format=3mf-bambu`)),
          handleApi(new Request(`http://app.test/api/session/${id}/print/plates`)),
          handleApi(new Request(`http://app.test/api/session/${id}/export?format=3mf`)),
          handleApi(new Request(`http://app.test/api/session/${id}/export?format=stl`)),
          handleApi(new Request(`http://app.test/api/session/${id}/making`)),
        ]);
        expect(bambu.status, `${entry.name}: 3mf-bambu`).toBe(404);
        expect(plates.status, `${entry.name}: print/plates`).toBe(404);
        expect(threemf.status, `${entry.name}: 3mf`).toBe(404);
        expect(stl.status, `${entry.name}: stl`).toBe(404);
        expect(making.status, `${entry.name}: making`).toBe(200);
        const { plan } = (await making.json()) as { plan: NonNullable<Awaited<ReturnType<typeof makingPlanOf>>> };
        expect(plan.groups.map((g) => g.process)).toEqual(["laser"]);
      } finally {
        await deleteDocument(id);
      }
    }
  });

  it("excludes non-printed pieces from print plates even when explodeView returns null", async () => {
    const id = `making-fallback-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`body = Box(40, 30, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))
body.label = "body"
panel = Pos(0, 0, 12) * Box(40, 30, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
panel.label = "panel"
panel.made_by = "laser"
show(Compound(children=[body, panel]))`),
        "printed and cut",
      );
      const things = (await thingsOf(s.shown!))!;
      // Warm printPlates first so the spy only forces platesOf's own explodeView fallback.
      await printPlates(s);
      const spy = vi.spyOn(explode, "explodeView").mockResolvedValueOnce(null);
      try {
        const plates = await platesOf(s, s.shown!, things.made, things.solids);
        expect(Array.isArray(plates)).toBe(true);
        if (!Array.isArray(plates)) return;
        expect(plates.flatMap((p) => p.units)).toEqual([[0]]);
        expect(plates.flatMap((p) => p.lies.map((l) => l.solid))).toEqual([0]);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await deleteDocument(id);
    }
  });

  it("ignores thin-wall faults on non-printed pieces without crashing print, making, or check_print", async () => {
    const cases = [
      {
        name: "two printed pieces + 0.12 mm laser film",
        code: `low = (Align.CENTER, Align.CENTER, Align.MIN)
a = Box(60, 40, 10, align=low); a.label = "base"
b = Pos(0, 0, 13) * Box(60, 40, 10, align=low); b.label = "lid"
film = Pos(0, 0, 10) * Box(60, 40, 0.12, align=low); film.label = "film"
film.made_by = "laser"
show(a, film, b)`,
      },
      {
        name: "one printed piece + 0.12 mm laser film",
        code: `low = (Align.CENTER, Align.CENTER, Align.MIN)
a = Box(60, 40, 10, align=low); a.label = "base"
film = Pos(0, 0, 10) * Box(60, 40, 0.12, align=low); film.label = "film"
film.made_by = "laser"
show(a, film)`,
      },
    ];
    for (const [index, entry] of cases.entries()) {
      const id = `making-thin-laser-${index}-${Date.now()}`;
      const s = await getSession(id);
      try {
        await mutateCode(s, () => py(entry.code), entry.name);
        // Confirm the thin laser film really triggers thin-wall on the raw build report.
        expect(s.report?.diagnostics.some((d) => d.code === "thin-wall"), `${entry.name}: raw report thin-wall`).toBe(true);
        const [printRes, makingRes, checked] = await Promise.all([
          handleApi(new Request(`http://app.test/api/session/${id}/print`)),
          handleApi(new Request(`http://app.test/api/session/${id}/making`)),
          printable(s),
        ]);
        expect(printRes.status, `${entry.name}: /print`).toBe(200);
        expect(makingRes.status, `${entry.name}: /making`).toBe(200);
        expect(checked.diagnostics.filter((d) => d.code === "thin-wall"), `${entry.name}: thin-wall`).toEqual([]);
        expect(checked.state, `${entry.name}: printable`).toBe("passed");
      } finally {
        await deleteDocument(id);
      }
    }

    // A lone 0.12 mm laser film has nothing printed, so check_print reports unavailable instead of failing on thin-wall.
    const loneId = `making-thin-laser-only-${Date.now()}`;
    const lone = await getSession(loneId);
    try {
      await mutateCode(
        lone,
        () =>
          py(`film = Box(60, 40, 0.12, align=(Align.CENTER, Align.CENTER, Align.MIN))
film.label = "film"
film.made_by = "laser"
show(film)`),
        "lone thin laser film",
      );
      expect(lone.report?.diagnostics.some((d) => d.code === "thin-wall")).toBe(true);
      const checked = await printable(lone);
      expect(checked.state).toBe("unavailable");
      expect(checked.diagnostics).toEqual([]);
    } finally {
      await deleteDocument(loneId);
    }
  });

  it("handles broken drafts consistently across 3mf, printMeshes, Build it groups, and mixed one_piece compounds", async () => {
    const id = `making-stale-onepiece-${Date.now()}`;
    const s = await getSession(id);
    try {
      // 1) Printed body + laser panel on a broken draft: printMeshes & plain 3mf exclude the panel, Build it keeps both groups.
      await mutateCode(
        s,
        () =>
          py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
body = Box(40, 30, 12, align=low); body.label = "body"
panel = Pos(0, 0, 12) * Box(40, 30, 3, align=low); panel.label = "panel"
panel.made_by = "laser"
show(Compound(children=[body, panel]))`),
        "good build",
      );
      await mutateCode(s, () => "this is invalid python (", "broken draft");
      const staleMeshes = await explode.printMeshes(s);
      expect(staleMeshes).toHaveLength(1);
      expect(staleMeshes[0]!.mesh).toEqual({ held: "output", key: s.shown!.output, object: 0 });
      const stale3mf = await handleApi(new Request(`http://app.test/api/session/${id}/export?format=3mf`));
      expect(stale3mf.status).toBe(200);
      const staleModel = (await entryText(new Uint8Array(await stale3mf.arrayBuffer()), "3D/3dmodel.model"))!;
      const staleZ = [...staleModel.matchAll(/<vertex [^>]*z="([^"]+)"/g)].map((m) => Number(m[1]));
      expect([Math.min(...staleZ), Math.max(...staleZ)]).toEqual([0, 12]);
      expect(staleModel).not.toContain("panel");
      const stalePlan = (await makingPlanOf(s))!;
      expect(stalePlan.groups.map((g) => g.process)).toEqual(["print", "laser"]);

      // 2) Mixed one_piece compound where only the first solid has made_by: prints intact on both good and broken drafts.
      await mutateCode(
        s,
        () =>
          py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
a = Box(40, 20, 6, align=low); a.label = "trim"; a.made_by = "laser"
b = Pos(0, 0, 6) * Box(40, 20, 6, align=low); b.label = "back"
sign = Compound(children=[a, b], label="sign")
sign.one_piece = True
show(sign)`),
        "mixed one_piece",
      );
      const plan = (await makingPlanOf(s))!;
      expect(plan.pieces.find((p) => p.name === "sign")?.process).toBe("print");
      expect(plan.groups.map((g) => g.process)).toEqual(["print"]);
      await mutateCode(s, () => "broken (", "broken mixed one_piece");
      const brokenOnePiece = await explode.printMeshes(s);
      expect(brokenOnePiece).toHaveLength(1);
      expect(brokenOnePiece[0]!.mesh).toEqual({
        held: "joined",
        of: [
          { held: "output", key: s.shown!.output, object: 0 },
          { held: "output", key: s.shown!.output, object: 1 },
        ],
      });
      const brokenOnePiece3mf = await handleApi(new Request(`http://app.test/api/session/${id}/export?format=3mf`));
      expect(brokenOnePiece3mf.status).toBe(200);
      const brokenOnePieceModel = (await entryText(new Uint8Array(await brokenOnePiece3mf.arrayBuffer()), "3D/3dmodel.model"))!;
      const brokenZ = [...brokenOnePieceModel.matchAll(/<vertex [^>]*z="([^"]+)"/g)].map((m) => Number(m[1]));
      expect([Math.min(...brokenZ), Math.max(...brokenZ)]).toEqual([0, 12]);
      const brokenOnePiecePlan = (await makingPlanOf(s))!;
      expect(brokenOnePiecePlan.groups.map((g) => g.process)).toEqual(["print"]);

      // 3) Two non-touching printed pieces on a broken draft: Build it keeps its print group instead of dropping it.
      await mutateCode(
        s,
        () =>
          py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
base = Box(40, 30, 10, align=low); base.label = "base"
lid = Pos(0, 0, 10.2) * Box(40, 30, 6, align=low); lid.label = "lid"
show(Compound(children=[base, lid]))`),
        "two separated printed pieces",
      );
      await mutateCode(s, () => "broken (", "broken two pieces");
      const twoPiecePlan = (await makingPlanOf(s))!;
      expect(twoPiecePlan.groups.map((g) => g.process)).toEqual(["print"]);
      expect(twoPiecePlan.groups[0]!.makes).toHaveLength(2);
    } finally {
      await deleteDocument(id);
    }
  });

  it("groups touching bought sub-meshes under an all-bought folder into one rigid assembly while keeping separate siblings apart", async () => {
    const id = `making-compound-ref-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
dock = Box(120, 80, 10, align=low); dock.label = "Arc dock"
visor = Pos(0, -15, 10) * Box(70, 20, 30, align=low); visor.label = "Visor"; visor.bought, visor.have = "after", True
cams = Pos(0, -25.5, 22) * Box(30, 1, 8, align=low); cams.label = "Cameras"; cams.bought, cams.have = "after", True
halo = Pos(0, 15, 18) * Box(70, 40, 14, align=low) - Pos(0, 10, 16) * Box(52, 30, 20, align=low)
halo.label = "Halo"; halo.bought, halo.have = "after", True
pack = Pos(0, 12, 10) * Box(14, 14, 16, align=low); pack.label = "Spare pack"; pack.bought, pack.have = "after", True
headset = Compound(children=[visor, cams, halo, pack], label="Headset kit")
build_step("Dock the headset and spare pack", headset)
show(Compound(children=[dock, headset], label="dock_scene"))`),
        "compound reference",
      );
      const plan = (await makingPlanOf(s))!;
      const boughtPieces = plan.pieces.filter((p) => p.process === "buy").map((p) => [p.name, p.count, p.copies[0]!.length]);
      expect(boughtPieces).toEqual(
        expect.arrayContaining([
          ["Headset kit", 1, 3],
          ["Spare pack", 1, 1],
        ]),
      );
      expect(boughtPieces).toHaveLength(2);
      expect(plan.buy.map((b) => b.name).sort()).toEqual(["Headset kit", "Spare pack"]);
      expect(plan.steps).toHaveLength(1);
      expect(plan.steps[0]!.moves).toHaveLength(2);
    } finally {
      await deleteDocument(id);
    }
  });

  it("animates a captive insert into its paused host with cutaway height when a build_step explicitly names it", async () => {
    const id = `making-captive-step-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
body = Box(50, 40, 20, align=low) - Pos(0, 0, 7) * Cylinder(5.5, 6, align=low)
body.label = "clamp body"
nut = Pos(0, 0, 7.2) * Cylinder(5.0, 5.2, align=low)
nut.label = "M6 hex nut, ISO 4032"
nut.bought = True
def printed():
    body.location = Pos(0, 0, 20) * Rot(90, 0, 0) * body.location
    nut.location = Pos(0, 0, 20) * Rot(90, 0, 0) * nut.location
build_step("Drop in the captive M6 hex nut at the slicer pause", nut, note="Seat it flat.")
show(Compound(children=[body, nut]))`),
        "captive pause step",
      );
      const plan = (await makingPlanOf(s))!;
      expect(plan.steps).toHaveLength(1);
      const [step] = plan.steps;
      expect(step!.takes).toEqual([{ id: "bought:M6 hex nut, ISO 4032", count: 1 }]);
      expect(step!.up).toEqual([expect.closeTo(0, 6), expect.closeTo(1, 6), expect.closeTo(0, 6)]);
      expect(step!.pause).toBeDefined();
      expect(step!.pause!.host).toBe(0);
      expect(step!.pause!.z).toBeCloseTo(24.95, 1);
      expect(step!.moves[0]![0]!.from[1]).toBeGreaterThan(10);
      expect(step!.moves[0]![0]!.tool).toBeUndefined();
      expect(plan.tools).toEqual([]);
    } finally {
      await deleteDocument(id);
    }
  });

  it("applies the captive pause cutaway only to the drop-in step, never to a later step clamping the finished assembly onto a desk", async () => {
    const id = `making-captive-clamp-desk-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`low = (Align.CENTER, Align.CENTER, Align.MIN)
clamp_body = Box(50, 40, 20, align=low) - Pos(0, 0, 7) * Cylinder(5.5, 6, align=low)
clamp_body.label = "clamp body"
nut = Pos(0, 0, 7.2) * Cylinder(5.0, 5.2, align=low)
nut.label = "M6 hex nut, ISO 4032"
nut.bought = True
desk = hardware(Pos(-30, 0, 20) * Box(60, 40, 25, align=low), "25 mm desk edge", have=True, fixed=True)
def printed():
    clamp_body.location = Pos(0, 0, 20) * Rot(90, 0, 0) * clamp_body.location
    nut.location = Pos(0, 0, 20) * Rot(90, 0, 0) * nut.location
build_step("Drop in the captive M6 hex nut at the slicer pause", nut)
build_step("Clamp onto the 25 mm desk edge", desk)
show(Compound(children=[clamp_body, nut, desk]))`),
        "captive nut + desk install",
      );
      const plan = (await makingPlanOf(s))!;
      expect(plan.steps).toHaveLength(2);
      expect(plan.steps[0]!.pause).toBeDefined();
      expect(plan.steps[1]!.installed).toBe(true);
      expect(plan.steps[1]!.pause).toBeUndefined();
    } finally {
      await deleteDocument(id);
    }
  });

  it("keeps a fixed desk host stationary without flipping it, and marks only gives_way solids as flexible", async () => {
    const id = `making-fixed-host-${Date.now()}`;
    const s = await getSession(id);
    try {
      await mutateCode(
        s,
        () =>
          py(`desk_face = Polygon((-60, 0), (0, 0), (20, 28), (-60, 28), align=None)
desk_solid = extrude(Plane.XZ * desk_face, amount=35, both=True) - Pos(-10, 0, -0.5) * Cylinder(1.8, 9.0, align=(Align.CENTER, Align.CENTER, Align.MIN))
desk = hardware(desk_solid, "Bamboo desk edge", have=True, fixed=True)
mount = Pos(-20, 0, -6) * Box(70, 30, 6, align=(Align.MIN, Align.CENTER, Align.MIN))
mount += Pos(18, 0, 0) * Box(4, 30, 16, align=(Align.MIN, Align.CENTER, Align.MIN))
mount += Pos(46, 0, 0) * Box(4, 30, 16, align=(Align.MIN, Align.CENTER, Align.MIN))
mount -= Pos(-10, 0, -7) * Cylinder(2.0, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
mount.label = "mount"
screw_head = Pos(-10, 0, -6) * Cone(3.4, 1.75, 2.2, align=(Align.CENTER, Align.CENTER, Align.MIN))
screw_shank = Pos(-10, 0, -3.8) * Cylinder(1.75, 11.8, align=(Align.CENTER, Align.CENTER, Align.MIN))
screw = hardware(screw_head + screw_shank, "3.5 x 14 mm countersunk wood screw")
band = Pos(34, 0, 4) * Box(20, 90, 6)
band.label = "outer band"
yoke_l = Pos(34, -45, -18) * Box(12, 8, 48)
yoke_l.label = "left yoke"
yoke_r = Pos(34, 45, -18) * Box(12, 8, 48)
yoke_r.label = "right yoke"
cup_l = Pos(26, -45, -40) * Cylinder(25, 20)
cup_l.label = "left earcup"
cup_r = Pos(26, 45, -40) * Cylinder(25, 20)
cup_r.label = "right earcup"
strap = Pos(34, 0, -12) * Box(24, 90, 3)
strap.label = "elastic strap"
strap.gives_way = True
headset = hardware(Compound(children=[band, yoke_l, yoke_r, cup_l, cup_r, strap]), "Headset", have=True, one_piece=True)
rigid_body([mount, desk, screw], fixed=True, exclude_collision=[screw], label="desk_mount")
build_step("Fit the mount under the desk", mount, desk)
build_step("Drive the wood screw up into the desk", screw, tool="screwdriver")
build_step("Hang the headset", headset)
show(Compound(children=[mount, desk, screw, headset]))`),
        "fixed desk host + gives_way only",
      );
      const plan = (await makingPlanOf(s))!;
      expect(plan.host).toBeDefined();
      expect(plan.host!.kind).toBe("desk");
      expect(plan.host!.zMax).toBeCloseTo(28, 1);
      // Every installation step on the fixed desk stays upright (never flipped upside down onto the bench) and marks installed=true.
      expect(plan.steps.every((st) => st.installed)).toBe(true);
      expect(plan.steps.every((st) => !st.up)).toBe(true);
      // The screw comes from below, so the camera look dips underneath the tabletop.
      const screwStep = plan.steps.find((st) => st.title.includes("wood screw"))!;
      expect(screwStep.look?.[2]).toBeLessThan(0);
      // The hanging headset extends below the extended desk overhang, so it approaches outward from +X instead of dropping straight through the tabletop.
      const hangStep = plan.steps.find((st) => st.title.includes("headset"))!;
      expect(hangStep.moves[0]?.[0]?.aside?.[0]).toBeGreaterThan(50);
      expect(hangStep.moves[0]?.[0]?.from[2]).toBeGreaterThan(20);
      // Fixed desk host is omitted from shopping list (it is a stationary mounting surface, not a part to buy or gather).
      expect(plan.buy.some((b) => /desk/i.test(b.name))).toBe(false);
      // Only the gives_way elastic strap is flexible — never the rigid collision-excluded screw!
      expect(plan.flexible).toBeDefined();
      expect(plan.flexible!.length).toBe(1);
      const flexName = madeOf(s.shown!)!.names?.[plan.flexible![0]!] ?? "";
      expect(flexName).not.toMatch(/screw/i);
    } finally {
      await deleteDocument(id);
    }
  });
});

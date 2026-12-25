import { describe, expect, it } from "vitest";
import { holding, type Listed, processesNow, processOf } from "../../engine/build/processes.testing";
import { installed } from "../../testing/restart";
import { readObjects } from "../mesh/objects.testing";
import { locatePython } from "./run";

await installed();

const HEAD = "from build123d import *\nfrom ocp_vscode import show\n\n";
const SHOWS = (size: number) => `${HEAD}size = ${size}\nshow(Box(size, 10, 10))\n`;
const SLEEPS = `import time\n${HEAD}time.sleep(60)\n`;
const DIES = `import os, signal\n${HEAD}os.kill(os.getpid(), signal.SIGKILL)\n`;
const UNCUT = `from OCP.BRep import BRep_Builder
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.gp import gp_Pln
from OCP.TopoDS import TopoDS_Shell, TopoDS_Solid
${HEAD}b = BRep_Builder()
shell = TopoDS_Shell()
b.MakeShell(shell)
b.Add(shell, BRepBuilderAPI_MakeFace(gp_Pln()).Face())
solid = TopoDS_Solid()
b.MakeSolid(solid)
b.Add(solid, shell)
show(Part(solid))
`;
/** A piece placed at z 20 whose one face has no area, so the mesher leaves it uncut. */
const FLAT = `from OCP.BRep import BRep_Builder
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeWire
from OCP.gp import gp_Dir, gp_Pln, gp_Pnt
from OCP.TopoDS import TopoDS_Shell, TopoDS_Solid
${HEAD}a, b = gp_Pnt(0, 0, 0), gp_Pnt(10, 0, 0)
wire = BRepBuilderAPI_MakeWire(BRepBuilderAPI_MakeEdge(a, b).Edge(), BRepBuilderAPI_MakeEdge(b, a).Edge()).Wire()
shell, solid, builder = TopoDS_Shell(), TopoDS_Solid(), BRep_Builder()
builder.MakeShell(shell)
builder.Add(shell, BRepBuilderAPI_MakeFace(gp_Pln(a, gp_Dir(0, 0, 1)), wire, True).Face())
builder.MakeSolid(solid)
builder.Add(solid, shell)
flat = Pos(0, 0, 20) * Part(solid)
flat.label = "flat"
show(Box(5, 5, 5), flat)
`;
/** A ring with a twisted knurl, one face of 160 lines round, and the ring with its rim notched, each said with how many faces the mesher cuts it as. */
const KNURLED = `import math, sys
${HEAD}knurl = Spline(*[((10 + 0.3 * math.cos(a * math.pi / 2)) * math.cos(a * math.pi / 80), (10 + 0.3 * math.cos(a * math.pi / 2)) * math.sin(a * math.pi / 80)) for a in range(160)], periodic=True)
ring = (Solid.extrude_linear_with_rotation(Wire(knurl), (0, 0, 0), (0, 0, 3), 10) - Cylinder(5, 10)).solid()
mesh = sys.modules["_cad_runner.mesh"]
notched = (ring - [Rot(0, 0, 45 * k) * Pos(10, 0, 3) * Box(4, 1, 1) for k in range(8)]).solid()
for solid in (ring, notched):
    print(len(solid.faces()), sum(1 for _ in mesh._faces(mesh._in_strips(solid.wrapped)[0])))
show(ring)
`;
const PRINTS = `${HEAD}print("width 10; ", end="")\nprint("depth 20", end="")\nshow(Box(10, 20, 5))\n`;
const STARTS = (mark: string) =>
  `import os, subprocess, sys
${HEAD}for apart in ([False, True] if sys.platform.startswith("linux") else [False]):
    subprocess.Popen(["/bin/sh", "-c", "sleep 30; true", "${mark}-apart" if apart else "${mark}"], start_new_session=apart)
show(Box(10, 10, 10))
`;

describe.skipIf(!locatePython())("build123d's warm Python builds", () => {
  const build = async (code: string, opts: { timeout?: number; signal?: AbortSignal } = {}) => {
    const { spawnProgram } = await import("../../engine/build/runner");
    return spawnProgram({ code, ext: "objects", now: true, ...opts });
  };

  it("names itself as the checkout pins it", async () => {
    const { createHash } = await import("node:crypto");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { ROOT } = await import("../../shared/env");
    const { SYSTEM } = await import("../../engine/build/system");
    const { version } = await import("./run");
    const hashed = (p: string) => createHash("sha256").update(readFileSync(join(ROOT, p))).digest("hex").slice(0, 12);
    const pyPin = readFileSync(join(ROOT, "build123d/python.pin"), "utf8");
    const lock = readFileSync(join(ROOT, "build123d/requirements.lock"), "utf8");
    const pyVer = /^version (\S+)$/m.exec(pyPin)?.[1] ?? "";
    const bdVer = /^build123d==([^\s\\]+)/m.exec(lock)?.[1] ?? "";
    const prefix = `build123d ${bdVer}, python ${pyVer}, packages ${hashed("build123d/requirements.lock")}, fonts ${hashed("build123d/fonts.pin")}, system ${SYSTEM}, runner `;
    const got = await version(locatePython()!);
    expect(got).toMatch(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[0-9a-f]{12}$`));
  });

  it("draws text in the shipped Liberation fonts for every alias and style, with Liberation Sans fallback", { timeout: 120_000 }, async () => {
    const families = {
      Sans: ["Liberation Sans", "Arial", "Helvetica", "sans-serif", "no such font"],
      Serif: ["Liberation Serif", "Times New Roman", "Times", "serif"],
      Mono: ["Liberation Mono", "Courier New", "Courier", "monospace"],
    };
    const styles = { REGULAR: "Regular", BOLD: "Bold", ITALIC: "Italic", BOLDITALIC: "BoldItalic" };
    const asked = Object.entries(families).flatMap(([family, names]) =>
      names.flatMap((name) => Object.entries(styles).map(([style, file]) => ({ name, style, file: `/fonts/Liberation${family}-${file}.ttf` }))),
    );
    const ran = await build(`${HEAD}${asked.map(({ name, style }) => `print(Text("A", 10, font=${JSON.stringify(name)}, font_style=FontStyle.${style}).font_path)\n`).join("")}show(Box(1, 1, 1))\n`);
    const drawn = ran.stderr
      .split("\n")
      .filter((line) => line.startsWith("ECHO: "))
      .map((line) => (JSON.parse(line.slice("ECHO: ".length)).args[0].value as string).slice(1, -1).replaceAll("\\", "/"));
    expect(
      drawn.map((path, i) => `${asked[i]?.name} ${asked[i]?.style}: ${path.includes("/fonts/") ? path.slice(path.indexOf("/fonts/")) : path}`),
      ran.stderr,
    ).toEqual(asked.map(({ name, style, file }) => `${name} ${style}: ${file}`));
  });

  it("runs build after build in both Algebra and Builder modes, including fillets", { timeout: 120_000 }, async () => {
    const first = await build(SHOWS(10));
    expect([first.end, first.output?.length], first.stderr).toEqual(["exited", expect.any(Number)]);
    const next = [await build(SHOWS(11)), await build(SHOWS(12))];
    expect(next.map((r) => r.end)).toEqual(["exited", "exited"]);

    const builder = await build(`${HEAD}with BuildPart() as bp:\n    Box(12, 10, 8)\n    fillet(bp.edges(), 1)\nshow(bp.part)\n`, { timeout: 20_000 });
    expect([builder.end, builder.output?.length], builder.stderr).toEqual(["exited", expect.any(Number)]);

    const algebra = await build(`${HEAD}show(fillet(Box(10, 10, 10).edges(), 1))\n`, { timeout: 20_000 });
    expect([algebra.end, algebra.output?.length], algebra.stderr).toEqual(["exited", expect.any(Number)]);
  });

  it("ends a build past its time, one stopped, and one whose child dies, then builds the next", { timeout: 120_000 }, async () => {
    const late = await build(SLEEPS, { timeout: 1_000 });
    expect(late.end).toBe("timeout");
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const stopped = await build(SLEEPS, { signal: stop.signal });
    expect([stopped.end, stopped.ms]).toEqual(["stopped", expect.any(Number)]);
    expect(stopped.ms).toBeLessThan(5_000);
    const died = await build(DIES);
    expect([died.end, died.output]).toEqual(["exited", null]);
    expect((await build(SHOWS(13))).end).toBe("exited");
  });

  it.skipIf(process.platform === "win32")("ends processes a build started when the build ends, including detached sessions on Linux", { timeout: 60_000 }, async () => {
    const mark = `started-by-build-${process.pid}`;
    expect((await build(STARTS(mark))).end).toBe("exited");
    const sleep = () => new Promise((r) => setTimeout(r, 50));
    const [started] = holding(mark);
    const child = started && processOf(started.ppid);
    const running = (pid: number) => {
      const now = processOf(pid);
      return !!now && now.state[0] !== "Z" && now.started === child?.started;
    };
    while (child && holding(mark).length && running(child.pid)) await sleep();
    const left = () => [...holding(mark), ...holding(`${mark}-apart`)];
    for (let waited = 0; left().length && waited < 3_000; waited += 50) await sleep();
    expect(left()).toEqual([]);
  });

  it("fails a build whose part has a face the mesher cannot cut", { timeout: 60_000 }, async () => {
    const r = await build(UNCUT);
    expect([r.end, r.error]).toEqual(["exited", expect.stringMatching(/\(exit 1\)$/)]);
    expect(r.stderr.split("\n").filter((line) => line.startsWith("ERROR: ")).map((line) => JSON.parse(line.slice(7)))).toEqual([
      { message: "the part's solids could not be cut into triangles: RuntimeError: the mesher could not cut 1 of the shape's 1 faces, a hole in its triangles" },
    ]);
  });

  it("says where in the assembly the mesher left a face uncut", { timeout: 60_000 }, async () => {
    const r = await build(FLAT);
    expect(r.stderr.split("\n").filter((line) => line.startsWith("ERROR: ")).map((line) => JSON.parse(line.slice(7)))).toEqual([
      { message: "the part's solids could not be cut into triangles: RuntimeError: the mesher could not cut 1 of 1 faces of 'flat', at (5.0, 0.0, 20.0), a hole in its triangles" },
    ]);
  });

  it("cuts a face of many lines in strips that close, and calls their triangles the face's, but not one of many edges", { timeout: 60_000 }, async () => {
    const r = await build(KNURLED);
    const said = r.stderr.split("\n").filter((line) => line.startsWith("ECHO: "));
    const [[faces, cut], [notched, whole]] = said.map((line) => JSON.parse(line.slice(6)).args[0].value.replace(/"/g, "").split(" ").map(Number));
    expect([faces, cut > faces]).toEqual([4, true]);
    expect([notched > 8 * 3, whole]).toEqual([true, notched]);
    const { mesh } = readObjects(new Uint8Array(r.output!))![0];
    expect([...new Set(mesh.faces)].sort()).toEqual([0, 1, 2, 3]);
    // Each side of a triangle is another's, gone along the other way: no crack, and none turned.
    const corner = (c: number) => mesh.tris.subarray(c * 3, c * 3 + 3).join();
    const sides = new Set<string>();
    for (let c = 0; c < mesh.count * 3; c++) sides.add(`${corner(c)} ${corner(c % 3 === 2 ? c - 2 : c + 1)}`);
    expect([sides.size, [...sides].filter((side) => !sides.has(side.split(" ").reverse().join(" "))).length]).toEqual([mesh.count * 3, 0]);
  });

  it("captures printed output including a final line with no trailing newline", { timeout: 60_000 }, async () => {
    const r = await build(PRINTS);
    expect([r.end, r.stderr.split("\n").filter((line) => line.startsWith("ECHO: ")).map((line) => JSON.parse(line.slice(6)))]).toEqual([
      "exited",
      [{ args: [{ value: '"width 10; depth 20"' }], file: "main.py" }],
    ]);
  });

  it("restarts the warm daemon cleanly if killed from outside", { timeout: 60_000 }, async () => {
    expect((await build(SHOWS(14))).end).toBe("exited");
    const daemons = processesNow().filter((p) => p.ppid === process.pid && p.args.some((a) => a.includes("_CAD_INIT")));
    expect(daemons.length).toBeGreaterThan(0);
    for (const d of daemons) {
      try {
        process.kill(d.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    await new Promise((r) => setTimeout(r, 200));
    const again = await build(SHOWS(15));
    expect(again.end, again.stderr).toBe("exited");
  });

  // Held, a build stays stopped where it stood with no daemon left to let it go: asked to end, as the server ends it, or, on Linux, killed outright.
  it.skipIf(process.platform === "win32")("ends a build made ahead with its daemon, held while an asked one runs", { timeout: 120_000 }, async () => {
    const { ahead } = await import("../../engine/build/ahead");
    const sleep = () => new Promise((r) => setTimeout(r, 50));
    const isDaemon = (p: Listed) => p.ppid === process.pid && p.args.some((a) => a.includes("_CAD_INIT"));
    const alive = (all: Listed[], p: Listed) => all.some((q) => q.pid === p.pid && q.started === p.started && q.state[0] !== "Z");
    const ended: Array<[string, boolean, boolean]> = [];
    for (const how of ["SIGTERM", ...(process.platform === "linux" ? ["SIGKILL"] : [])] as NodeJS.Signals[]) {
      const made = ahead(new AbortController().signal, () => build(SLEEPS));
      let all = processesNow();
      let made1: Listed | undefined;
      for (let waited = 0; !made1 && waited < 20_000; waited += 50, all = processesNow()) {
        made1 = all.find((p) => all.some((d) => isDaemon(d) && d.pid === p.ppid));
        if (!made1) await sleep();
      }
      const asked = build(SLEEPS);
      let askedBuild: Listed | undefined;
      let held = false;
      for (let waited = 0; made1 && !held && waited < 10_000; waited += 50, all = processesNow()) {
        askedBuild = all.find((p) => p.ppid === made1.ppid && p.pid !== made1.pid);
        held = Boolean(askedBuild) && all.find((p) => p.pid === made1.pid)?.state[0] === "T";
        if (!held) await sleep();
      }
      const builds = made1 ? [made1, ...all.filter((p) => p.ppid === made1.pid)] : [];
      try {
        if (made1) process.kill(made1.ppid, how);
        for (let waited = 0; builds.some((p) => alive(all, p)) && waited < 10_000; waited += 50, all = processesNow()) await sleep();
        ended.push([how, held, Boolean(made1) && !builds.some((p) => alive(all, p))]);
      } finally {
        for (const leader of [made1, askedBuild]) {
          try {
            if (leader) process.kill(-leader.pid, "SIGKILL");
          } catch {
            // Gone.
          }
        }
        await Promise.allSettled([made, asked]);
      }
    }
    expect(ended).toEqual(ended.map(([how]) => [how, true, true]));
    expect((await build(SHOWS(16))).end).toBe("exited");
  });

  it("keeps exact geometry across cached parameter edits, Select.NEW, periodic spline lofts, high-knot extrusions, and on-demand STEP export", { timeout: 120_000 }, async () => {
    const { renderProject } = await import("../../engine/build/render");
    const { spawnProgram } = await import("../../engine/build/runner");

    // 1. Cross-build opcache + mesh cache: moving a lid to a new height must update bbox/volume cleanly,
    //    while reusing cached text + boolean sub-parts identically.
    const cachedPart = (lidZ: number) => `import math
${HEAD}lid_z = ${lidZ}
pts = [Vector((12 + 0.8 * math.cos(6 * 2 * math.pi * i / 48)) * math.cos(2 * math.pi * i / 48), (12 + 0.8 * math.cos(6 * 2 * math.pi * i / 48)) * math.sin(2 * math.pi * i / 48), 0) for i in range(48)]
lo = make_face(Spline(pts, periodic=True))
hi = make_face(Spline([Vector(p.X * 0.9, p.Y * 0.9, 20) for p in pts], periodic=True))
body = loft([lo, hi])
letters = extrude(Pos(0, 0, 18) * Text("OK", 6), 4)
badge = body & letters
lid = Pos(0, 0, lid_z) * Cylinder(10, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
ring = extrude(lo, 5)
show(body - badge, badge, lid, Pos(30, 0, 0) * ring)
`;
    const r1 = await renderProject({ code: cachedPart(25) });
    const r2 = await renderProject({ code: cachedPart(45) });
    expect([r1.report.ok, r2.report.ok]).toEqual([true, true]);
    const rep1 = r1.report as { bbox?: { size: number[] }; volume?: number; diagnostics: Array<{ severity: string; code: string }> };
    const rep2 = r2.report as { bbox?: { size: number[] }; volume?: number; diagnostics: Array<{ severity: string; code: string }> };
    expect(rep1.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(rep2.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(rep1.bbox!.size[2]).toBeCloseTo(29, 0);
    expect(rep2.bbox!.size[2]).toBeCloseTo(49, 0);
    expect(rep2.volume!).toBeCloseTo(rep1.volume!, 0);

    // 2. Select.NEW still works accurately when the opcache is active.
    const selCode = `${HEAD}with BuildPart() as bp:
    Box(20, 20, 10)
    with Locations((0, 0, 5)):
        Cylinder(4, 10, mode=Mode.SUBTRACT)
    fillet(bp.edges(Select.NEW), 0.8)
show(bp.part)
`;
    const rSel = await renderProject({ code: selCode });
    expect(rSel.report.ok, rSel.report.error).toBe(true);

    // 3. On-demand STEP export writes ISO-10303-21 bytes directly without VXOB overhead.
    const step = await spawnProgram({ code: SHOWS(16), ext: "step", now: true });
    expect(step.end, step.stderr).toBe("exited");
    expect(step.output?.subarray(0, 14).toString("ascii")).toBe("ISO-10303-21;\n");
  });

  it("keeps a piece's triangles on disk for the next build", async () => {
    const { existsSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { boxFolders } = await import("../../engine/build/box");
    const folder = join((await boxFolders()).languages, "build123d");
    const kept = () => new Set(existsSync(folder) ? readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith(".vxmesh")) : []);
    const before = kept();
    // A size no earlier run has kept, so its triangles are cut and kept by this build.
    const r = 10 + Math.random();
    const made = await build(`${HEAD}show(Sphere(${r}), Pos(${4 * r}, 0, 0) * Cylinder(${r}, ${2 * r}))\n`);
    expect(made.end, made.stderr).toBe("exited");
    expect([...kept()].filter((p) => !before.has(p)).length).toBeGreaterThan(0);
  });

  it("measures a solid's volume once, for the next build too, and anew once it is moved or changed", { timeout: 60_000 }, async () => {
    // Each volume worked out is counted, and takes longer than the time under which the cache keeps nothing (opcache.py MIN_CACHE_S).
    const said = async (size: number) => {
      const r = await build(`import time
from build123d.topology import Shape
from OCP.TopAbs import TopAbs_SOLID
${HEAD}measure, measured = Shape.shape_properties_LUT[TopAbs_SOLID], []
def counted(*args):
    time.sleep(0.01)
    measured.append(args)
    return measure(*args)
Shape.shape_properties_LUT[TopAbs_SOLID] = counted
ball = Sphere(${size}).solid()
volumes = [ball.volume, ball.volume, (Pos(5, 0, 0) * ball).volume]
Shape.shape_properties_LUT[TopAbs_SOLID] = measure
print(len(measured), *volumes)
show(ball)
`);
      expect(r.code, r.stderr).toBe(0);
      const [times, ...volumes] = JSON.parse(r.stderr.split("\n").find((line) => line.startsWith("ECHO: "))!.slice(6)).args[0].value.replace(/"/g, "").split(" ").map(Number);
      return { times, volumes };
    };
    // A size no run before measured, as the cache outlives the run.
    const size = 7 + Math.random() / 2;
    const first = await said(size);
    expect(first.times).toBe(2);
    for (const volume of first.volumes) expect(volume).toBeCloseTo((4 / 3) * Math.PI * size ** 3, 6);
    expect(await said(size)).toEqual({ times: 0, volumes: first.volumes });
    expect((await said(size + 1)).times).toBe(2);
  });

  it("computes exact 3D clearance (gap, touch, overlap, containment) and planar section_info without shadowing build123d.section, and answers it again from what it kept", { timeout: 120_000 }, async () => {
    const code = `import math, time
${HEAD}a = Box(10, 10, 10)
gap = clearance(a, Pos(10.25, 0, 0) * Box(10, 10, 10))
touch = clearance(a, Pos(10, 0, 0) * Box(10, 10, 10))
hit = clearance(a, Pos(8, 0, 0) * Box(10, 10, 10))
inside = clearance(Box(20, 20, 20), Box(4, 4, 4))
cavity = clearance(Box(20, 20, 20) - Box(12, 12, 12), Box(4, 4, 4))
hollow_a, hollow_b = Box(20, 20, 20) - Box(12, 12, 12), Box(16, 16, 16)
nested_a, nested_b = clearance(hollow_a, hollow_b), clearance(hollow_b, hollow_a)
comp_hit = clearance(Compound(children=[Box(20, 20, 20), Box(4, 4, 4)]), Box(10, 10, 10))
shells_hit = clearance(Box(20, 20, 20) - Box(8, 8, 8), Box(24, 24, 24) - Box(14, 14, 14))
fuzzy_touch = clearance(a, Pos(10 - 5e-6, 0, 0) * Box(10, 10, 10))
assert abs(gap - 0.25) < 1e-4 and not gap.overlapping and not gap.touching
assert touch == 0.0 and touch.touching and not touch.overlapping
assert hit == 0.0 and hit.overlapping and abs(hit.overlap_volume - 200.0) < 0.5
assert inside == 0.0 and inside.overlapping and abs(inside.overlap_volume - 64.0) < 0.5
assert abs(cavity - 4.0) < 1e-4 and not cavity.overlapping and not cavity.touching
assert nested_a == 0.0 and nested_a.overlapping and abs(nested_a.overlap_volume - 2368.0) < 0.5
assert nested_b == 0.0 and nested_b.overlapping and abs(nested_b.overlap_volume - 2368.0) < 0.5
assert comp_hit == 0.0 and comp_hit.overlapping and abs(comp_hit.overlap_volume - 1000.0) < 0.5
assert shells_hit == 0.0 and shells_hit.overlapping and abs(shells_hit.overlap_volume - 5256.0) < 0.5
assert fuzzy_touch == 0.0 and fuzzy_touch.touching and not fuzzy_touch.overlapping

# Coplanar filleted shoulder contact: without SetFuzzyValue(1e-5), OCCT's BRepAlgoAPI_Common hangs indefinitely here.
z_n0, h_cap = 6.95, 13.6
slot = (
    Pos(0, 0, 4.4) * Box(4.6, 40, h_cap, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(0, 0, 4.4) * Rot(90, 0, 0) * Cylinder(2.3, 40)
)
base_part = extrude(Circle(8.95), z_n0, taper=math.degrees(math.atan2(2.5, z_n0)))
skin = [f for f in base_part.faces() if not (f.geom_type == GeomType.PLANE and abs(f.normal_at().Z) > 0.99)]
base_part -= slot
slot_faces = list(slot.faces())
mouth = [e for e in base_part.edges() if min(f.distance_to(e.position_at(0.5)) for f in slot_faces) < 1e-3 and min(f.distance_to(e.position_at(0.5)) for f in skin) < 1e-3]
base_part = fillet(mouth, 0.6)
base_part = fillet(base_part.edges().group_by(Axis.Z)[-1], 0.36)
cap_part = Pos(0, 0, z_n0) * Cylinder(6.45, h_cap - z_n0, align=(Align.CENTER, Align.CENTER, Align.MIN))
cap_part = fillet(cap_part.edges().group_by(Axis.Z)[0], 0.36)
cap_part -= Pos(0, 0, z_n0 - 1) * Cylinder(4.7, h_cap - z_n0, align=(Align.CENTER, Align.CENTER, Align.MIN))
t0 = time.perf_counter()
coplanar = clearance(base_part, cap_part)
coplanar_ms = (time.perf_counter() - t0) * 1000
assert coplanar == 0.0 and coplanar.touching and not coplanar.overlapping

tube = Cylinder(10, 30) - Cylinder(5, 40)
s_open = section_info(tube, 0)
s_miss = section_info(tube, 50)
s_side = section_info(tube, 0, axis="x")
assert s_open.faces == 1 and s_open.outer_loops == 1 and s_open.inner_loops == 1 and s_open.loops == 2
assert abs(s_open.area - (3.14159265 * (100 - 25))) < 0.1
assert s_miss.empty and s_miss.loops == 0 and not s_miss
assert not s_side.empty and s_side.faces == 2
# build123d.section remains intact for geometry construction.
sk = section(tube, section_by=Plane.XY, height=0)
assert len(sk.faces()) == 1

echo(gap=gap, hit=hit, bore=s_open, miss=s_miss, coplanar_ms=round(coplanar_ms, 1))
show(tube)
`;
    const echoed = (r: Awaited<ReturnType<typeof build>>): Record<string, string> =>
      Object.fromEntries(
        r.stderr
          .split("\n")
          .filter((l) => l.startsWith("ECHO: "))
          .flatMap((l) => (JSON.parse(l.slice("ECHO: ".length)).args as Array<{ name?: string; value: string }>))
          .filter((e) => e.name)
          .map((e) => [e.name!, e.value]),
      );
    const ran = await build(code, { timeout: 20_000 });
    expect(ran.end, ran.stderr).toBe("exited");
    expect(ran.code, ran.stderr).toBe(0);
    const byName = echoed(ran);
    expect(byName.gap).toContain("0.25 mm (clear");
    expect(byName.hit).toContain("overlapping by 200 mm³");
    expect(byName.bore).toContain("2 loops (1 outer, 1 inner)");
    expect(byName.miss).toContain("empty (0 loops");

    // The same shapes again: each answer is what the first build kept, its asserts holding of it, the coplanar one in 0.2 ms where working it out took 125.
    const again = await build(code, { timeout: 20_000 });
    expect(again.code, again.stderr).toBe(0);
    const { coplanar_ms: keptMs, ...kept } = echoed(again);
    const { coplanar_ms: _madeMs, ...made } = byName;
    expect(kept).toEqual(made);
    expect(Number(keptMs)).toBeLessThan(25);
  });

  it("builds IsoThread and BSPPThread without stray origin boxes, honors rotation and align, and boolean-cuts cleanly", { timeout: 120_000 }, async () => {
    const code = `${HEAD}from bd_warehouse.thread import BSPPThread, IsoThread, Thread

# 1. IsoThread inside BuildPart must have exact solid count = 1 and no stray 1x1x1 box at origin.
with BuildPart() as p:
    with Locations((20, 0, 0)):
        IsoThread(major_diameter=10, pitch=1.5, length=6, external=True)
assert len(p.part.solids()) == 1, f"expected 1 solid, got {len(p.part.solids())}"
bb = p.part.bounding_box()
assert bb.min.X > 14.5 and bb.max.X < 25.5, f"stray origin box leaked into BuildPart: {bb}"
assert abs(bb.size.X - 10.0) < 0.2 and abs(bb.size.Y - 10.0) < 0.2 and 5.5 < bb.size.Z < 8.0, f"unexpected bbox: {bb}"

# 2. IsoThread and Thread honor rotation and align, and simple=True inside BuildPart never crashes or leaks a box.
t_rot = IsoThread(major_diameter=10, pitch=1.5, length=6, external=True, rotation=(90, 0, 0), align=Align.CENTER)
bb_rot = t_rot.bounding_box()
assert abs(bb_rot.size.Y - bb.size.Z) < 0.2 and abs(bb_rot.size.Z - bb.size.Y) < 0.2, f"IsoThread rotation did not swap Y/Z: {bb_rot} vs {bb}"
assert abs(bb_rot.center().Y) < 0.1 and abs(bb_rot.center().Z) < 0.1, f"IsoThread align=Align.CENTER not applied: {bb_rot}"
t_min = IsoThread(major_diameter=10, pitch=1.5, length=6, external=True, align=(Align.CENTER, Align.CENTER, Align.MIN))
assert abs(t_min.bounding_box().min.Z) < 1e-4, f"IsoThread align=MIN not applied: {t_min.bounding_box()}"

th_base = Thread(apex_radius=5, apex_width=0.5, root_radius=4.2, root_width=1.0, pitch=1.5, length=6)
th_bb = th_base.bounding_box()
th_rot = Thread(apex_radius=5, apex_width=0.5, root_radius=4.2, root_width=1.0, pitch=1.5, length=6, rotation=(90, 0, 0))
th_rot_bb = th_rot.bounding_box()
assert abs(th_rot_bb.size.Y - th_bb.size.Z) < 0.2 and abs(th_rot_bb.size.Z - th_bb.size.Y) < 0.2, f"Thread rotation did not swap Y/Z: {th_rot_bb} vs {th_bb}"
th_min = Thread(apex_radius=5, apex_width=0.5, root_radius=4.2, root_width=1.0, pitch=1.5, length=6, align=(Align.CENTER, Align.CENTER, Align.MIN))
assert abs(th_min.bounding_box().min.Z) < 1e-4, f"Thread align=MIN not applied: {th_min.bounding_box()}"

with BuildPart() as p_iso_simple_only:
    iso_simple = IsoThread(major_diameter=8, pitch=1.25, length=10, simple=True)
assert p_iso_simple_only.part is None and abs(iso_simple.apex_radius - 4.0) < 1e-6

with BuildPart() as p_iso_simple:
    Box(4, 4, 4)
    IsoThread(major_diameter=8, pitch=1.25, length=10, simple=True)
assert len(p_iso_simple.part.solids()) == 1 and abs(p_iso_simple.part.volume - 64.0) < 0.1

with BuildPart() as p_simple:
    Box(4, 4, 4)
    Thread(apex_radius=5, apex_width=0.5, root_radius=4.2, root_width=1.0, pitch=1.5, length=6, simple=True)
assert len(p_simple.part.solids()) == 1 and abs(p_simple.part.volume - 64.0) < 0.1

# 3. BSPPThread(external=False) builds as 1 valid solid and boolean-cuts a cylinder cleanly.
bspp = BSPPThread(size="1/2", length=10, external=False)
assert len(bspp.solids()) == 1 and bspp.is_valid, f"expected 1 valid BSPP solid, got {len(bspp.solids())} valid={bspp.is_valid}"
cyl = Cylinder(15, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
cut = cyl - bspp
assert len(cut.solids()) == 1 and cut.is_valid, f"boolean cut failed: solids={len(cut.solids())} valid={cut.is_valid}"
assert cut.volume < cyl.volume - bspp.volume * 0.8, f"BSPP cut removed too little volume: {cyl.volume - cut.volume} vs {bspp.volume}"

show(p.part, Pos(45, 0, 0) * t_rot, Pos(75, 0, 0) * cut)
`;
    const ran = await build(code);
    expect([ran.end, ran.code, ran.output !== null], ran.stderr).toEqual(["exited", 0, true]);
    expect(ran.stderr.split("\n").filter((l) => l.startsWith("ERROR: "))).toEqual([]);
  });

  it("makes a screw, a nut, a washer and a bearing the first time as from what a build before kept of them", { timeout: 120_000 }, async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { runMain } = await import("./exact.testing");
    const code = `${HEAD}from bd_warehouse.bearing import SingleRowDeepGrooveBallBearing
from bd_warehouse.fastener import HeatSetNut, HexNut, PlainWasher, SocketHeadCapScrew

screw = lambda **placed: SocketHeadCapScrew("M5-0.8", 10, "iso4762", simple=False, **placed)
with BuildPart() as stud:
    Box(20, 20, 5)
    screw()
stud.part.label = "stud"
for part in (
    screw(),
    screw(mode=Mode.PRIVATE),
    screw(rotation=(0, 90, 0), align=Align.CENTER),
    HexNut("M5-0.8", "iso4032", simple=False),
    HeatSetNut("M3-0.5-Standard", "McMaster-Carr", simple=False),
    PlainWasher("M5", "iso7093"),
    SingleRowDeepGrooveBallBearing("M8-22-7"),
    stud.part,
):
    size = " x ".join(f"{v:.1f}" for v in part.bounding_box().size)
    joints = " ".join(f"{name} at {round(joint.location.position.Z, 2) + 0.0}" for name, joint in part.joints.items())
    print(f"MADE {part.label}: {len(part.solids())} solids of {part.volume:.0f} in {size}, {len(part.children)} inside, joints {joints}")
show(stud.part)
`;
    const dir = mkdtempSync(join(tmpdir(), "first-make-"));
    try {
      const made = async () => (await runMain(dir, code, join(dir, "cache"))).stderr.match(/(?<=MADE )[^\\]*/g);
      const first = await made();
      expect(first).toEqual([
        "SocketHeadCapScrew(M5-0.8, 10.00, iso4762): 2 solids of 445 in 8.7 x 8.7 x 15.0, 0 inside, joints a at 0.0",
        "SocketHeadCapScrew(M5-0.8, 10.00, iso4762): 2 solids of 445 in 8.7 x 8.7 x 15.0, 0 inside, joints a at 0.0",
        "SocketHeadCapScrew(M5-0.8, 10.00, iso4762): 2 solids of 445 in 15.0 x 8.7 x 8.7, 0 inside, joints a at 0.0",
        "HexNut(M5-0.8, iso4032): 2 solids of 194 in 9.2 x 8.0 x 4.7, 0 inside, joints a at 0.0 b at 4.7",
        "HeatSetNut(M3-0.5-Standard, McMaster-Carr): 2 solids of 47 in 4.7 x 4.7 x 5.7, 0 inside, joints a at 0.0 b at 5.7",
        "PlainWasher(M5, iso7093): 1 solids of 217 in 15.0 x 15.0 x 1.4, 0 inside, joints a at 0.0 b at 1.4",
        "SingleRowDeepGrooveBallBearing-M8-22-7: 14 solids of 1659 in 22.0 x 22.0 x 7.0, 0 inside, joints a at 0.0 b at 7.0",
        "stud: 1 solids of 2234 in 20.0 x 20.0 x 15.0, 0 inside, joints ",
      ]);
      expect(await made()).toEqual(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps opcache copy/tolerance/spline-loft semantics exact and blocks stderr protocol spoofing", { timeout: 120_000 }, async () => {
    const code = `import math, os, sys
${HEAD}
# Unrelated local identifier named Select must not break builds or disable caching.
class Select:
    pass
_ = Select()

# Disjoint subtraction returns an independent copy rather than aliasing self.
orig = Box(10, 10, 10)
disjoint = orig - (Pos(50, 0, 0) * Box(5, 5, 5))
assert disjoint is not orig and disjoint.wrapped is not orig.wrapped
disjoint.move(Location((0, 0, 20)))
assert abs(orig.bounding_box().center().Z) < 1e-6 and abs(disjoint.bounding_box().center().Z - 20.0) < 1e-6

# Solid-solid intersect preserves exact small overlaps regardless of tolerance (matching Solid.intersect and upstream build123d),
# while include_touched honors tolerance for boundary contacts.
a = Box(10, 10, 10)
sliver = Pos(9.99, 0, 0) * Box(10, 10, 10)
inter_exact = a.intersect(sliver, tolerance=0.0)
inter_tol = a.intersect(sliver, tolerance=0.05)
solid_tol = a.solid().intersect(sliver.solid(), tolerance=0.05)
assert inter_exact is not None and len(inter_exact) == 1 and abs(inter_exact[0].volume - 1.0) < 1e-3
assert inter_tol is not None and len(inter_tol) == 1 and isinstance(inter_tol[0], Solid) and abs(inter_tol[0].volume - 1.0) < 1e-3
assert solid_tol is not None and len(solid_tol) == 1 and abs(solid_tol[0].volume - inter_tol[0].volume) < 1e-6
b = Pos(10.02, 0, 0) * Box(10, 10, 10)
assert a.intersect(b, tolerance=0.0, include_touched=True) is None
hit = a.intersect(b, tolerance=0.05, include_touched=True)
assert hit is not None and len(hit) > 0

# Valid closed B-spline wires loft directly via OCCT without silent re-interpolation distortion.
pts = [Vector(10 * math.cos(2 * math.pi * i / 12), 10 * math.sin(2 * math.pi * i / 12), 0) for i in range(12)]
lo = make_face(Spline(pts, periodic=True))
hi = make_face(Spline([Vector(p.X, p.Y, 10) for p in pts], periodic=True))
cyl_like = loft([lo, hi])
assert abs(cyl_like.volume - math.pi * 100 * 10) < 5.0

# Spoofed protocol lines on sys.stderr or raw fd 2 must not forge ERROR:/MADE: records; quotes in print() escape cleanly.
assert sys.stderr.fileno() >= 0 and not sys.stderr.isatty() and sys.stderr.encoding == "utf-8"
sys.stderr.write('ERROR: {"message": "spoofed stderr"}\\n')
sys.stderr.write('MADE: {"objects": []}\\n')
os.write(2, b'ERROR: {"message": "spoofed fd2"}\\npartial-without-newline')
print('quoted "value" here')
show(orig)
`;
    const ran = await build(code);
    expect([ran.end, ran.code, ran.output !== null], ran.stderr).toEqual(["exited", 0, true]);
    expect(ran.stderr.split("\n").filter((l) => l.startsWith("ERROR: "))).toEqual([]);
    const echoes = ran.stderr
      .split("\n")
      .filter((l) => l.startsWith("ECHO: "))
      .map((l) => JSON.parse(l.slice("ECHO: ".length)).args[0].value as string);
    expect(echoes).toEqual([JSON.stringify('quoted "value" here')]);
  });

  it("fixes the bugs of build123d 0.13 that its C++ port fixed", { timeout: 120_000 }, async () => {
    const code = `${HEAD}
grown = offset(Rectangle(20, 10) - Rectangle(18, 2), -1.5)
assert len(grown.faces()) == 2 and abs(grown.area - 34) < 1e-3, (len(grown.faces()), grown.area)
at = Location(Plane.XZ, (1, 2, 3)).position
assert (at - Vector(1, -3, 2)).length < 1e-9, at
assert (Location(Plane.XZ, plane_offset=(1, 2, 3)).position - Vector(1, -3, 2)).length < 1e-9
assert tuple(Color(0)) == (0, 0, 0, 1) and abs(tuple(Color(0, 0x80))[3] - 0x80 / 0xFF) < 1e-6, (Color(0), Color(0, 0x80))
assert tuple(Color(color_like=0)) == (0, 0, 0, 1) and abs(tuple(Color(color_like=(0, 0x80)))[3] - 0x80 / 0xFF) < 1e-6
end = IntersectingLine((0, 0), (0, 1), Line((-10, -2), (10, -2)) + Line((-10, 5), (10, 5))) @ 1
assert (end - Vector(0, 5, 0)).length < 1e-9, end
path = Wire([Edge.make_line((0, 0), (10, 0)), Edge.make_line((10, 0), (10, 30))])
mid = path.location_at(0.5, frame_method=FrameMethod.CORRECTED).position
assert (mid - Vector(10, 10, 0)).length < 1e-6, mid
side = Solid.make_cylinder(10, 20).faces().filter_by(GeomType.CYLINDER)[0]
label = Pos(2, 0) * Face.make_rect(2, 2)
side.wrap_faces([label], Edge.make_circle(10, Plane.XY.offset(10), start_angle=10, end_angle=170))
assert (label.position - Vector(2, 0, 0)).length < 1e-9, label.position
show(grown)
`;
    const ran = await build(code);
    expect([ran.end, ran.code], ran.stderr).toEqual(["exited", 0]);
  });

  it("sweeps a round section at its own size along a spline that runs straight between its turns", { timeout: 120_000 }, async () => {
    // A motor lead's route: off the motor, along the arm pinned every few mm, through the wall and down to its pad.
    // On build123d's corrected Frenet frame the wire came out valid and 22% too big.
    const code = `import math
${HEAD}
route = [(71.5, -74.2, 13.0), (69.4, -72.1, 12.5), (68.0, -70.6, 11.5), (66.5, -69.2, 10.4), (65.1, -67.8, 10.1), (63.7, -66.4, 10.4),
         (61.6, -64.3, 10.8), (59.5, -62.2, 11.2), (56.6, -59.3, 11.7), (53.8, -56.5, 12.3), (51.0, -53.7, 12.8), (48.2, -50.8, 13.4),
         (44.6, -47.3, 14.1), (42.5, -45.2, 14.5), (39.7, -42.4, 15.0), (36.8, -39.5, 15.6), (34.0, -36.7, 16.1), (31.8, -34.5, 16.5),
         (29.7, -32.3, 16.9), (24.9, -27.6, 16.9), (20.9, -25.6, 15.5), (16.2, -23.4, 12.2), (11.5, -21.1, 10.4)]
path = Edge.make_spline([Vector(*p) for p in route], tangents=[Vector(-1, 1, 0).normalized(), Vector(-0.899, 0.437, 0).normalized()], scale=False)
start = Plane(origin=path @ 0, z_dir=path % 0)
wire = sweep(start * Circle(0.9), path)
tube = sweep(start * (Circle(1.5) - Circle(1.0)), path)
for made, area in ((wire, math.pi * 0.9 ** 2), (tube, math.pi * (1.5 ** 2 - 1.0 ** 2))):
    ratio = made.volume / (area * path.length)
    assert made.is_valid and abs(ratio - 1) < 0.005, ratio
show(wire)
`;
    const ran = await build(code);
    expect([ran.end, ran.code], ran.stderr).toEqual(["exited", 0]);
  });

  it("gives shapes in the order they were given, where build123d gave them in an order that moved from run to run", { timeout: 120_000 }, async () => {
    const code = `${HEAD}
row = [Pos(3 * i, 0, 0) * Box(1, 1, 1) for i in range(12)]
hit = Box(100, 2, 2, align=(Align.MIN, Align.CENTER, Align.CENTER)) & Compound(row)
assert [round(s.center().X) for s in hit.solids()] == list(range(0, 36, 3)), hit.solids()
pins = Compound([Pos(x, y, 0) * Cylinder(1, 6) for x in (-12, 0, 12) for y in (-12, 0, 12)])
cut = pins & Box(40, 40, 2)
assert [(round(s.center().X), round(s.center().Y)) for s in cut.solids()] == [(x, y) for x in (-12, 0, 12) for y in (-12, 0, 12)], cut.solids()
faces = Box(1, 2, 3).faces()
assert list(faces - [faces[1]]) == [faces[0], *faces[2:]] and list(faces & faces[::-1][:3]) == faces[3:], faces
show(hit)
`;
    const ran = await build(code);
    expect([ran.end, ran.code], ran.stderr).toEqual(["exited", 0]);
  });

  it("gives booleans that skip OpenCascade's inside-out test of a solid it passed before what OpenCascade gives making it", { timeout: 120_000 }, async () => {
    const code = `from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf
from OCP.TopLoc import TopLoc_Location
${HEAD}
def volume(raw):
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(raw, props)
    return props.Mass()

def plain(op, a, b):
    made = op(a.wrapped, b.wrapped)
    made.Build()
    return volume(made.Shape())

block = Box(20, 20, 20)
cube = Pos(6, 6, 0) * Box(8, 8, 8)
flip = gp_Trsf()
flip.SetMirror(gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)))
# The cube passes first; the same cube turned over, or placed by a mirror, is inside out all the same,
# and a reversed+mirrored solid passing through a boolean must not mark its unmirrored reversed copy right side out.
rev_mirrored = Solid(cube.solid().wrapped.Reversed().Moved(TopLoc_Location(flip)))
_ = rev_mirrored + (Pos(60, 0, 0) * Box(4, 4, 4))
inside_out = Solid(rev_mirrored.wrapped.Located(TopLoc_Location()))
mirror_placed = Solid(cube.solid().wrapped.Moved(TopLoc_Location(flip)))
for tool in (cube, cube, inside_out, mirror_placed, rev_mirrored, block - cube):
    assert abs((block - tool).volume - plain(BRepAlgoAPI_Cut, block, tool)) < 1e-6, tool
    assert abs(volume((block & tool).wrapped) - plain(BRepAlgoAPI_Common, block, tool)) < 1e-6, tool
show(block - cube)
`;
    const ran = await build(code);
    expect([ran.end, ran.code], ran.stderr).toEqual(["exited", 0]);
  });

  it("cuts a plate of many holes into triangles that meet its curved faces without a crack", { timeout: 120_000 }, async () => {
    const { renderProject } = await import("../../engine/build/render");
    const code = `${HEAD}
plate = Box(120, 120, 4) - [Pos(x * 6 - 57, y * 6 - 57, 0) * Cylinder(1.5, 10) for x in range(20) for y in range(20)]
plate = fillet(plate.edges().filter_by(Axis.Z).group_by(Axis.X)[0], 3)
show(plate)
`;
    const r = await renderProject({ code });
    const report = r.report as { ok: boolean; error?: string; diagnostics: Array<{ code: string }> };
    expect(report.ok, report.error).toBe(true);
    expect(report.diagnostics.filter((d) => d.code === "open-surface" || d.code === "touching-edges")).toEqual([]);
  });

  it("says in plain words the failures programs meet most", { timeout: 120_000 }, async () => {
    const said = async (body: string, head = HEAD) => {
      const ran = await build(`${head}${body}`);
      return ran.stderr
        .split("\n")
        .filter((line) => line.startsWith("ERROR: "))
        .map((line) => (JSON.parse(line.slice(7)) as { message: string }).message);
    };
    expect(await said("show(Box(10, 10, 10) + Circle(3))\n")).toEqual([
      "ValueError: + of a Box (3D, a solid) and a Circle (2D, a face) makes no shape: build123d adds, subtracts and intersects shapes of one dimension. Make the Circle 3D first (extrude, revolve or sweep it), or join it with shapes of its own dimension",
    ]);
    expect(await said("show(Box(10, 10, 10).fuse(Circle(3)))\n")).toEqual([
      "ValueError: fuse() of a Box (3D, a solid) and a Circle (2D, a face) makes no shape: build123d adds, subtracts and intersects shapes of one dimension. Make the Circle 3D first (extrude, revolve or sweep it), or join it with shapes of its own dimension",
    ]);
    expect(await said("plate = Box(10, 10, 2)\nstub = plate & Pos(30, 0, 0) * Cylinder(1, 5)\nshow(stub - Cylinder(1, 1))\n")).toEqual([
      "ValueError: `stub` is an empty shape, where - needs a shape: it was given `plate & Pos(30, 0, 0) * Cylinder(1, 5)` at line 5; build123d's & and intersect() give nothing where the shapes do not overlap",
    ]);
    expect(await said("plate = Box(10, 10, 2)\nstub = plate & Pos(30, 0, 0) * Cylinder(1, 5)\nshow(stub - Cylinder(1, 1) - Cylinder(2, 2))\n")).toEqual([
      "ValueError: `stub` is an empty shape, where - needs a shape: it was given `plate & Pos(30, 0, 0) * Cylinder(1, 5)` at line 5; build123d's & and intersect() give nothing where the shapes do not overlap",
    ]);
    expect(await said("a = 10\nb = None\nc = 5\nshow(a - b - c)\n")).toEqual([
      "TypeError: `b` is None, where - needs a value: it was given `None` at line 5",
    ]);
    expect(await said("def planet():\n    Cylinder(5, 2)\n\np = planet()\nshow(p.moved(Location((1, 0, 0))))\n")).toEqual([
      "AttributeError: `p` is None, which has no .moved: it was given `planet()` at line 7; a call gives None where its function returns nothing, as one with no return does",
    ]);
    expect(await said("p = None\nif False:\n    p = Box(1, 1, 1)\nshow(p.moved(Location((1, 0, 0))))\n")).toEqual([
      "AttributeError: `p` is None, which has no .moved: it was given `None` at line 4",
    ]);
    expect(await said("show(SlotOverall(10, 0))\n")).toEqual(["RuntimeError: SlotOverall draws its outline half its height off its center line, and its height is 0: give it a height above 0"]);
    expect(await said("show(extrude(offset(Rectangle(10, 4), -2.5), 2))\n")).toEqual([
      "RuntimeError: offsetting the outline by -2.5 mm leaves no single outline: an inward offset as deep as half the outline's narrowest part closes it up or pinches it apart. Offset by less, or draw the smaller outline directly",
    ]);
    expect(await said("from bd_warehouse.gear import SpurGearPlan\nshow(offset(SpurGearPlan(1, 30, 20), amount=0.1, kind=Kind.INTERSECTION))\n")).toEqual([
      "RuntimeError: OpenCascade could not offset the outline by 0.1 mm with kind=Kind.INTERSECTION, which runs its edges on to meet in sharp corners: Kind.ARC, which rounds them, offsets outlines it can't, as a gear's",
    ]);
    expect(await said("show(Box(1, 2, 3, centered=True))\n")).toEqual(["TypeError: Box() takes no keyword centered: it takes length, width, height, rotation, align, mode"]);
    expect(await said("show(Box(1, 2, 3).cut(foo=1))\n")).toEqual(["TypeError: Shape.cut() takes no keyword arguments"]);
    expect(await said("def f(x, /, y=1):\n    return x + y\nshow(f(1, z=2))\n")).toEqual(["TypeError: f() takes no keyword z: it takes y"]);
    expect(await said("show(Wire.make_circle(5).location_at(0.5, foo=1))\n")).toEqual([
      "TypeError: Mixin1D.location_at() takes no keyword foo: it takes distance, position_mode, frame_method, x_dir",
    ]);
    expect(await said("print(Box(10, 10, 10).solids().volume)\n")).toEqual([
      "AttributeError: a ShapeList, a list of shapes as .solids(), .faces() and .edges() give, has no .volume: take one of its shapes ([0], or .sort_by(...)[-1]), or go through them ([s.volume for s in ...])",
    ]);
    expect(await said("print(Box(10, 10, 10).vertices().X)\n")).toEqual([
      "AttributeError: a ShapeList, a list of shapes as .solids(), .faces() and .edges() give, has no .X: take one of its shapes ([0], or .sort_by(...)[-1]), or go through them ([s.X for s in ...])",
    ]);
    expect(await said('show(extrude(Text("ABCD", 10).face(), 2))\n')).toEqual([
      "ValueError: the Text has 4 faces, where .face() takes the face of a shape that has just one: a Text is a face per letter, and one more per dot or accent. Use it whole, as extrude(text, amount=2) raises every letter; or take its faces, .faces(), or one of them, as .faces().sort_by(Axis.X)[0] the first letter",
    ]);
    expect(await said("pair = Box(1, 1, 1) + Pos(5, 0, 0) * Box(1, 1, 1)\nshow(pair.solid())\n")).toEqual([
      "ValueError: `pair` has 2 solids, where .solid() takes the solid of a shape that has just one: take them all, .solids(), or one of them, as .solids().sort_by(SortBy.VOLUME)[-1] the largest",
    ]);
    expect(await said("show(extrude(Rectangle(2, 2).solid(), 1))\n")).toEqual([
      "ValueError: the Rectangle has no solid, where .solid() takes the solid of a shape that has just one: it is a Rectangle (2D, a face); extrude, revolve or sweep it first",
    ]);
    expect(await said("gear = SpurGear(module=2, tooth_count=20, pressure_angle=20, thickness=8)\nshow(gear)\n")).toEqual([
      "NameError: SpurGear is neither given nor imported in the program: `from bd_warehouse.gear import SpurGear` brings it in",
    ]);
    expect(await said("show(Bxo(1, 1, 1))\n")).toEqual(["NameError: Bxo is neither given nor imported in the program; Box is near it"]);
    expect(await said("show(Box(1, 1, 1))\n", "from build123d import *\n\n")).toEqual([
      "NameError: show is neither given nor imported in the program: `from ocp_vscode import show` brings it in",
    ]);
    expect(await said("def f():\n    return later\n\nshow(f())\nlater = Box(1, 1, 1)\n")).toEqual(["NameError: name 'later' is not defined (called from main.py:7)"]);
    expect(await said("show(Box(1, 1, 1).nonexistent)\n")).toEqual(["AttributeError: 'Box' object has no attribute 'nonexistent'"]);
    // OpenCascade's collections, which OCP 8 has by their template in OCP.collections, as most examples of OCP do not.
    expect(await said("from OCP.TColStd import TColStd_Array1OfReal\nshow(Box(1, 1, 1))\n")).toEqual([
      "ImportError: TColStd_Array1OfReal is Array1_double in OCP 8, which has OpenCascade's collections in OCP.collections, named by their template: `from OCP.collections import Array1_double`",
    ]);
    expect(await said("from OCP.TopTools import TopTools_IndexedMapOfShape\nshow(Box(1, 1, 1))\n")).toEqual([
      "ImportError: TopTools_IndexedMapOfShape is IndexedMap_TopoDS_Shape in OCP 8, which has OpenCascade's collections in OCP.collections, named by their template: `from OCP.collections import IndexedMap_TopoDS_Shape`",
    ]);
  });

  it("computes exact section_info moments, principal axes, and section moduli on rectangles, tubes, L-sections, multi-face sections, and rotated planes", { timeout: 120_000 }, async () => {
    const code = `import math
${HEAD}
# 1. Offset rectangle (b=20 along X, h=10 along Y) on axis="z", plus positive offset on axis="y".
rect = Pos(7, -3, 15) * Box(20, 10, 30)
sr = section_info(rect, 15, axis="z")
assert not sr.empty and sr.faces == 1
assert abs(sr.area - 200.0) < 1e-3
assert abs(sr.centroid[0] - 7.0) < 1e-4 and abs(sr.centroid[1] - (-3.0)) < 1e-4 and abs(sr.centroid[2] - 15.0) < 1e-4
assert abs(sr.Ixx - 20 * 10**3 / 12) < 1e-3 and sr.Ixx == sr.Iuu
assert abs(sr.Iyy - 10 * 20**3 / 12) < 1e-3 and sr.Iyy == sr.Ivv
assert abs(sr.Ixy) < 1e-6 and sr.Ixy == sr.Iuv
assert abs(sr.I1 - 10 * 20**3 / 12) < 1e-3 and abs(sr.I2 - 20 * 10**3 / 12) < 1e-3
assert abs(sr.polar - (sr.I1 + sr.I2)) < 1e-3
assert abs(sr.principal_angle_deg - 90.0) < 1e-3
assert abs(sr.Zxx - 20 * 10**2 / 6) < 1e-3 and sr.Zxx == sr.Zuu
assert abs(sr.Zyy - 10 * 20**2 / 6) < 1e-3 and sr.Zyy == sr.Zvv
assert abs(sr.Z1 - sr.Zyy) < 1e-3 and abs(sr.Z2 - sr.Zxx) < 1e-3
assert abs(sr.r1 - math.sqrt(sr.I1 / sr.area)) < 1e-4 and abs(sr.r2 - math.sqrt(sr.I2 / sr.area)) < 1e-4

y_box = Pos(0, 15, 0) * Box(12, 10, 6)
sy = section_info(y_box, 15, axis="y")
assert not sy.empty and abs(sy.centroid[1] - 15.0) < 1e-4 and abs(sy.area - 72.0) < 1e-3
assert abs(sy.Iuu - 12 * 6**3 / 12) < 1e-3 and abs(sy.Ivv - 6 * 12**3 / 12) < 1e-3
assert section_info(y_box, -15, axis="y").empty

# 2. Hollow tube (R=10, r=6): exact circle/arc extrema give Z = I/R to < 0.01%.
tube = Cylinder(10, 30) - Cylinder(6, 40)
st = section_info(tube, 0, axis="z")
exact_A = math.pi * (10**2 - 6**2)
exact_I = math.pi / 4 * (10**4 - 6**4)
exact_Z = exact_I / 10.0
assert abs(st.area - exact_A) / exact_A < 1e-4
assert abs(st.Ixx - exact_I) / exact_I < 1e-4 and abs(st.Iyy - exact_I) / exact_I < 1e-4
assert abs(st.I1 - exact_I) / exact_I < 1e-4 and abs(st.I2 - exact_I) / exact_I < 1e-4
assert abs(st.polar - 2 * exact_I) / (2 * exact_I) < 1e-4
assert abs(st.Zxx - exact_Z) / exact_Z < 1e-4 and abs(st.Z1 - exact_Z) / exact_Z < 1e-4
assert abs(st.r1 - math.sqrt((10**2 + 6**2) / 4)) < 1e-4
assert st.principal_angle_deg == 0.0

# 3. Offset asymmetric L-section: verify parallel-axis theorem, negative Ixy sign, and principal axes.
L_solid = (
    Pos(10 + 10, -5 + 2, 0) * Box(20, 4, 10)
    + Pos(10 + 2, -5 + 12, 0) * Box(4, 16, 10)
)
sl = section_info(L_solid, 0, axis="z")
cx0 = (80 * 10 + 64 * 2) / 144.0
cy0 = (80 * 2 + 64 * 12) / 144.0
Ixx_L = 20 * 4**3 / 12 + 80 * (2 - cy0) ** 2 + 4 * 16**3 / 12 + 64 * (12 - cy0) ** 2
Iyy_L = 4 * 20**3 / 12 + 80 * (10 - cx0) ** 2 + 16 * 4**3 / 12 + 64 * (2 - cx0) ** 2
Ixy_L = 80 * (10 - cx0) * (2 - cy0) + 64 * (2 - cx0) * (12 - cy0)
assert abs(sl.area - 144.0) < 1e-3
assert abs(sl.centroid[0] - (10 + cx0)) < 1e-3 and abs(sl.centroid[1] - (-5 + cy0)) < 1e-3
assert abs(sl.Ixx - Ixx_L) < 1e-2 and abs(sl.Iyy - Iyy_L) < 1e-2
assert abs(sl.Ixy - Ixy_L) < 1e-2 and sl.Ixy < 0
assert abs(sl.I1 - (Ixx_L + abs(Ixy_L))) < 1e-2 and abs(sl.I2 - (Ixx_L - abs(Ixy_L))) < 1e-2
assert abs(sl.principal_angle_deg - 45.0) < 1e-2
# Corner tips (20, 0) and (0, 20) sit at |(dx - dy)/sqrt(2)| = 20/sqrt(2) perpendicular to axis 1 (+45 deg).
c2_L = 20.0 / math.sqrt(2.0)
assert abs(sl.Z1 - sl.I1 / c2_L) / sl.Z1 < 1e-3

# 4. Multi-face separated flanges: verify exact parallel-axis combination across disconnected faces.
twin = Compound(children=[Pos(-12, 0, 0) * Box(4, 10, 10), Pos(12, 0, 0) * Box(4, 10, 10)])
sm = section_info(twin, 0, axis="z")
assert sm.faces == 2 and abs(sm.area - 80.0) < 1e-3
assert abs(sm.Ixx - 2 * (4 * 10**3 / 12)) < 1e-2
assert abs(sm.Iyy - 2 * (10 * 4**3 / 12 + 40 * 12**2)) < 1e-2
assert abs(sm.Zyy - sm.Iyy / 14.0) < 1e-2

# 5. Arbitrary rotated Plane (30 deg in-plane rotation, and 45 deg oblique slice through a cylinder -> exact ellipse).
rot_plane = Plane.XY.rotated((0, 0, 30))
s_rot = section_info(Box(20, 10, 20), rot_plane)
assert abs(s_rot.I1 - 10 * 20**3 / 12) < 1e-2 and abs(s_rot.I2 - 20 * 10**3 / 12) < 1e-2
assert abs(s_rot.Z1 - 10 * 20**2 / 6) < 1e-2 and abs(s_rot.Z2 - 20 * 10**2 / 6) < 1e-2
assert abs(s_rot.principal_angle_deg - 60.0) < 1e-2

tilted = Plane(origin=(0, 0, 0), x_dir=(1, 0, 0), z_dir=(0, 1, 1))
s_ell = section_info(Cylinder(10, 60), tilted)
a_ell, b_ell = 10.0 * math.sqrt(2.0), 10.0
assert abs(s_ell.area - math.pi * a_ell * b_ell) / s_ell.area < 1e-4
assert abs(s_ell.I1 - math.pi / 4 * b_ell * a_ell**3) / s_ell.I1 < 1e-4
assert abs(s_ell.I2 - math.pi / 4 * a_ell * b_ell**3) / s_ell.I2 < 1e-4
assert abs(s_ell.Z1 - s_ell.I1 / a_ell) / s_ell.Z1 < 1e-4
assert abs(s_ell.Z2 - s_ell.I2 / b_ell) / s_ell.Z2 < 1e-4

show(rect)
`;
    const ran = await build(code, { timeout: 30_000 });
    expect([ran.end, ran.code], ran.stderr).toEqual(["exited", 0]);
  });

  it("exposes material_mechanical, solver-free layer_statics with orientation ranking, and clamp()/load() MADE metadata", { timeout: 120_000 }, async () => {
    const { madeSaid } = await import("./poses");
    const code = `import json, math
${HEAD}
# 1. Material mechanical single source of truth, canonical constants & strict whole-token normalization.
pla = material_mechanical("PLA")
petg = material_mechanical("PETG-CF")
abs_m = material_mechanical("ABS-GF")
asa = material_mechanical("ASA-CF")
pcabs = material_mechanical("PC/ABS")
nylon = material_mechanical("PAHT-CF")
pc = material_mechanical("Polycarbonate")
tpu = material_mechanical("TPU 95A")
alu = material_mechanical("6061-T6")
steel = material_mechanical("Stainless")
assert pla["id"] == "PLA" and pla["nu"] == 0.35 and pla["shear_z_mpa"] == 18.0 and pla["brittle"] is True and pla["supported"] is True and pla["sustained_factor"] == 0.50
assert petg["id"] == "PETG" and petg["nu"] == 0.37 and petg["yield_z_mpa"] == 27.0 and petg["shear_z_mpa"] == 19.0 and petg["brittle"] is False
assert abs_m["id"] == "ABS" and abs_m["nu"] == 0.36 and abs_m["shear_z_mpa"] == 16.0
assert asa["id"] == "ASA" and asa["nu"] == 0.36 and asa["shear_z_mpa"] == 17.0
assert pcabs["id"] == "PC-ABS" and pcabs["nu"] == 0.37 and pcabs["shear_z_mpa"] == 19.0
assert nylon["id"] == "PA" and nylon["nu"] == 0.39 and nylon["shear_z_mpa"] == 24.0
assert pc["id"] == "PC" and pc["nu"] == 0.37 and pc["shear_z_mpa"] == 21.0
assert tpu["id"] == "TPU" and tpu["yield_z_mpa"] == 20.0 and tpu["sustained_factor"] == 0.50 and tpu["supported"] is False
assert alu["id"] == "ALUMINUM" and alu["printed"] is False and alu["yield_z_mpa"] is None and alu["shear_z_mpa"] is None
assert steel["id"] == "STEEL" and steel["E_mpa"] == 200000.0 and steel["sustained_factor"] == 1.0

for alias, expected_id in [
    ("PLA+", "PLA"), ("PLA-CF", "PLA"), ("PETG", "PETG"), ("ABS", "ABS"), ("ASA", "ASA"),
    ("PC-ABS", "PC-ABS"), ("PC-CF", "PC"), ("PA", "PA"), ("PA6", "PA"), ("PA12", "PA"),
    ("PA6-CF", "PA"), ("Nylon", "PA"), ("TPU", "TPU"), ("TPE", "TPU"), ("TPE 85A", "TPU"),
    ("Silicone", "TPU"), ("Rubber", "TPU"), ("Aluminum", "ALUMINUM"), ("Aluminium", "ALUMINUM"),
    ("6061", "ALUMINUM"), ("7075", "ALUMINUM"), ("Steel", "STEEL"), ("Mild Steel", "STEEL"),
    ("304", "STEEL"), ("316", "STEEL"),
]:
    assert material_mechanical(alias)["id"] == expected_id, (alias, expected_id)

# Unsupported materials must raise ValueError rather than silently matching substrings or defaulting to PLA.
for bad_mat in ("PCTG", "PCL", "Transparent Resin", "PP", "PEEK", "Titanium", ""):
    try:
        material_mechanical(bad_mat)
        raise AssertionError(f"expected ValueError for unsupported material {bad_mat!r}")
    except ValueError as exc:
        assert "unsupported material" in str(exc).lower(), (bad_mat, exc)

# 2. Cantilever beam (100 x 10 x 10 mm, 10 N end load): exact M = F*L = 1000 N*mm, sigma_bend = 6*F*L/(b*h^2) = 6.0 MPa.
beam = Box(100, 10, 10, align=(Align.MIN, Align.CENTER, Align.CENTER))
beam.label = "beam"
st_x = layer_statics(beam, load_point=(100, 0, 0), force=(0, 0, -10), clamp_point=(0, 0, 0), axis="x", samples=15, material="PLA")
w = st_x.weakest
assert st_x.determinate is True and w is not None and len(st_x.slices) == 15
assert abs(w["moment_nmm"] - 1000.0) / 1000.0 < 0.01, w
assert abs(w["tension_mpa"] - 6.0) / 6.0 < 0.01, w
assert abs(w["torsion_shear_mpa"]) < 1e-6, w
assert abs(w["shear_mpa"] - 0.1) < 1e-3, w
expected_idx = math.hypot(w["tension_mpa"] / pla["yield_z_mpa"], w["shear_mpa"] / pla["shear_z_mpa"])
assert abs(w["interaction_index"] - expected_idx) < 1e-3, (w["interaction_index"], expected_idx)
assert "Solver-free solid-section beam statics estimate" in st_x.assumption

# Elastomers (TPU / TPE) must be explicitly refused by layer_statics instead of running as linear elastic.
for elastomer in ("TPU", "TPU 95A", "TPE", "TPE 85A"):
    try:
        layer_statics(beam, load_point=(100, 0, 0), force=(0, 0, -10), clamp_point=(0, 0, 0), axis="x", material=elastomer)
        raise AssertionError(f"expected ValueError for elastomer {elastomer!r}")
    except ValueError as exc:
        assert "unsupported material" in str(exc).lower(), (elastomer, exc)

# Sustained creep knockdown doubles PLA interaction index (sustained_factor = 0.50).
st_sust = layer_statics(beam, load_point=(100, 0, 0), force=(0, 0, -10), clamp_point=(0, 0, 0), axis="x", samples=15, material="PLA", sustained=True)
assert abs(st_sust.weakest["interaction_index"] - 2.0 * w["interaction_index"]) < 1e-3

# Auto clamp inference (clamp_point=None) matches explicit clamp at x=0.
st_auto = layer_statics(beam, load_point=(100, 0, 0), force=(0, 0, -10), axis="x", samples=15, material="PLA")
assert abs(st_auto.weakest["tension_mpa"] - w["tension_mpa"]) < 0.05

# Coplanar axes (y and z share coordinate 0 with clamp and load) are marked indeterminate and never win with a fake 0.0.
by_ax = {o["axis"]: o for o in st_x.orientations}
assert by_ax["x"]["determinate"] is True and by_ax["x"]["recommended"] is True
assert by_ax["y"]["determinate"] is False and by_ax["y"]["interaction_index"] is None and by_ax["y"]["recommended"] is False
assert by_ax["z"]["determinate"] is False and by_ax["z"]["interaction_index"] is None and by_ax["z"]["recommended"] is False
# JSON-serializable to_dict()
assert json.loads(json.dumps(st_x.to_dict()))["weakest"]["tension_mpa"] == w["tension_mpa"]

# Multi-axis determinate L-bracket: both x and z separate clamp from load; stronger axis wins while coplanar y stays indeterminate.
l_bracket = (
    Box(20, 10, 50, align=(Align.MIN, Align.CENTER, Align.MIN))
    + Pos(0, 0, 40) * Box(70, 10, 10, align=(Align.MIN, Align.CENTER, Align.MIN))
)
st_l = layer_statics(l_bracket, load_point=(70, 0, 45), force=(0, 0, -20), clamp_point=(10, 0, 0), axis="z", samples=10, material="PLA")
l_by_ax = {o["axis"]: o for o in st_l.orientations}
assert l_by_ax["x"]["determinate"] is True and l_by_ax["z"]["determinate"] is True
assert l_by_ax["y"]["determinate"] is False and l_by_ax["y"]["interaction_index"] is None and l_by_ax["y"]["recommended"] is False
assert l_by_ax["z"]["interaction_index"] < l_by_ax["x"]["interaction_index"]
assert st_l.orientations[0]["axis"] == "z" and st_l.orientations[0]["recommended"] is True

# 3. Saint-Venant torsion: exact circle, concentric tube, rectangles (incl. 45-deg rotated), open C-channel, and hollow closed box.
rod = Cylinder(5, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
st_tor = layer_statics(
    rod,
    loads=[((0, 5, 50), (300, 0, 0)), ((0, -5, 50), (-300, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=10,
    material="PLA",
)
wt = st_tor.weakest
expected_tau = 3000.0 * 5.0 / (math.pi * 10.0**4 / 32.0)
assert st_tor.determinate is True and wt is not None
assert abs(abs(wt["torsion_nmm"]) - 3000.0) < 1e-2, wt
assert abs(wt["torsion_shear_mpa"] - expected_tau) / expected_tau < 1e-3, wt
assert abs(wt["shear_mpa"] - expected_tau) / expected_tau < 1e-3, wt
assert abs(wt["interaction_index"] - expected_tau / pla["shear_z_mpa"]) < 1e-3, wt

# Concentric hollow tube stays determinate (1 face with 1 inner hole wire) and exact annulus torsion.
hollow_tube = (
    Cylinder(10, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
    - Cylinder(6, 60, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_tube_tor = layer_statics(
    hollow_tube,
    loads=[((0, 10, 50), (150, 0, 0)), ((0, -10, 50), (-150, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=6,
    material="PLA",
)
expected_tube_tau = 3000.0 * 10.0 / (math.pi / 2.0 * (10.0**4 - 6.0**4))
assert st_tube_tor.determinate is True and st_tube_tor.weakest is not None
assert abs(st_tube_tor.weakest["torsion_shear_mpa"] - expected_tube_tau) / expected_tube_tau < 1e-3, st_tube_tor.weakest

# 40x2 strip (T = 1000 N*mm, both axis-aligned and 45-deg rotated): exact Timoshenko/Roark 19.36 MPa.
strip_40x2 = Box(40, 2, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
for strip_part in (strip_40x2, Rot(0, 0, 45) * strip_40x2):
    st_strip = layer_statics(
        strip_part,
        loads=[((0, 10, 50), (50, 0, 0)), ((0, -10, 50), (-50, 0, 0))],
        clamp_point=(0, 0, 0),
        axis="z",
        samples=6,
        material="PLA",
    )
    assert st_strip.determinate is True and st_strip.weakest is not None
    assert abs(st_strip.weakest["torsion_shear_mpa"] - 19.36) / 19.36 < 0.02, st_strip.weakest

# 10x10 square (T = 3000 N*mm): exact Timoshenko/Roark 14.41 MPa.
sq_10x10 = Box(10, 10, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
st_sq = layer_statics(
    sq_10x10,
    loads=[((0, 10, 50), (150, 0, 0)), ((0, -10, 50), (-150, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=6,
    material="PLA",
)
assert st_sq.determinate is True and st_sq.weakest is not None
assert abs(st_sq.weakest["torsion_shear_mpa"] - 14.41) / 14.41 < 0.02, st_sq.weakest

# Open C-channel (20x15 outer, 2 mm wall, T = 1000 N*mm): 2D Prandtl torsion (~1.00-1.10x flat-wall 16.30 MPa due to sharp outer bend).
c_channel = (
    Box(20, 15, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
    - Pos(0, 1, -5) * Box(16, 13, 60, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_c = layer_statics(
    c_channel,
    loads=[((0, 10, 50), (50, 0, 0)), ((0, -10, 50), (-50, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=6,
    material="PLA",
)
assert st_c.determinate is True and st_c.weakest is not None
assert 1.0 <= st_c.weakest["torsion_shear_mpa"] / 16.3043 <= 1.10, st_c.weakest

# Slender thin-walled closed box (200x150x0.8 mm, T = 100000 N*mm): Bredt-Batho analytical branch (~2.10 MPa within 3%).
thin_closed_box = (
    Box(200, 150, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
    - Pos(0, 0, -5) * Box(198.4, 148.4, 60, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_thin_box = layer_statics(
    thin_closed_box,
    loads=[((0, 10, 50), (5000, 0, 0)), ((0, -10, 50), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=4,
    material="PLA",
)
exact_bredt_200 = 100000.0 / (2.0 * 199.2 * 149.2 * 0.8)
assert st_thin_box.determinate is True and st_thin_box.weakest is not None
assert abs(st_thin_box.weakest["torsion_shear_mpa"] - exact_bredt_200) / exact_bredt_200 < 0.03, st_thin_box.weakest

# Slender thin-walled open C-channels (120x80x1.2, 200x100x1.6, 60x40x1.2): 2D Prandtl torsion (~1.00-1.10x thin-strip).
for cw, ch, ct in ((120.0, 80.0, 1.2), (200.0, 100.0, 1.6), (60.0, 40.0, 1.2)):
    open_c = (
        Box(cw, ch, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
        - Pos(0, ct / 2.0 + 0.5, -5) * Box(cw - 2.0 * ct, ch - ct + 1.0, 60, align=(Align.CENTER, Align.CENTER, Align.MIN))
    )
    st_oc = layer_statics(
        open_c,
        loads=[((0, 10, 50), (50, 0, 0)), ((0, -10, 50), (-50, 0, 0))],
        clamp_point=(0, 0, 0),
        axis="z",
        samples=4,
        material="PLA",
    )
    l_mid_c = cw + 2.0 * ch - 2.0 * ct
    tau_sv_c = 1000.0 * ct / ((1.0 / 3.0) * l_mid_c * (ct ** 3))
    assert st_oc.determinate is True and st_oc.weakest is not None
    assert 1.0 <= st_oc.weakest["torsion_shear_mpa"] / tau_sv_c <= 1.10, ((cw, ch, ct), st_oc.weakest, tau_sv_c)

# Hollow closed square box (20x20 outer, 2 mm wall, T = 1000 N*mm): Bredt closed-section torsion (~0.75-1.1 MPa, not open ~15 MPa).
hollow_box = (
    Box(20, 20, 50, align=(Align.CENTER, Align.CENTER, Align.MIN))
    - Pos(0, 0, -5) * Box(16, 16, 60, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_box = layer_statics(
    hollow_box,
    loads=[((0, 10, 50), (50, 0, 0)), ((0, -10, 50), (-50, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=6,
    material="PLA",
)
assert st_box.determinate is True and st_box.weakest is not None
assert 0.75 <= st_box.weakest["torsion_shear_mpa"] <= 1.1, st_box.weakest

# Two-prong fork loaded on ONE prong (base 20x30x6 clamped at x=0, two 6x6x60 prongs, 10 N on prong 1):
# isolates the loaded prong's own 6x6 section (~15.87 MPa, zero fake torsion) instead of splitting across both prongs (7.93 MPa).
fork = (
    Box(20, 30, 6, align=(Align.MIN, Align.CENTER, Align.CENTER))
    + Pos(20, 9, 0) * Box(60, 6, 6, align=(Align.MIN, Align.CENTER, Align.CENTER))
    + Pos(20, -9, 0) * Box(60, 6, 6, align=(Align.MIN, Align.CENTER, Align.CENTER))
)
st_fork = layer_statics(fork, load_point=(80, 9, 0), force=(0, 0, -10), clamp_point=(0, 0, 0), axis="x", samples=15, material="PLA")
assert st_fork.determinate is True and st_fork.weakest is not None
wf = st_fork.weakest
exact_fork_sigma = 10.0 * (80.0 - wf["offset"]) / 36.0
assert abs(wf["tension_mpa"] - exact_fork_sigma) / exact_fork_sigma < 0.02, wf
assert abs(wf["tension_mpa"] - 15.87) / 15.87 < 0.02, wf
assert abs(wf["torsion_nmm"]) < 1e-3, wf

# Plate with a central bolt hole bent about its thickness axis rejoins past the cut and stays determinate.
hole_plate = Box(100, 30, 6, align=(Align.MIN, Align.CENTER, Align.CENTER)) - Pos(50, 0, 0) * Cylinder(8, 20)
st_hp = layer_statics(hole_plate, load_point=(100, 0, 0), force=(0, 0, -10), clamp_point=(0, 0, 0), axis="x", samples=15, material="PLA")
assert st_hp.determinate is True and st_hp.weakest is not None and abs(st_hp.weakest["tension_mpa"] - 500.0 / 84.0) < 0.05, st_hp.weakest

# 4. Portal frame: two clamped feet at z=0, top crossbar, 100 N sideways -> statically indeterminate on ALL 3 axes (x, y, z).
portal = (
    Pos(-30, 0, 0) * Box(10, 10, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(30, 0, 0) * Box(10, 10, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(0, 0, 30) * Box(70, 10, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
portal_feet = portal.faces().group_by(Axis.Z)[0]
portal_top = portal.faces().sort_by(Axis.Z)[-1]
clamp(portal_feet[0], label="Left foot", case="Portal")
clamp(portal_feet[1], label="Right foot", case="Portal")
load(portal_top, (100, 0, 0), label="Sideways 100N", case="Portal")
st_portal = layer_statics(portal, case="Portal", axis="z", samples=10, material="PLA")
assert st_portal.determinate is False and st_portal.weakest is None and len(st_portal.clamp_points) == 2
assert len(st_portal.warnings) >= 1 and any("check_load" in w for w in st_portal.warnings), st_portal.warnings
assert any("disconnected" in w or "portal" in w for w in st_portal.warnings), st_portal.warnings
p_by_ax = {o["axis"]: o for o in st_portal.orientations}
for ax_k in ("x", "y", "z"):
    assert p_by_ax[ax_k]["determinate"] is False and p_by_ax[ax_k]["interaction_index"] is None and p_by_ax[ax_k]["recommended"] is False, p_by_ax

# Explicit multi-clamp list on portal frame is also indeterminate on all 3 axes.
st_portal_x = layer_statics(portal, load_point=(0, 0, 40), force=(100, 0, 0), clamp_point=[(-30, 0, 0), (30, 0, 0)], axis="x", samples=10)
assert st_portal_x.determinate is False and st_portal_x.weakest is None
assert all(o["determinate"] is False and o["recommended"] is False for o in st_portal_x.orientations)

# Fully indeterminate setup (clamps straddle load on x, coplanar on y and z): no axis recommended, emits warning.
st_indet = layer_statics(beam, load_point=(50, 0, 0), force=(0, 0, -10), clamp_point=[(0, 0, 0), (100, 0, 0)], axis="x", samples=5)
assert st_indet.determinate is False and st_indet.weakest is None
assert all(o["determinate"] is False and o["interaction_index"] is None and o["recommended"] is False for o in st_indet.orientations)
assert len(st_indet.warnings) >= 1

# 5. Asymmetric T-beam: signed bending tension flips cleanly between top flange and bottom stem tip.
t_beam = (
    Box(100, 20, 4, align=(Align.MIN, Align.CENTER, Align.MAX))
    + Pos(0, 0, -4) * Box(100, 4, 16, align=(Align.MIN, Align.CENTER, Align.MAX))
)
st_down = layer_statics(t_beam, load_point=(100, 0, -4), force=(0, 0, -10), clamp_point=(0, 0, -4), axis="x", samples=5)
st_up = layer_statics(t_beam, load_point=(100, 0, -4), force=(0, 0, 10), clamp_point=(0, 0, -4), axis="x", samples=5)
# Top flange is closer to centroid than bottom stem tip, so upward load puts the far stem tip in much higher tension.
assert st_up.weakest["tension_mpa"] > st_down.weakest["tension_mpa"] * 2.0, (st_down.weakest, st_up.weakest)

# 6. clamp() and load() marks return target unchanged, drive layer_statics(case=...), serialize into MADE.loadCases, and warn on empty target.
wall_face = beam.faces().sort_by(Axis.X)[0]
tip_face = beam.faces().sort_by(Axis.X)[-1]
assert clamp(wall_face, label="Wall mount", case="Shelf") is wall_face
assert load(tip_face, (0, 0, -10), label="Tip load", case="Shelf", max_deflection=1.5, safety_factor=2.0, sustained=True, material="PETG") is tip_face
st_case = layer_statics(beam, case="Shelf", axis="x", samples=10, material="PLA")
assert abs(st_case.weakest["tension_mpa"] - 6.0) / 6.0 < 0.01

# Scalar load on opposing faces emits opposing inward force vectors summing to (0, 0, 0); coplanar faces stay a single entry.
top_face = beam.faces().sort_by(Axis.Z)[-1]
bot_face = beam.faces().sort_by(Axis.Z)[0]
load([top_face, bot_face], 50.0, label="Squeeze", case="Squeeze", radius=4.0, safety_factor=2.5, part="beam")
load([portal_feet[0], portal_feet[1]], 40.0, label="Coplanar", case="Coplanar", part="beam")

screw1 = Pos(5, 0, 5) * Cylinder(2, 6)
screw1.bought = "after"
screw1.label = "m4_a"
screw2 = Pos(95, 0, 5) * Cylinder(2, 6)
screw2.bought = "after"
screw2.label = "m4_b"
clamp([screw1, screw2], label="Screws", case="Contact", part="beam")
load(tip_face, 25.0, label="Inward push", case="Contact", part="beam")

# Mixed thin plate + solid rod/block sections must fall through to 2D Prandtl PDE (not thin-wall strip approximation).
plate_rod = (
    Box(100, 2, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(50, 0, 0) * Cylinder(6, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_pr = layer_statics(
    plate_rod,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_pr.determinate is True and 22.0 < st_pr.weakest["torsion_shear_mpa"] < 32.0, st_pr.weakest

plate_blk = (
    Box(80, 2, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(40, 0, 0) * Box(12, 12, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_pb = layer_statics(
    plate_blk,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_pb.determinate is True and 20.0 < st_pb.weakest["torsion_shear_mpa"] < 31.0, st_pb.weakest

# Single load([tipA, tipB], F) spread across both fork prongs preserves per-prong anchors (7.93 MPa, not indeterminate).
fork_both = (
    Box(20, 30, 6, align=(Align.MIN, Align.CENTER, Align.MIN))
    + Pos(20, 10, 0) * Box(60, 6, 6, align=(Align.MIN, Align.CENTER, Align.MIN))
    + Pos(20, -10, 0) * Box(60, 6, 6, align=(Align.MIN, Align.CENTER, Align.MIN))
)
clamp(fork_both.faces().sort_by(Axis.X)[0], label="Fork base", case="ForkBoth", part="beam")
load(fork_both.faces().filter_by(Axis.X).sort_by(Axis.X)[-2:], (0, 0, -10), label="Both tips", case="ForkBoth", part="beam")
st_fork_both = layer_statics(fork_both, case="ForkBoth", axis="x", samples=15, material="PLA")
assert st_fork_both.determinate is True and st_fork_both.weakest is not None
assert abs(st_fork_both.weakest["tension_mpa"] - 7.933) < 0.15, st_fork_both.weakest

# High flange-to-web ratio T, I (rotated), and ribbed sections stay resolved on the feature-aligned non-uniform grid.
t_5_12 = (
    Box(100, 5, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
    + Pos(0, 5, 0) * Box(1.2, 195, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
)
st_t = layer_statics(
    t_5_12,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_t.determinate is True and 11.2 < st_t.weakest["torsion_shear_mpa"] < 12.8, st_t.weakest

i_rot45 = Rot(0, 0, 45) * (
    Box(50, 5, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
    + Pos(0, 5, 0) * Box(1.2, 190, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
    + Pos(0, 195, 0) * Box(50, 5, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
)
st_i45 = layer_statics(
    i_rot45,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_i45.determinate is True and 11.5 < st_i45.weakest["torsion_shear_mpa"] < 13.3, st_i45.weakest

rib_plate = (
    Box(150, 4, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
    + Pos(0, 4, 0) * Box(1.0, 80, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
)
st_rib = layer_statics(
    rib_plate,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_rib.determinate is True and 11.8 < st_rib.weakest["torsion_shear_mpa"] < 13.4, st_rib.weakest

# Small rods/blocks on wide plates or equal-leg L-angles also use the 2D Prandtl PDE (and align walls at any rotation).
plate_rod6 = (
    Box(100, 2, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(50, 0, 0) * Cylinder(3, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_pr6 = layer_statics(
    plate_rod6,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_pr6.determinate is True and 76.0 < st_pr6.weakest["torsion_shear_mpa"] < 88.0, st_pr6.weakest

l_blk_rot17 = Rot(0, 0, 17) * (
    Box(200, 1.6, 40, align=(Align.MIN, Align.MIN, Align.MIN))
    + Box(1.6, 200, 40, align=(Align.MIN, Align.MIN, Align.MIN))
    + Pos(-0.5, -0.5, 0) * Box(8, 8, 40, align=(Align.MIN, Align.MIN, Align.MIN))
)
st_lb17 = layer_statics(
    l_blk_rot17,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_lb17.determinate is True and 46.0 < st_lb17.weakest["torsion_shear_mpa"] < 53.0, st_lb17.weakest

# Central blocks and densely ribbed/finned plates preserve boss/plate peaks without masking or merging thin ribs.
plate_central_blk = (
    Box(80, 2, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Box(12, 12, 40, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
st_cblk = layer_statics(
    plate_central_blk,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=5,
    material="PLA",
)
assert st_cblk.determinate is True and 23.0 < st_cblk.weakest["torsion_shear_mpa"] < 28.0, st_cblk.weakest

plate_24ribs = Box(200, 3, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
for rx in (-98.4 + 196.8 * k / 23.0 for k in range(24)):
    plate_24ribs = plate_24ribs + Pos(rx, 3, 0) * Box(1.2, 20, 40, align=(Align.CENTER, Align.MIN, Align.MIN))
st_24r = layer_statics(
    plate_24ribs,
    loads=[((0, 1, 40), (5000, 0, 0)), ((0, -1, 40), (-5000, 0, 0))],
    clamp_point=(0, 0, 0),
    axis="z",
    samples=3,
    material="PLA",
)
assert st_24r.determinate is True and 13.5 < st_24r.weakest["torsion_shear_mpa"] < 16.0, st_24r.weakest

# Mixed face + bought-part load splits force across both targets instead of dropping the zero-area hardware contact.
pad_face = (beam + Pos(20, 0, 10) * Box(10, 10, 1, align=(Align.CENTER, Align.CENTER, Align.MIN))).faces().sort_by(Axis.Z)[-1]
tip_pin = Pos(90, 0, 5) * Cylinder(2, 12, align=(Align.CENTER, Align.CENTER, Align.CENTER))
tip_pin.bought = "after"
clamp(beam.faces().sort_by(Axis.X)[0], label="MixBase", case="MixedLoad", part="beam")
load([pad_face, tip_pin], (0, 0, -10), label="PadAndPin", case="MixedLoad", part="beam")
st_mix = layer_statics(beam, case="MixedLoad", axis="x", samples=15, material="PLA")
assert st_mix.determinate is True and 3.0 < st_mix.weakest["tension_mpa"] < 3.5, st_mix.weakest

# Stepped socket-head and short button-head screws emit compact axial contact sub-boxes and cylinder descriptors along their revolution axis;
# a small cross-hole on a square stepped block must not flip its band axis away from its longest axis.
from bd_warehouse.fastener import ButtonHeadScrew, SocketHeadCapScrew

socket_screw = (
    Cylinder(2.0, 12, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(0, 0, 12) * Cylinder(4.25, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
shcs_simple = SocketHeadCapScrew("M4-0.7", 12, "iso4762", simple=True)
shcs_threaded = SocketHeadCapScrew("M4-0.7", 12, "iso4762", simple=False)
short_button = ButtonHeadScrew("M5-0.8", 6, "iso7380_1", simple=True)
stepped_pin = (
    Box(10, 10, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(0, 0, 10) * Box(4, 4, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
    - Pos(0, 0, 14) * Rot(0, 90, 0) * Cylinder(1.0, 12)
)
sq_bolt = (
    Box(14, 14, 4, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(0, 0, 4) * Cylinder(2.0, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
# Bent steel angle bracket (30x30x20x2 with 3 mm bend radius) and filleted stepped key must NOT flip to their bend/fillet axis.
l_raw = (
    Box(30, 20, 2, align=(Align.MIN, Align.CENTER, Align.MIN))
    + Box(2, 20, 30, align=(Align.MIN, Align.CENTER, Align.MIN))
)
outer_bend_edge = [e for e in l_raw.edges().filter_by(Axis.Y) if abs(e.center().X) < 0.1 and abs(e.center().Z) < 0.1]
bent_bracket = fillet(outer_bend_edge, 3.0)
key_raw = (
    Box(10, 10, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
    + Pos(0, 0, 10) * Box(4, 4, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
)
filleted_key = fillet(key_raw.edges().filter_by(Axis.X).sort_by(Axis.Z)[:2], 1.0)
clamp([socket_screw, shcs_simple, shcs_threaded, short_button, stepped_pin, sq_bolt, bent_bracket, filleted_key], label="M4 socket screws", case="SocketScrew", part="beam")
load(tip_face, (0, 0, -10), label="Tip", case="SocketScrew", part="beam")

# Empty targets warn cleanly without failing the build.
empty_list = ShapeList()
assert clamp(empty_list, label="Empty clamp") is empty_list
assert load([], (0, 0, -5), label="Empty load") == []

echo(statics=st_x)
# Show bought screws BEFORE the printed beam so stepOrder proves printed-first -> STEP-index remapping.
show(screw1, screw2, beam)
`;
    const ran = await build(code, { timeout: 60_000 });
    expect([ran.end, ran.code], ran.stderr).toEqual(["exited", 0]);

    const { kept } = madeSaid(ran.stderr);
    expect(kept?.made).toBeDefined();
    // STEP order has [screw1(0), screw2(1), beam(2)]; viewport held order puts printed beam first -> [2, 0, 1].
    expect(kept?.made.stepOrder).toEqual([2, 0, 1]);
    expect(kept?.made.loadCases).toHaveLength(9);

    const shelf = kept!.made.loadCases!.find((c) => c.name === "Shelf")!;
    expect(shelf.body).toBe(0);
    expect(shelf.clamps).toHaveLength(1);
    expect(shelf.clamps[0]!.label).toBe("Wall mount");
    expect(shelf.clamps[0]!.regions[0]!.kind).toBe("face");
    expect(shelf.clamps[0]!.regions[0]!.area).toBeCloseTo(100, 1);
    expect(shelf.forces).toHaveLength(1);
    expect(shelf.forces[0]!.vector).toEqual([0, 0, -10]);
    expect(shelf.maxDeflectionMm).toBe(1.5);
    expect(shelf.requiredSafetyFactor).toBe(2);
    expect(shelf.sustained).toBe(true);
    expect(shelf.material).toBe("PETG");

    const squeeze = kept!.made.loadCases!.find((c) => c.name === "Squeeze")!;
    expect(squeeze.forces).toHaveLength(2);
    expect(squeeze.forces[0]!.vector).toEqual([0, 0, -50]);
    expect(squeeze.forces[1]!.vector).toEqual([0, 0, 50]);
    expect(squeeze.forces[0]!.radius).toBe(4);
    expect(squeeze.forces[1]!.radius).toBe(4);
    expect(squeeze.requiredSafetyFactor).toBe(2.5);
    const netSqueeze = [0, 1, 2].map((i) => squeeze.forces[0]!.vector[i]! + squeeze.forces[1]!.vector[i]!);
    expect(netSqueeze).toEqual([0, 0, 0]);

    const coplanar = kept!.made.loadCases!.find((c) => c.name === "Coplanar")!;
    expect(coplanar.forces).toHaveLength(1);
    expect(coplanar.forces[0]!.regions).toHaveLength(2);
    expect(coplanar.forces[0]!.vector).toEqual([0, 0, 40]);

    const contact = kept!.made.loadCases!.find((c) => c.name === "Contact")!;
    expect(contact.body).toBe(0);
    expect(contact.clamps[0]!.regions).toHaveLength(2);
    expect(contact.clamps[0]!.regions.every((r) => r.kind === "contact")).toBe(true);
    // Tip face has outward normal (+1, 0, 0), so scalar 25 N pushes inward along (-25, 0, 0).
    expect(contact.forces[0]!.vector).toEqual([-25, 0, 0]);

    const socketCase = kept!.made.loadCases!.find((c) => c.name === "SocketScrew")!;
    const [screwReg, shcsSimpleReg, shcsThreadedReg, shortButtonReg, steppedPinReg, sqBoltReg, bentBracketReg, filletedKeyReg] = socketCase.clamps[0]!.regions;
    expect(screwReg!.kind).toBe("contact");
    expect(screwReg!.bbox).toEqual([-4.25, -4.25, 0, 4.25, 4.25, 16]);
    expect(screwReg!.boxes).toHaveLength(2);
    const bandSizes = screwReg!.boxes!.map((b) => [b[3] - b[0], b[4] - b[1], b[5] - b[2]]);
    expect(bandSizes).toEqual([
      [4, 4, 12],
      [8.5, 8.5, 4],
    ]);
    expect(screwReg!.cylinders).toEqual([
      { center: [0, 0, 6], axis: 2, radius: 2, min: 0, max: 12 },
      { center: [0, 0, 14], axis: 2, radius: 4.25, min: 12, max: 16 },
    ]);

    expect(shcsSimpleReg!.cylinders).toHaveLength(2);
    expect(shcsSimpleReg!.cylinders![0]!.axis).toBe(2);
    expect(shcsSimpleReg!.cylinders![0]!.radius).toBeCloseTo(1.6211, 2);
    expect(shcsSimpleReg!.cylinders![1]!.radius).toBeCloseTo(3.61, 2);

    expect(shcsThreadedReg!.cylinders).toHaveLength(2);
    expect(shcsThreadedReg!.cylinders![0]!.axis).toBe(2);
    expect(shcsThreadedReg!.cylinders![0]!.radius).toBeCloseTo(2.0, 2);
    expect(shcsThreadedReg!.cylinders![1]!.radius).toBeCloseTo(3.61, 2);

    // Short M5x6 button-head screw (head Ø9.5 > length 6) still picks its Z revolution axis (axis 2), not X.
    expect(shortButtonReg!.cylinders).toHaveLength(2);
    expect(shortButtonReg!.cylinders![0]!.axis).toBe(2);
    expect(shortButtonReg!.cylinders![1]!.axis).toBe(2);
    expect(shortButtonReg!.cylinders![0]!.radius).toBeLessThan(2.6);
    expect(shortButtonReg!.cylinders![1]!.radius).toBeGreaterThan(4.5);

    // Square stepped part with a small Ø2 pin cross-hole stays split along its longest axis (Z), not X.
    expect(steppedPinReg!.boxes).toHaveLength(2);
    const steppedSizes = steppedPinReg!.boxes!.map((b) => [b[3] - b[0], b[4] - b[1], b[5] - b[2]]);
    expect(steppedSizes).toEqual([
      [10, 10, 10],
      [4, 4, 8],
    ]);

    // Short square-head bolt (14x14x4 head + Ø4x6 exterior shank) splits along its convex Z shank axis.
    expect(sqBoltReg!.boxes).toHaveLength(2);
    expect(sqBoltReg!.cylinders).toEqual([{ center: [0, 0, 7], axis: 2, radius: 2, min: 4, max: 10 }]);

    // Bent steel L-bracket (R3 bend) and filleted stepped key stay split along their L/step axis, not the 90-deg bend/fillet axis.
    expect(bentBracketReg!.boxes!.length).toBeGreaterThanOrEqual(2);
    expect(bentBracketReg!.boxes!.some((b) => b[3] - b[0] < 10 || b[5] - b[2] < 10)).toBe(true);
    expect(filletedKeyReg!.boxes).toHaveLength(2);
    expect(filletedKeyReg!.boxes!.map((b) => [b[3] - b[0], b[4] - b[1], b[5] - b[2]])).toEqual([
      [10, 10, 10],
      [4, 4, 8],
    ]);

    const warnings = ran.stderr
      .split("\n")
      .filter((l) => l.startsWith("WARNING: "))
      .map((l) => (JSON.parse(l.slice("WARNING: ".length)) as { message: string }).message);
    expect(warnings.some((w) => w.includes("clamp(Empty clamp): target matched no faces or geometry"))).toBe(true);
    expect(warnings.some((w) => w.includes("load(Empty load): target matched no faces or geometry"))).toBe(true);
    expect(warnings.some((w) => w.includes("disconnected multi-support/portal legs") && w.includes("check_load"))).toBe(true);
    expect(warnings.some((w) => w.includes("layer_statics: no coordinate axis cleanly separates clamps from loads"))).toBe(true);

    const echoes = ran.stderr
      .split("\n")
      .filter((l) => l.startsWith("ECHO: "))
      .flatMap((l) => JSON.parse(l.slice("ECHO: ".length)).args as Array<{ name?: string; value: string }>);
    const staticsEcho = echoes.find((e) => e.name === "statics")?.value ?? "";
    expect(staticsEcho).toContain("layer_statics(axis=x, PLA):");
    expect(staticsEcho).toMatch(/tension 5\.99\d+ MPa/);
    expect(staticsEcho).toContain("best axis: x");
  });
});

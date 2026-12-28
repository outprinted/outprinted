import loadMujoco from "@mujoco/mujoco";
import { describe, expect, it } from "vitest";
import { deleteDocument, getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { getBlob } from "../../store/blobs";
import { storeFiles } from "../../store/project";
import { installed } from "../../testing/restart";
import { makingPlanOf } from "../making/plan";
import { readMesh } from "../mesh/meshbin";
import { printPlates } from "../print/file";
import { buildAllMesh } from "../read";
import { compilePhysicsScene } from "./compile";
import { applyMassOverrides, compileMjcf, validateMjcfFragment } from "./mjcf";

await installed();

async function buildScene(
  tag: string,
  body: string,
  files?: ReadonlyMap<string, string>,
) {
  const id = `primitives-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const doc = await getSession(id);
  try {
    const filesId = files
      ? await storeFiles(
          id,
          new Map([...files].map(([k, v]) => [k, new TextEncoder().encode(v)])),
        )
      : undefined;
    const report = await mutateCode(
      doc,
      () => `from build123d import *\nfrom ocp_vscode import show\n\n${body}`,
      tag,
      filesId ? { filesId } : {},
    );
    const scene = report.ok ? await compilePhysicsScene(doc) : null;
    return { doc, id, report, scene };
  } catch (e) {
    await deleteDocument(id);
    throw e;
  }
}

describe.skipIf(cannotRender())("CAD physics primitives & MJCF compiler", () => {
  it(
    "supports custom CAD prop(shape) with exact inertia, CoACD cavity contact, floor standing, and zero print/BOM leakage",
    { timeout: 120_000 },
    async () => {
      const { doc, id, report, scene } = await buildScene(
        "cad-prop",
        `
tray = Pos(0, 0, 5) * Box(120, 120, 10)
tray.label = "tray"
rigid_body(tray, fixed=True, label="Tray")

# Concave hollow cup built in build123d, placed at CAD position (bottom at z=10, right on the tray).
cup = Pos(0, 0, 30) * (Cylinder(24, 40) - Pos(0, 0, 4) * Cylinder(19, 40))
cup.label = "Hollow Cup"
cup.color = Color("#3b82f6")
prop(cup, collision="coacd", mass_g=120)

# Small sphere dropped straight into the cup cavity to prove true concave CoACD collision.
prop("sphere", pos=(0, 0, 75), size=8, mass_g=15, label="Marble")

# Custom CAD steel weight placed via 2-tuple (x, y) to stand on the floor.
weight = Cylinder(12, 24)
prop(weight, pos=(100, 0), material="STEEL", label="Steel Weight")

physics_scene(setting="studio", floor_z=0)
show(tray)
`,
      );
      try {
        expect(report.ok, report.error).toBe(true);
        expect(scene).not.toBeNull();
        const compiled = scene!;

        // Custom CAD props must NEVER leak into VXOB, printPlates, makingPlanOf, or solidCount.
        expect(compiled.solidCount).toBe(1);
        const meshBytes = await getBlob(`outputs/${await buildAllMesh(doc.shown!)}`);
        expect(meshBytes).toBeTruthy();
        const { mesh } = readMesh(meshBytes!);
        const uniqueBodies = new Set(mesh.groups.map((g) => g.body));
        expect(uniqueBodies.size).toBe(1);

        const plates = await printPlates(doc);
        expect(plates && "pieces" in plates ? plates.pieces.length : 0).toBe(1);

        const plan = await makingPlanOf(doc);
        expect(plan).not.toBeNull();
        expect(plan!.pieces).toHaveLength(1);
        expect(plan!.pieces.map((p) => p.name)).not.toEqual(
          expect.arrayContaining(["Hollow Cup", "Steel Weight", "Marble"]),
        );
        expect(plan!.buy).toEqual([]);

        // Inspect compiled mesh props.
        const [cupProp, marbleProp, weightProp] = compiled.props;
        expect(cupProp).toMatchObject({
          kind: "mesh",
          label: "Hollow Cup",
          collision: "coacd",
          massG: 120,
          color: "#3b82f6",
        });
        expect(cupProp!.mesh).toBeDefined();
        expect(cupProp!.mesh!.vertCount).toBeGreaterThan(20);
        expect(cupProp!.mesh!.triCount).toBeGreaterThan(20);
        expect(cupProp!.hulls!.length).toBeGreaterThan(1);
        expect(cupProp!.hulls![0]!.name).toBe(`${cupProp!.id}_h0`);
        expect(cupProp!.diagInertiaGmm2).toBeDefined();
        expect(cupProp!.inertiaQuat).toBeDefined();
        expect(cupProp!.boxMm).toHaveLength(6);
        // Omitted pos keeps CAD COM: bottom is at z=10, cup height 40, solid bottom thickness 4 -> COM slightly below 30.
        expect(cupProp!.pos[2]).toBeGreaterThan(24);
        expect(cupProp!.pos[2]).toBeLessThan(30);

        expect(weightProp).toMatchObject({
          kind: "mesh",
          label: "Steel Weight",
          collision: "convex",
          standing: true,
        });
        expect(weightProp!.hulls).toHaveLength(1);
        // Steel density 7.85 g/cm^3 * pi * 12^2 * 24 mm^3 ~= 85.2 g.
        expect(weightProp!.massG).toBeGreaterThan(80);
        expect(weightProp!.massG).toBeLessThan(90);
        // Standing on floor_z=0 with height 24 -> COM at z ~= 12 mm.
        expect(weightProp!.pos[0]).toBeCloseTo(100, 1);
        expect(weightProp!.pos[2]).toBeCloseTo(12, 0);

        // applyMassOverrides must preserve mesh/hulls and scale diagInertiaGmm2 proportionally.
        const heavier = applyMassOverrides(compiled, { [cupProp!.id]: 240 });
        const heavierCup = heavier.props.find((p) => p.id === cupProp!.id)!;
        expect(heavierCup.massG).toBe(240);
        expect(heavierCup.hulls).toEqual(cupProp!.hulls);
        expect(heavierCup.mesh).toEqual(cupProp!.mesh);
        expect(heavierCup.diagInertiaGmm2![0]).toBeCloseTo(cupProp!.diagInertiaGmm2![0] * 2, 2);

        // Simulate in MuJoCo 4.2 WASM: cup rests on tray, marble falls INTO the concave cup cavity, steel weight stands on floor.
        const mj = await loadMujoco();
        const model = mj.MjModel.from_xml_string(compiled.mjcf);
        const data = new mj.MjData(model);
        try {
          const cupMj = compiled.mjBodyIds.indexOf(cupProp!.id) + 1;
          const marbleMj = compiled.mjBodyIds.indexOf(marbleProp!.id) + 1;
          const weightMj = compiled.mjBodyIds.indexOf(weightProp!.id) + 1;
          for (let i = 0; i < 600; i++) mj.mj_step(model, data);

          const cupZmm = data.xpos[cupMj * 3 + 2]! * 1000;
          const marbleZmm = data.xpos[marbleMj * 3 + 2]! * 1000;
          const weightZmm = data.xpos[weightMj * 3 + 2]! * 1000;

          // Cup stays resting on tray (COM near ~27 mm, did not drop through tray).
          expect(cupZmm).toBeGreaterThan(22);
          expect(cupZmm).toBeLessThan(31);
          // Steel weight stays standing on floor (COM at ~12 mm).
          expect(Math.abs(weightZmm - 12)).toBeLessThan(1.0);
          // Marble drops INSIDE the cup cavity (inner bottom at z=14, radius=8 => center at ~22 mm, well below cup rim at z=50!).
          expect(marbleZmm).toBeGreaterThan(18);
          expect(marbleZmm).toBeLessThan(30);
        } finally {
          data.delete();
          model.delete();
        }
      } finally {
        await deleteDocument(id);
      }
    },
  );

  it(
    "compiles site(), tendon(), actuator(), and all sensor() kinds into working MuJoCo 4.2 dynamics",
    { timeout: 120_000 },
    async () => {
      const { id, report, scene } = await buildScene(
        "sites-tendons-actuators-sensors",
        `
post = Pos(0, 0, 50) * Box(20, 20, 100)
post.label = "post"
arm = Pos(0, 40, 60) * Box(12, 80, 12)
arm.label = "arm"

b_post = rigid_body(post, fixed=True, label="Post")
b_arm = rigid_body(arm, label="Arm")
hinge = joint(b_arm, parent=b_post, kind="hinge", axis=(1, 0, 0), anchor=(0, 0, 60), range=(-80, 80), damping=0.01, label="Arm Hinge")

s_anchor = site("anchor", (0, 0, 120))
s_tip = site("arm_tip", (0, 60, 60), body=arm, size_mm=4.0, color="#ef4444")
s_mid = site("arm_mid", (0, 30, 60), body=b_arm, size_mm=3.0)

band = tendon("elastic", [s_anchor, s_tip], stiffness=60.0, damping=0.5, rest_length_mm=45.0, range_mm=(20.0, 150.0), width_mm=2.5)

actuator("arm_motor", hinge, kind="motor", gear=1.0, ctrl_range=(-2.0, 2.0), force_range=(-2.0, 2.0))
actuator("arm_servo", hinge, kind="position", kp=2.0, kv=0.1, ctrl_range=(-1.2, 1.2))
actuator("cable_pull", band, kind="motor", gear=1.0, ctrl_range=(-5.0, 5.0))

sensor("tip_pos", "framepos", s_tip)
sensor("arm_quat", "framequat", arm)
sensor("tip_touch", "touch", s_tip)
sensor("tip_vel", "velocimeter", s_tip)
sensor("tip_gyro", "gyro", s_tip)
sensor("tip_acc", "accelerometer", s_tip)
sensor("mid_force", "force", s_mid)
sensor("mid_torque", "torque", s_mid)
sensor("hinge_q", "jointpos", hinge)
sensor("hinge_dq", "jointvel", hinge)
sensor("band_len", "tendonlen", band)

physics_scene(setting="studio", floor_z=0)
show(Compound(children=[post, arm]))
`,
      );
      try {
        expect(report.ok, report.error).toBe(true);
        const compiled = scene!;
        expect(compiled.validationErrors).toBeUndefined();
        expect(compiled.sites).toHaveLength(3);
        expect(compiled.tendons).toHaveLength(1);
        expect(compiled.actuators).toHaveLength(3);
        expect(compiled.sensors).toHaveLength(11);

        const mj = await loadMujoco();
        const model = mj.MjModel.from_xml_string(compiled.mjcf);
        const data = new mj.MjData(model);
        try {
          expect(model.nsite).toBe(3);
          expect(model.ntendon).toBe(1);
          expect(model.nu).toBe(3);
          expect(model.nsensor).toBe(11);

          mj.mj_forward(model, data);

          // Site world positions match exact CAD mm coordinates scaled to meters.
          // Site 0 = anchor (0, 0, 120 mm), Site 1 = arm_tip (0, 60, 60 mm).
          expect(data.site_xpos[0]).toBeCloseTo(0, 4);
          expect(data.site_xpos[1]).toBeCloseTo(0, 4);
          expect(data.site_xpos[2]).toBeCloseTo(0.12, 4);
          expect(data.site_xpos[3]).toBeCloseTo(0, 4);
          expect(data.site_xpos[4]).toBeCloseTo(0.06, 4);
          expect(data.site_xpos[5]).toBeCloseTo(0.06, 4);

          // Tendon length at t=0 matches Euclidean distance sqrt(60^2 + 60^2) mm = 0.084853 m.
          const initLen = data.ten_length[0]!;
          expect(initLen).toBeCloseTo(Math.hypot(0.06, 0.06), 4);

          // Last sensor is band_len (`tendonpos`): its sensordata entry must equal d.ten_length[0].
          const lastAdr = model.sensor_adr[model.nsensor - 1]!;
          expect(data.sensordata[lastAdr]).toBeCloseTo(initLen, 4);

          // First sensor is tip_pos (`framepos` on site arm_tip): must equal [0, 0.06, 0.06].
          expect(data.sensordata[0]).toBeCloseTo(0, 4);
          expect(data.sensordata[1]).toBeCloseTo(0.06, 4);
          expect(data.sensordata[2]).toBeCloseTo(0.06, 4);

          // Drive actuator 0 (arm_motor) to torque the hinged arm and step forward.
          const qBefore = data.qpos[0]!;
          data.ctrl[0] = 0.6;
          for (let i = 0; i < 200; i++) mj.mj_step(model, data);
          mj.mj_forward(model, data);

          expect(Math.abs(data.qpos[0]! - qBefore)).toBeGreaterThan(0.1);
          expect(Math.abs(data.ten_length[0]! - initLen)).toBeGreaterThan(0.005);
          // Sensor data tracks updated tendon length and joint position.
          const qSensorAdr = model.sensor_adr[model.nsensor - 3]!;
          expect(data.sensordata[qSensorAdr]).toBeCloseTo(data.qpos[0]!, 4);
          expect(data.sensordata[lastAdr]).toBeCloseTo(data.ten_length[0]!, 4);
        } finally {
          data.delete();
          model.delete();
        }
      } finally {
        await deleteDocument(id);
      }
    },
  );

  it(
    "injects validated mjcf() fragments (inside body, worldbody, and top-level) and rejects unsafe XML in both Python and TS",
    { timeout: 120_000 },
    async () => {
      const { id, report, scene } = await buildScene(
        "mjcf-valid",
        `
a = Pos(-20, 0, 20) * Box(20, 20, 20)
a.label = "block_a"
b = Pos(20, 0, 20) * Box(20, 20, 20)
b.label = "block_b"
ba = rigid_body(a, label="Block A")
bb = rigid_body(b, label="Block B")

mjcf('<site name="body_site" pos="0 0 0.015" size="0.004"/>', inside=ba)
mjcf('<site name="world_site" pos="0 0 0.08" size="0.004"/>', inside="worldbody")
mjcf('<equality><connect name="tie" body1="body_1" body2="body_2" anchor="0.02 0 0"/></equality>')

physics_scene(setting="studio", floor_z=0)
show(Compound(children=[a, b]))
`,
      );
      try {
        expect(report.ok, report.error).toBe(true);
        const compiled = scene!;
        expect(compiled.mjcfFragments).toHaveLength(3);
        expect(compiled.mjcf).toContain('<site name="body_site"');
        expect(compiled.mjcf).toContain('<site name="world_site"');
        expect(compiled.mjcf).toContain('<connect name="tie"');

        const mj = await loadMujoco();
        const model = mj.MjModel.from_xml_string(compiled.mjcf);
        try {
          expect(model.nsite).toBe(2);
          expect(model.neq).toBe(1);
        } finally {
          model.delete();
        }

        // TS-level rejection via validateMjcfFragment and compileMjcf directly.
        const forbidden = [
          '<include file="/etc/passwd"/>',
          '<INCLUDE file="other.xml"/>',
          '<asset><mesh name="m" file="secret.stl"/></asset>',
          '<texture fileright="/etc/passwd"/>',
          '<asset><texture type="skybox" fileleft="a.png" filegrid="b.png"/></asset>',
          '<!DOCTYPE mujoco SYSTEM "http://evil"><site name="x"/>',
          '<!ENTITY xxe SYSTEM "file:///etc/passwd">',
          '<?xml version="1.0"?><site name="x"/>',
          '</body></worldbody><option gravity="0 0 0"/><worldbody><body>',
          "</body><body>",
          "</equality>",
          '<site name="unclosed">',
        ];
        for (const bad of forbidden) {
          expect(() => validateMjcfFragment(bad), bad).toThrow();
          expect(
            () =>
              compileMjcf({
                ...compiled,
                mjcfFragments: [{ id: "bad_1", xml: bad, inside: null }],
              }),
            bad,
          ).toThrow();
        }
        // Comments and quoted attribute values containing tag-like text remain valid when outer nesting is balanced.
        expect(() => validateMjcfFragment('<!-- </worldbody> --><site name="ok" user="</body>"/>')).not.toThrow();
        // Top-level sections are rejected when injected inside a body or worldbody.
        expect(() => validateMjcfFragment('<equality><connect name="x" body1="a" body2="b"/></equality>', "body_1")).toThrow();
      } finally {
        await deleteDocument(id);
      }

      // Python-level rejection at build time.
      const pyBadCases = [
        `<include file="evil.xml"/>`,
        `<INCLUDE file="evil.xml"/>`,
        `<asset><mesh name="x" file="foo.stl"/></asset>`,
        `<texture fileright="/etc/passwd"/>`,
        `<!DOCTYPE foo><site name="s"/>`,
        `<!ENTITY xxe "bad">`,
        `<?pi target?>`,
        `</body></worldbody><option gravity="0 0 0"/><worldbody><body>`,
        `</body><body>`,
        `</equality>`,
      ];
      for (const [i, bad] of pyBadCases.entries()) {
        const res = await buildScene(
          `mjcf-reject-${i}`,
          `mjcf(${JSON.stringify(bad)})\nshow(Box(10, 10, 10))`,
        );
        try {
          expect(res.report.ok, bad).toBe(false);
          expect(res.report.error, bad).toMatch(/mjcf\(\) fragment/);
        } finally {
          await deleteDocument(res.id);
        }
      }
    },
  );

  it(
    "auto-loads sim.js, honors explicit physics_scene(script=...), and flags missing or unsafe script paths",
    { timeout: 120_000 },
    async () => {
      const simSource = `export function step(w) { /* custom physics loop */ }\n`;

      // 1. Auto-detect sim.js when physics_scene(script=...) is omitted.
      const auto = await buildScene(
        "script-auto",
        `part = Box(20, 20, 20)\nrigid_body(part)\nshow(part)`,
        new Map([["sim.js", simSource]]),
      );
      try {
        expect(auto.report.ok, auto.report.error).toBe(true);
        expect(auto.scene!.script).toEqual({ name: "sim.js", source: simSource });
      } finally {
        await deleteDocument(auto.id);
      }

      // 2. Explicit physics_scene(script="ctrl/drive.js") loads that file.
      const customSource = `export function setup(w) { return 42; }\n`;
      const explicit = await buildScene(
        "script-explicit",
        `part = Box(20, 20, 20)\nrigid_body(part)\nphysics_scene(script="ctrl/drive.js")\nshow(part)`,
        new Map([
          ["sim.js", simSource],
          ["ctrl/drive.js", customSource],
        ]),
      );
      try {
        expect(explicit.report.ok, explicit.report.error).toBe(true);
        expect(explicit.scene!.script).toEqual({ name: "ctrl/drive.js", source: customSource });
        expect(explicit.scene!.validationErrors).toBeUndefined();
      } finally {
        await deleteDocument(explicit.id);
      }

      // 3. Explicit physics_scene(script="missing.js") records a clear validationError and warning.
      const missing = await buildScene(
        "script-missing",
        `part = Box(20, 20, 20)\nrigid_body(part)\nphysics_scene(script="missing.js")\nshow(part)`,
      );
      try {
        expect(missing.report.ok, missing.report.error).toBe(true);
        expect(missing.scene!.script).toBeUndefined();
        expect(missing.scene!.validationErrors?.join(" ")).toContain("missing.js");
        expect(missing.scene!.warnings.join(" ")).toContain("missing.js");
      } finally {
        await deleteDocument(missing.id);
      }

      // 4. Unsafe paths ("../x.js", "/etc/x.js") and non-JS/TS extensions ("assets/logo.png", "notes.txt") are rejected in Python.
      for (const badPath of ["../escape.js", "/abs/sim.js"]) {
        const bad = await buildScene(
          "script-bad",
          `physics_scene(script=${JSON.stringify(badPath)})\nshow(Box(10, 10, 10))`,
        );
        try {
          expect(bad.report.ok, badPath).toBe(false);
          expect(bad.report.error, badPath).toMatch(/safe relative path/i);
        } finally {
          await deleteDocument(bad.id);
        }
      }
      for (const badExt of ["assets/logo.png", "notes.txt"]) {
        const bad = await buildScene(
          "script-bad-ext",
          `physics_scene(script=${JSON.stringify(badExt)})\nshow(Box(10, 10, 10))`,
        );
        try {
          expect(bad.report.ok, badExt).toBe(false);
          expect(bad.report.error, badExt).toMatch(/\.js, \.mjs, \.cjs, or \.ts/);
        } finally {
          await deleteDocument(bad.id);
        }
      }

      // 5. Quoted attribute values containing "<!--" / "-->" must never mask subsequent markup in TS or Python.
      const commentSmuggle = `<site name="<!--"/></body></worldbody><equality><weld name="w" body1="body_1"/></equality><worldbody><body><site name="-->"/>`;
      expect(() => validateMjcfFragment(commentSmuggle, "body_1")).toThrow();
      const pySmuggle = await buildScene(
        "mjcf-comment-smuggle",
        `b = Box(20, 20, 20)\nrb = rigid_body(b)\nmjcf(${JSON.stringify(commentSmuggle)}, inside=rb)\nshow(b)`,
      );
      try {
        expect(pySmuggle.report.ok).toBe(false);
      } finally {
        await deleteDocument(pySmuggle.id);
      }

      // 6. Defense in depth: compile.ts rejects non-JS/TS script extensions even if Python metadata was crafted directly.
      const nonJsFiles = new Map([
        ["assets/logo.png", "export function step() {}"],
        ["notes.txt", "export function step() {}"],
      ]);
      const base = await buildScene("script-compile-ext", `part = Box(20, 20, 20)\nrigid_body(part)\nshow(part)`, nonJsFiles);
      try {
        expect(base.report.ok, base.report.error).toBe(true);
        for (const badExt of ["assets/logo.png", "notes.txt"]) {
          const made = base.doc.shown!.read.made as { physics?: { scene?: { script?: string } } };
          const crafted = {
            ...base.doc,
            shown: {
              ...base.doc.shown!,
              read: {
                ...base.doc.shown!.read,
                made: {
                  ...made,
                  physics: {
                    ...made.physics!,
                    scene: { ...(made.physics!.scene ?? {}), script: badExt },
                  },
                },
              },
            },
          };
          const compiled = await compilePhysicsScene(crafted);
          expect(compiled.script, badExt).toBeUndefined();
          expect(compiled.validationErrors?.join(" "), badExt).toContain(badExt);
          expect(compiled.warnings.join(" "), badExt).toContain(badExt);
        }
      } finally {
        await deleteDocument(base.id);
      }
    },
  );
});

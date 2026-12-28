import { describe, expect, it } from "vitest";
import { deleteDocument, getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { storeFiles } from "../../store/project";
import { installed } from "../../testing/restart";
import { CHECK_PHYSICS } from "../checks/physics";
import { compilePhysicsScene } from "./compile";
import { lookAtPhysics } from "./look";

await installed();

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function decodeDataUrl(url: string): Buffer {
  expect(url.startsWith("data:image/png;base64,")).toBe(true);
  const buf = Buffer.from(url.slice("data:image/png;base64,".length), "base64");
  expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  expect(buf.length).toBeGreaterThan(2000);
  return buf;
}

describe.skipIf(cannotRender())("lookAtPhysics & check_physics script integration", () => {
  it("renders a hovering CAD craft with custom CAD prop and w.draw overlays via C++ pictures, and runs sim.js checks", { timeout: 60_000 }, async () => {
    const id = `look-phys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const doc = await getSession(id);
    try {
      const simJs = `
export function init(w) {
  w.state.trail = [];
  w.control.button("hover", "Hover", { toggle: true, active: true });
  w.control.slider("alt", "Target height", { min: 0.1, max: 1.0, step: 0.05, value: 0.4, unit: "m" });
}

export function step(w) {
  const hover = w.control.button("hover", "Hover", { toggle: true, active: true });
  const targetZ = w.control.slider("alt", "Target height", { min: 0.1, max: 1.0, step: 0.05, value: 0.4, unit: "m" });
  const craft = w.body("craft");
  if (!craft) return;
  const alt = craft.pos[2];
  let thrust = 0;
  if (hover) {
    const err = targetZ - alt;
    thrust = Math.max(0, Math.min(25, craft.mass * 9.81 + 18 * err - 6 * craft.vel[2]));
    w.applyLocalForce("craft", [0, 0, thrust]);
    const ux = craft.up[0], uy = craft.up[1];
    w.applyTorque("craft", [uy * 0.4 - craft.angvel[0] * 0.08, -ux * 0.4 - craft.angvel[1] * 0.08, -craft.angvel[2] * 0.05]);
  }
  w.show("alt", "Altitude", alt, "m");
  w.show("thrust", "Thrust", thrust, "N");
  if (w.tick % 20 === 0) {
    w.state.trail.push([...craft.pos]);
    if (w.state.trail.length > 40) w.state.trail.shift();
  }
  const tip = [craft.pos[0], craft.pos[1], craft.pos[2] + 0.08];
  w.draw.arrow(craft.pos, tip, { color: "#22c55e", label: "Thrust" });
  if (w.state.trail.length >= 2) w.draw.line(w.state.trail, { color: "#38bdf8" });
  w.draw.ring([0, 0, targetZ], [0, 0, 1], 45, { color: "#f59e0b" });
  w.draw.sphere(craft.pos, 6, { color: "#ef4444" });
  w.draw.label([craft.pos[0], craft.pos[1], craft.pos[2] + 0.1], "HOVER", { color: "#ffffff" });
}

export const checks = [
  {
    name: "Hover stability",
    durationMs: 1200,
    settleMs: 0,
    inputs: { hover: true, alt: 0.4 },
    check(summary) {
      const z = summary.readouts.alt?.value ?? 0;
      return { passed: z >= 0.25, note: "alt=" + z.toFixed(3) + " m" };
    },
  },
  {
    name: "Unreachable altitude",
    durationMs: 300,
    settleMs: 0,
    inputs: { hover: false },
    check(summary) {
      const z = summary.readouts.alt?.value ?? 0;
      return { passed: z >= 5.0, note: "alt=" + z.toFixed(3) + " m" };
    },
  },
];
`;
      const filesId = await storeFiles(id, new Map([["sim.js", new TextEncoder().encode(simJs)]]));
      const code = `from build123d import *
from ocp_vscode import show

low = (Align.CENTER, Align.CENTER, Align.MIN)
body = Box(80, 80, 14, align=low)
body.label = "craft"
craft = rigid_body(body, label="craft", mass_g=120)
site("center", (0, 0, 7), body=craft)

pad = Cylinder(55, 4, align=low)
pad.label = "landing_pad"
prop(pad, pos=(0, 0, -2), fixed=True, color="#475569", label="Landing pad")

physics_scene(setting="studio", floor_z=0.0)
show(body)
`;
      const report = await mutateCode(doc, () => code, "hover craft", { filesId });
      expect(report.ok, report.error).toBe(true);
      const compiled = await compilePhysicsScene(doc);
      // Scripted simulations do not append auto-generated rigid-body trials unless the author declares them.
      expect(compiled.script?.name).toBe("sim.js");
      expect(compiled.trials).toEqual([]);

      const at0 = await lookAtPhysics(doc, { atMs: 0, inputs: { hover: true, alt: 0.4 } });
      const at1200 = await lookAtPhysics(doc, { atMs: 1200, inputs: { hover: true, alt: 0.4 } });
      const byEye = await lookAtPhysics(doc, {
        atMs: 200,
        inputs: { hover: true, alt: 0.4 },
        eye: { from: [240, -320, 240], to: [0, 0, 80], up: [0, 0, 1] },
      });

      const png0 = decodeDataUrl(at0.dataUrl);
      const png1200 = decodeDataUrl(at1200.dataUrl);
      decodeDataUrl(byEye.dataUrl);
      expect(byEye.shows).toMatch(/^as drawn;/);
      expect(byEye.shows).not.toContain("tiled");
      expect(png1200.equals(png0)).toBe(false);
      expect(at1200.shows).toContain("with telemetry overlay");
      expect(at1200.snapshot.bodies[0]!.posMm[2]).toBeGreaterThan(250);
      expect(at1200.summary.join("\n")).toContain("Altitude");
      expect(at1200.summary.join("\n")).toContain("Overlay:");

      // Run check_physics MCP command and verify passing & failing scripted checks + missing check refusal.
      const fakeDoc = {
        id: () => id,
        current: async () => doc,
        link: (p: string) => p,
        asked: new Set<string>(),
        bring: async () => ({ error: "unused" }),
      };
      const passRes = await CHECK_PHYSICS.run(fakeDoc, { trial: "Hover stability" });
      const passText = passRes.lines.join("\n");
      expect(passText).toContain("[Hover stability] (script check");
      expect(passText).toContain("— pass");
      expect(passText).toContain("Script external loading:");

      const failRes = await CHECK_PHYSICS.run(fakeDoc, { trial: "Unreachable altitude" });
      const failText = failRes.lines.join("\n");
      expect(failText).toContain("[Unreachable altitude] (script check");
      expect(failText).toContain("— FAIL");

      const missingRes = await CHECK_PHYSICS.run(fakeDoc, { trial: "Nonexistent check" });
      expect(missingRes.exit).not.toBe(0);
      const missingText = missingRes.lines.join("\n");
      expect(missingText).toContain("declared trials: none");
      expect(missingText).toContain("script checks:");
      expect(missingText).toContain("Hover stability");
      expect(missingText).toContain("Unreachable altitude");
    } finally {
      await deleteDocument(id);
    }
  });
});

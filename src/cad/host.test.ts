import { describe, expect, it } from "vitest";
import type { Made } from "./build123d/poses";
import { detectMountedHost, hostKindOf, type IndexedMeshView } from "./host";

/** Extrude a closed CCW 2D `(x, z)` polygon along `y in [y0, y1]` into an indexed triangle mesh for solid `body`. */
function extrudeXZ(poly: Array<[number, number]>, y0: number, y1: number, body: number, color = "#c8924a"): IndexedMeshView {
  const n = poly.length;
  const positions: number[] = [];
  for (const [x, z] of poly) positions.push(x, y0, z);
  for (const [x, z] of poly) positions.push(x, y1, z);
  const index: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a0 = i, b0 = j, a1 = n + i, b1 = n + j;
    index.push(a0, a1, b1, a0, b1, b0);
  }
  for (let i = 1; i + 1 < n; i++) {
    index.push(0, i, i + 1);
    index.push(n, n + i + 1, n + i);
  }
  return { positions, index, groups: [{ start: 0, count: index.length, body, color }] };
}

function mergeMeshes(parts: IndexedMeshView[]): IndexedMeshView {
  const positions: number[] = [];
  const index: number[] = [];
  const groups: Array<{ start: number; count: number; body: number; color?: string }> = [];
  for (const p of parts) {
    const vOff = positions.length / 3;
    const iOff = index.length;
    for (let i = 0; i < p.positions.length; i++) positions.push(p.positions[i]!);
    for (let i = 0; i < p.index.length; i++) index.push(p.index[i]! + vOff);
    for (const g of p.groups) groups.push({ ...g, start: g.start + iOff });
  }
  return { positions, index, groups };
}

describe("mounted horizontal host detection and cross-section extraction", () => {
  it("recognizes named horizontal mounting hosts and rejects brackets, walls, and devices", () => {
    expect(hostKindOf("Bamboo desk edge")).toBe("desk");
    expect(hostKindOf("25 mm desk edge")).toBe("desk");
    expect(hostKindOf("Oak dining table top")).toBe("table");
    expect(hostKindOf("Shop workbench edge")).toBe("workbench");
    expect(hostKindOf("Kitchen countertop")).toBe("workbench");
    expect(hostKindOf("Wall shelf cutaway")).toBe("shelf");
    expect(hostKindOf("Desk mount")).toBeNull();
    expect(hostKindOf("Headphone desk hook")).toBeNull();
    expect(hostKindOf("Wall panel")).toBeNull();
    expect(hostKindOf("Quest 3 headset")).toBeNull();
  });

  it("extracts an exact beveled desk profile and outward front direction from a compact CAD cutaway", () => {
    // Printed mount extends out to +X (0..60 mm); beveled bamboo desk sits at -70..25.5 mm, z in [0, 27.8].
    const mount = extrudeXZ(
      [
        [-40, -6],
        [58, -6],
        [58, 12],
        [-40, 0],
      ],
      -21,
      21,
      0,
      "#2c323b",
    );
    const deskPoly: Array<[number, number]> = [
      [-70, 0],
      [0, 0],
      [25.5, 27.8],
      [-70, 27.8],
    ];
    const desk = extrudeXZ(deskPoly, -35, 35, 1, "#c8924a");
    const mesh = mergeMeshes([mount, desk]);
    const made: Made = {
      pieces: [0, 1],
      bought: 1,
      names: ["headphone mount", "Bamboo desk edge"],
      boughtNames: ["Bamboo desk edge"],
      boughtOf: [0],
      marked: [{ name: "Bamboo desk edge", have: true }],
      fixed: [1],
    };

    const host = detectMountedHost(mesh, made);
    expect(host).not.toBeNull();
    expect(host!.kind).toBe("desk");
    expect(host!.solids).toEqual([1]);
    expect(host!.dAxis).toBe(0);
    expect(host!.sAxis).toBe(1);
    expect(host!.frontSign).toBe(1);
    expect(host!.outward).toEqual([1, 0, 0]);
    expect(host!.zMin).toBeCloseTo(0, 3);
    expect(host!.zMax).toBeCloseTo(27.8, 3);
    expect(host!.dBack).toBeCloseTo(-70, 3);
    expect(host!.dFront).toBeCloseTo(25.5, 3);
    expect(host!.dFar).toBeCloseTo(25.5 - host!.depthMm, 3);
    // Exact beveled front edge is preserved in both cutProfile and extended profile.
    expect(host!.profile.some(([d, z]) => Math.abs(d - 0) < 0.2 && Math.abs(z - 0) < 0.2)).toBe(true);
    expect(host!.profile.some(([d, z]) => Math.abs(d - 25.5) < 0.2 && Math.abs(z - 27.8) < 0.2)).toBe(true);
    // Rear cut edge is extended all the way back to dFar while preserving zMin and zMax.
    expect(host!.profile.some(([d, z]) => Math.abs(d - host!.dFar) < 0.2 && Math.abs(z - 0) < 0.2)).toBe(true);
    expect(host!.profile.some(([d, z]) => Math.abs(d - host!.dFar) < 0.2 && Math.abs(z - 27.8) < 0.2)).toBe(true);
  });

  it("ignores parts without both have=True and fixed=True", () => {
    const mount = extrudeXZ([[0, -6], [50, -6], [50, 10], [0, 10]], -20, 20, 0);
    const desk = extrudeXZ([[-70, 0], [0, 0], [0, 25], [-70, 25]], -30, 30, 1);
    const mesh = mergeMeshes([mount, desk]);
    const withoutFixed: Made = {
      pieces: [0, 1],
      bought: 1,
      names: ["mount", "Bamboo desk edge"],
      boughtNames: ["Bamboo desk edge"],
      boughtOf: [0],
      marked: [{ name: "Bamboo desk edge", have: true }],
    };
    const withoutHave: Made = {
      ...withoutFixed,
      marked: [{ name: "Bamboo desk edge" }],
      fixed: [1],
    };
    expect(detectMountedHost(mesh, withoutFixed)).toBeNull();
    expect(detectMountedHost(mesh, withoutHave)).toBeNull();
  });
});

import * as THREE from "three";
import { STRAIGHT_TOOLS, usualSize } from "../../../cad/making/held";
import type { ToolKind } from "../../../cad/making/types";
import { FLAT, swungBy } from "./director";
import { at, block, Kit, pulled, rod, screwHead, smooth, spot, turned } from "./kit";
import type { HandTool } from "./workshop";

/** What a tool does as it works, `turns` into it: what goes round goes round, and what strikes, squeezes or closes does so once a turn, back where it began at each whole one. */
type Work = (turns: number) => void;

const MAKERS: Record<ToolKind, (kit: Kit, on: THREE.Group, size: number) => Work> = {
  "hex-key": hexKey,
  screwdriver,
  "nut-driver": nutDriver,
  wrench,
  "soldering-iron": solderingIron,
  glue,
  press,
  cutters,
  hammer,
};

/** A tool in the hand, of the size it is called by. */
export function makeTool(kind: ToolKind, sizeMm = usualSize(kind)): HandTool {
  const kit = new Kit();
  const object = new THREE.Group();
  const on = new THREE.Group();
  object.add(on);
  const pose = MAKERS[kind](kit, on, THREE.MathUtils.clamp(sizeMm, 1.5, 24));
  kit.join();
  pose(0);
  return { kind, object, pose, dispose: () => kit.dispose() };
}

const round = (on: THREE.Object3D): Work => (turns) => void (on.rotation.z = -turns * 2 * Math.PI);

/** How deep a driver's point sits in the head it turns, in widths of that: its origin is on the head's face. */
const SEATED = 0.5;

/** A six-sided bar in a slim handle, for a screw with no room round it. */
function hexKey(kit: Kit, on: THREE.Group, size: number): Work {
  const { shaft: r, long: bar, grip } = STRAIGHT_TOOLS["hex-key"](size), deep = SEATED * size;
  const steel = kit.own(new THREE.MeshStandardMaterial({ color: "#9aa0a8", roughness: 0.28, metalness: 0.95 }));
  kit.put(on, steel, rod(r, bar + deep + 4, 6, 0), at(0, 0, -deep));
  const metal = kit.own(new THREE.MeshPhysicalMaterial({ color: "#a90f18", roughness: 0.32, metalness: 0.35, clearcoat: 0.5, clearcoatRoughness: 0.3 }));
  // Waisted under its cap, and cut round where the fingers hold it, so its turning is seen.
  const g = grip;
  kit.put(on, metal, fluted(smooth([[r, 0], [0.62 * g, 0.8], [0.8 * g, 4], [0.86 * g, 10], [0.94 * g, 26], [g, 44], [0.92 * g, 58], [0.72 * g, 63]]), 8, 0.09, (z) => THREE.MathUtils.smoothstep(z, 6, 12) * (1 - THREE.MathUtils.smoothstep(z, 50, 57))), at(0, 0, bar));
  // The cap that spins under a palm, with the size's band of color.
  kit.put(on, "steel", turned([[0.72 * g, 0], [0.98 * g, 0.4], [0.98 * g, 7], [0.8 * g, 8.4], [0, 8.4]], 32), at(0, 0, bar + 63.4));
  kit.put(on, "black", turned([[0.7 * g, 0], [0.74 * g, 0.2], [0.74 * g, 1.2], [0.7 * g, 1.4]], 32), at(0, 0, bar + 62.4));
  return round(on);
}

/** A lathe's work with grooves along it: `lobes` of them, `deep` of its radius where `where` says they are. */
function fluted(profile: ReadonlyArray<readonly [number, number]>, lobes: number, deep: number, where: (z: number) => number): THREE.BufferGeometry {
  const shape = turned(profile, lobes * 10);
  const [p, n] = [shape.getAttribute("position"), shape.getAttribute("normal")];
  for (let i = 0; i < p.count; i++) {
    const [x, y, z] = [p.getX(i), p.getY(i), p.getZ(i)];
    const a = Math.atan2(y, x);
    const d = deep * where(z);
    const less = 1 - d * (0.5 - 0.5 * Math.cos(lobes * a)) ** 2;
    const slope = d * lobes * (0.5 - 0.5 * Math.cos(lobes * a)) * Math.sin(lobes * a);
    p.setXY(i, x * less, y * less);
    const flat = Math.hypot(n.getX(i), n.getY(i));
    const [nx, ny] = [n.getX(i) - Math.sin(a) * slope * flat, n.getY(i) + Math.cos(a) * slope * flat];
    const all = Math.hypot(nx, ny, n.getZ(i));
    n.setXYZ(i, nx / all, ny / all, n.getZ(i) / all);
  }
  return shape;
}

function screwdriver(kit: Kit, on: THREE.Group, size: number): Work {
  const { shaft: r, long: shaft, grip } = STRAIGHT_TOOLS.screwdriver(size);
  // Its cross: a point with four flutes ground in.
  const tip = kit.own(new THREE.MeshStandardMaterial({ color: "#8f959c", roughness: 0.35, metalness: 0.9 }));
  kit.put(on, tip, fluted([[0, 0], [0.28 * r, 0], [0.9 * r, 1.7 * r], [r, 4 * r], [r, 5 * r]], 4, 0.5, (z) => THREE.MathUtils.clamp((4 * r - z) / (2 * r), 0, 1)), at(0, 0, -SEATED * r));
  kit.put(on, "black", rod(r, shaft - 5 * r + 4, 20, 0), at(0, 0, 5 * r));
  const g = grip;
  const body: Array<[number, number]> = [[r, 0], [0.62 * g, 0.6], [0.78 * g, 4], [0.8 * g, 8], [0.66 * g, 14], [0.62 * g, 18], [0.72 * g, 25], [0.92 * g, 36], [g, 48], [0.98 * g, 60], [0.86 * g, 70], [0.6 * g, 76], [0.3 * g, 77.6], [0, 78]];
  const red = kit.own(new THREE.MeshPhysicalMaterial({ color: "#a90f18", roughness: 0.3, clearcoat: 0.6, clearcoatRoughness: 0.25 }));
  kit.put(on, red, fluted(smooth(body), 6, 0.05, (z) => THREE.MathUtils.smoothstep(z, 22, 34) * (1 - THREE.MathUtils.smoothstep(z, 62, 74))), at(0, 0, shaft));
  // Soft black let into the grip.
  const pad = new THREE.SphereGeometry(1, 16, 12).scale(1.5, 0.19 * g, 14);
  kit.put(on, "rubber", pad, ...Array.from({ length: 6 }, (_, i) => at(0, 0, shaft + 47, [0, 0, 60 * i + 30]).multiply(at(0.9 * g, 0, 0))));
  return round(on);
}

/** A socket on a handle, for a nut `size` across its flats: hollow, so the bolt's end goes up into it. */
function nutDriver(kit: Kit, on: THREE.Group, size: number): Work {
  const { shaft: r, long, grip: g, over = 0 } = STRAIGHT_TOOLS["nut-driver"](size);
  const steel = kit.own(new THREE.MeshStandardMaterial({ color: "#aab0b7", roughness: 0.24, metalness: 0.95 }));
  // Round outside and six-sided inside, its rim eased, seen into as it comes down.
  const wall = new THREE.Shape().absarc(0, 0, r, 0, 2 * Math.PI, false);
  wall.holes.push(new THREE.Path(Array.from({ length: 6 }, (_, i) => new THREE.Vector2(((size + 0.2) / Math.sqrt(3)) * Math.cos((i * Math.PI) / 3), ((size + 0.2) / Math.sqrt(3)) * Math.sin((i * Math.PI) / 3)))));
  const deep = over + 1.6 * size;
  kit.put(on, steel, pulled(wall, deep, 0.25, 32), at(0, 0, -over));
  const neck = 0.72 * r;
  kit.put(on, steel, turned([[0, 0], [r, 0], [r, 0.8], [neck, 0.8 + (r - neck) * 1.4], [neck, long - deep + over + 4]], 32), at(0, 0, deep - over));
  // The size's band of color, and the handle, cut round for the fingers so its turning is seen.
  kit.put(on, "black", turned([[neck, 0], [0.62 * g, 0], [0.7 * g, 1.4], [0.7 * g, 5], [0.62 * g, 6.4]], 32), at(0, 0, long - 5.4));
  const red = kit.own(new THREE.MeshPhysicalMaterial({ color: "#a90f18", roughness: 0.3, clearcoat: 0.6, clearcoatRoughness: 0.25 }));
  kit.put(on, red, fluted(smooth([[neck, 0], [0.7 * g, 0.8], [0.84 * g, 5], [0.78 * g, 13], [0.86 * g, 26], [g, 42], [0.98 * g, 58], [0.84 * g, 70], [0.56 * g, 77], [0.3 * g, 79.4], [0, 80]]), 6, 0.08, (z) => THREE.MathUtils.smoothstep(z, 14, 26) * (1 - THREE.MathUtils.smoothstep(z, 62, 74))), at(0, 0, long));
  return round(on);
}

/** A combination wrench lying across the nut it turns, its ring down round that. */
function wrench(kit: Kit, turning: THREE.Group, across: number): Work {
  const [jaw, thick, long] = [across * 1.08, Math.max(2.6, 0.5 * across), Math.max(74, 13 * across)];
  const half = across / 2 + 0.12;
  const on = new THREE.Group();
  on.position.set(long, 0, -0.4 * across);
  on.rotation.z = Math.PI;
  turning.add(on);
  const steel = kit.own(new THREE.MeshStandardMaterial({ color: "#c3c8ce", roughness: 0.24, metalness: 0.95 }));
  // The open end, seen from above, its mouth turned a little off the handle as they are.
  const open = new THREE.Shape();
  const from = Math.asin(half / jaw);
  open.absarc(0, 0, jaw, Math.PI + from, 3 * Math.PI - from, false);
  open.lineTo(-0.35 * half, half).lineTo(0.75 * half, half).lineTo(half * 1.1, 0).lineTo(0.75 * half, -half).lineTo(-0.35 * half, -half);
  open.closePath();
  kit.put(on, steel, pulled(open, thick, 0.35, 28), at(0, 0, 0, [0, 0, -15]));
  const [neck, waist] = [0.62 * across, 0.44 * across];
  kit.put(on, steel, pulled([[0.86 * jaw, -neck], [2.1 * jaw, -waist], [long - 1.8 * across, -waist], [long - 0.8 * across, -neck * 0.9], [long - 0.8 * across, neck * 0.9], [long - 1.8 * across, waist], [2.1 * jaw, waist], [0.86 * jaw, neck]], 0.72 * thick, 0.5), at(0, 0, 0.14 * thick));
  // The groove its size is stamped in.
  kit.put(on, "dark", block(long - 5.4 * across, 0.8 * waist, 0.3, 0.1), at((long + 0.3 * across) / 2, 0, 0.86 * thick - 0.1));
  const ringEnd = new THREE.Shape().absarc(0, 0, 0.98 * across, 0, 2 * Math.PI, false);
  ringEnd.holes.push(new THREE.Path(Array.from({ length: 24 }, (_, i) => new THREE.Vector2(((i % 2 ? 0.53 : 0.6) * across) * Math.cos((i * Math.PI) / 12), ((i % 2 ? 0.53 : 0.6) * across) * Math.sin((i * Math.PI) / 12)))));
  kit.put(on, steel, pulled(ringEnd, 1.15 * thick, 0.35, 28), at(long, 0, 0));
  return (swings) => {
    const { turned, back } = swungBy(swings);
    turning.rotation.z = -(turned - Math.floor(swings) * FLAT - back * FLAT) * 2 * Math.PI;
    turning.position.z = 0.9 * across * Math.sin(Math.PI * back);
  };
}

function solderingIron(kit: Kit, on: THREE.Group): Work {
  // Red hot at the point and steel by the barrel.
  const heat = kit.own(new THREE.MeshStandardMaterial({ color: "#8b8f94", roughness: 0.4, metalness: 0.7 }));
  heat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\nvarying float vUp;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvUp = position.z;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vUp;")
      .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\nfloat hot = 1.0 - smoothstep(0.0, 15.0, vUp);\ntotalEmissiveRadiance += mix(vec3(0.9, 0.1, 0.01), vec3(1.7, 0.75, 0.2), hot * hot) * hot * 1.5;");
  };
  kit.put(on, heat, turned([[0, 0], [0.7, 0.2], [1, 1], [3, 12], [3, 20], [3.6, 20.6], [3.6, 24]], 24));
  kit.put(on, "steel", turned([[3.6, 0], [4.6, 0.6], [4.6, 26], [5.4, 27], [5.4, 33]], 24), at(0, 0, 24));
  kit.put(on, "hole", rod(0.9, 0.5, 8), ...Array.from({ length: 6 }, (_, i) => at(0, 0, 40, [0, 0, 60 * i]).multiply(at(4.3, 0, 0, [0, 90, 0]))));
  kit.put(on, "black", turned(smooth([[5, 0], [11, 1], [11.4, 4], [8, 8], [7.6, 14], [8.6, 26], [8, 40], [7.8, 44]]), 32), at(0, 0, 56));
  for (let i = 0; i < 5; i++) kit.put(on, "rubber", turned([[8, 0], [9.2, 1], [8, 2]], 32), at(0, 0, 71 + 5 * i));
  const blue = kit.own(new THREE.MeshStandardMaterial({ color: "#1f7fc4", roughness: 0.4 }));
  kit.put(on, blue, turned(smooth([[7.6, 0], [8.4, 4], [8.8, 24], [8.2, 48], [6, 56], [3.4, 58], [0, 58]]), 32), at(0, 0, 99));
  kit.put(on, "black", turned([[3.4, 0], [3.2, 5], [2.2, 7], [0, 7]], 16), at(0, 0, 156));
  // It has no work of its own: it is held where it is, and what it melts sinks under it.
  return () => {};
}

function glue(kit: Kit, on: THREE.Group): Work {
  const clear = kit.own(new THREE.MeshPhysicalMaterial({ color: "#f4f0e4", roughness: 0.28, clearcoat: 0.5 }));
  kit.put(on, "red", turned([[0.7, 0], [1.1, 0], [3.2, 22], [3.8, 23], [8, 24], [8, 34], [7.4, 35], [0, 35]], 28));
  kit.put(on, "red", block(1, 1.1, 9, 0.3), ...Array.from({ length: 18 }, (_, i) => at(0, 0, 24.5, [0, 0, 20 * i]).multiply(at(8, 0, 0))));
  const bottle = new THREE.Group();
  on.add(bottle);
  kit.put(bottle, clear, turned(smooth([[7, 0], [7.4, 2], [12, 8], [14.6, 14], [15, 20], [15, 56], [14.4, 62], [11, 65], [0, 65]]), 40), at(0, 0, 35));
  const label = kit.own(new THREE.MeshStandardMaterial({ color: "#f2b21c", roughness: 0.5 }));
  kit.put(bottle, label, turned([[14.4, 0], [15.25, 0.2], [15.25, 30], [14.4, 30.2]], 40), at(0, 0, 58));
  kit.put(bottle, "black", turned([[15.2, 0], [15.35, 0.2], [15.35, 5], [15.2, 5.2]], 40), at(0, 0, 63), at(0, 0, 80));
  const drop = new THREE.Mesh(kit.own(new THREE.SphereGeometry(1.5, 16, 12).translate(0, 0, 0.6)), kit.own(new THREE.MeshPhysicalMaterial({ color: "#f7e7b4", roughness: 0.08, transparent: true, opacity: 0.85 })));
  on.add(drop);
  // Squeezed once a turn: the bottle gives, and a drop comes and stays behind.
  return (turns) => {
    const squeeze = Math.sin(Math.PI * turns) ** 2;
    bottle.scale.set(1 - 0.13 * squeeze, 1 + 0.05 * squeeze, 1);
    drop.scale.setScalar(Math.max(0.01, turns ? turns - Math.floor(turns) || 1 : 0));
  };
}

/** The head of an arbor press: a toothed ram that comes down on the origin, driven by a long lever. */
function press(kit: Kit, on: THREE.Group): Work {
  const green = kit.own(new THREE.MeshStandardMaterial({ color: "#2f5d50", roughness: 0.45, metalness: 0.1 }));
  kit.put(on, "steel", turned([[0, 0], [8, 0], [8.6, 0.6], [8.6, 5], [6, 7], [0, 7]], 32));
  kit.put(on, "ground", block(12, 12, 118, 0.6), at(0, 0, 7));
  kit.put(on, "hole", block(9, 0.6, 1.4, 0.1), ...Array.from({ length: 30 }, (_, i) => at(0, -6, 26 + i * 3)));
  const housing = new THREE.Group();
  on.add(housing);
  kit.put(housing, green, block(34, 30, 44, 4), at(0, 3, -22));
  // The neck it hangs from, cast in one with it, going back over the work and down behind.
  const neck = new THREE.Shape([[10, 20], [40, 24], [62, 14], [74, -8], [76, -30], [75, -42], [51, -42], [51, -34], [47, -24], [36, -17], [10, -20]].map(([y, z]) => new THREE.Vector2(y, z)));
  kit.put(housing, green, pulled(neck, 22, 2.5), at(-11, 0, 0, [90, 0, 90]));
  kit.put(housing, green, pulled([[14, 13], [40, 17], [57, 8], [66, -10], [67, -37], [60, -37], [60, -32], [53, -19], [40, -9], [14, -13]], 25, 1), at(-12.5, 0, 0, [90, 0, 90]));
  kit.put(housing, "steel", screwHead(3.4, 2.4), ...[-1, 1].flatMap((s) => [-13, 13].map((z) => at(s * 11, -12, z, [90, 0, 0]))));
  const lever = new THREE.Group();
  housing.add(lever);
  kit.put(lever, "steel", turned([[0, 0], [10, 0], [10, 11], [8.6, 13], [0, 13]], 28), at(17, 3, 0, [0, 90, 0]));
  kit.put(lever, "chrome", rod(3.2, 112, 18), at(24, 3, 0, [118, 0, 0]));
  kit.put(lever, "red", new THREE.SphereGeometry(8.5, 24, 16), at(24, 3 - 112 * Math.sin((118 * Math.PI) / 180), 112 * Math.cos((118 * Math.PI) / 180), [0, 0, 0]));
  lever.position.set(0, 0, 0);
  // Down in one turn of `turns` and up in the next: the lever comes over and the ram goes out under its housing.
  return (turns) => {
    const down = 0.5 - 0.5 * Math.cos(Math.PI * turns);
    housing.position.z = 48 + 26 * down;
    lever.rotation.x = -1.25 + 1.2 * down;
    lever.position.y = 3 - 3 * Math.cos(lever.rotation.x);
    lever.position.z = -3 * Math.sin(lever.rotation.x);
  };
}

/** Flush cutters, their jaws meeting at the origin. */
function cutters(kit: Kit, on: THREE.Group): Work {
  const pivot = 25;
  const sides = [-1, 1].map((s) => {
    const side = new THREE.Group();
    side.position.z = pivot;
    on.add(side);
    const m = (points: Array<[number, number]>) => (s > 0 ? points : points.map(([x, y]) => [-x, y] as [number, number]).reverse());
    const lie = (y: number) => at(0, y, 0, [90, 0, 0]);
    // Jaw, joint and shank in one, as they are forged; the two cross at the joint, one behind the other.
    kit.put(side, "steel", pulled(m([[0.05, -pivot], [1.6, -pivot + 1], [7, -14], [8.6, -6], [8.4, 4], [5.5, 10], [-2, 9], [-6, 4], [-4, -5], [0.05, -9]]), 5, 0.4), lie(s > 0 ? 0.2 : 5.2));
    // Past the joint each goes on to the other side, so closing the grips closes the jaws.
    kit.put(side, "steel", pulled(m([[-8, 3], [2, 6], [-2.6, 22], [-8.4, 22], [-8.6, 10]]), 7, 0.6), lie(3.5));
    const grip = new THREE.CatmullRomCurve3([[5.8, 0, 16], [9.4, 0, 30], [12.5, 0, 52], [12, 0, 78], [8.4, 0, 101]].map(([x, y, z]) => new THREE.Vector3(-s * x!, y, z)));
    kit.put(side, "red", new THREE.TubeGeometry(grip, 26, 4.7, 14).scale(1, 1.25, 1));
    kit.put(side, "red", new THREE.SphereGeometry(4.7, 14, 10).scale(1, 1.25, 1), at(-s * 8.4, 0, 101), at(-s * 5.8, 0, 16));
    return side;
  });
  kit.put(on, "steel", turned([[0, 0], [4.6, 0], [4.6, 1.2], [3.4, 1.8], [0, 1.8]], 24), at(0, -4.9, pivot, [90, 0, 0]));
  kit.put(on, "hole", spot(1.5, 6), at(0, -6.8, pivot, [90, 0, 0]));
  // Open at rest, and through the wire halfway round.
  return (turns) => {
    const open = 0.2 * Math.cos(Math.PI * turns) ** 2;
    sides.forEach((side, i) => void (side.rotation.y = (i ? 1 : -1) * -open));
  };
}

/** A hammer, its face on the origin and its handle out to the side; swung from the far end of the handle. */
function hammer(kit: Kit, on: THREE.Group): Work {
  const swing = new THREE.Group();
  const reach = 138;
  swing.position.x = reach;
  on.add(swing);
  const x = -reach;
  const forged = kit.own(new THREE.MeshStandardMaterial({ color: "#5b6067", roughness: 0.4, metalness: 0.85 }));
  kit.put(swing, "chrome", turned([[0, 0], [9.4, 0], [10.4, 1], [10.4, 7], [8.4, 9.5], [0, 9.5]], 32), at(x, 0, 0));
  kit.put(swing, forged, turned([[8.4, 0], [7, 5], [7, 11]], 28), at(x, 0, 9));
  kit.put(swing, forged, block(21, 19, 22, 2.4), at(x, 0, 18));
  kit.put(swing, forged, pulled([[-9, 0], [9, 0], [4, 19], [1.4, 25], [-1.4, 25], [-4, 19]], 17, 0.8), at(x, 8.5, 39.4, [90, 0, 0]));
  const ash = kit.own(new THREE.MeshStandardMaterial({ color: "#b98149", roughness: 0.5 }));
  const handle = turned(smooth([[0, 0], [5, 0], [5.6, 4], [5.4, 24], [4.8, 48], [6.2, 86], [7.4, 122], [6.8, 142], [4, 147], [0, 147]]), 28).scale(1.25, 0.86, 1);
  kit.put(swing, ash, handle, at(x - 12, 0, 29, [0, 90, 0]));
  kit.put(swing, "steel", block(1.6, 7, 0.6, 0.1), at(x - 11.8, 0, 26, [0, -90, 0]));
  return (turns) => void (swing.rotation.y = 0.5 * Math.sin(Math.PI * turns) ** 2);
}

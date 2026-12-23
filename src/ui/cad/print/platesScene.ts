import * as THREE from "three";
import { featureLines } from "../measure";
import type { PlatesMesh } from "../mesh";
import type { Stage } from "../onStage";
import { token } from "../viewportState";
import { ASIDE, lamps, lookOf, rectangle, Slab } from "./slab";

/**
 * The plates as they go to the slicer, side by side on the stage: the one
 * chosen in its own color and the rest dimmed, each with its number at its
 * front right corner, the pieces on them where they print in the colors they
 * print in, and where a plate that changes filament prints its prime tower.
 * A click chooses a plate, or a piece with its plate; a second turns the
 * view to that plate.
 */

/** How much of a piece's color shows on a plate beside the one chosen. */
const DIMMED = 0.75;

/** A plate's number, of the plate's width, and how far past its corner it stands. */
const NUMBER = { size: 0.13, gap: 0.02 };

/** What the prime tower prints in, as the layers show it (toolpaths.ts). */
const TOWER = "#b3e3ab";

/** The room shown round a print no printer is picked for, mm. */
const AROUND = 20;

interface Piece {
  mesh: THREE.Mesh;
  key: string;
  plate: number;
}

type Met = { plate: number; piece?: string };

export class PlatesScene {
  readonly scene = new THREE.Scene();
  readonly box = new THREE.Box3();
  /** Told what a click chose. */
  onChoose: ((met: Met) => void) | undefined;
  private stage: Stage | null = null;
  private readonly slabs: Array<{ slab: Slab; number: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>; box: THREE.Box3 }>;
  private pieces: Piece[] = [];
  /** What the pieces now on the plates are drawn with, made anew with them. */
  private laid: Array<{ dispose(): void }> = [];
  private readonly on = new THREE.Group();
  private readonly materials: Record<"plain" | "aside" | "chosen" | "over", THREE.MeshStandardMaterial>;
  private chosen: Met = { plate: 0 };
  private surface: string | undefined;
  private over_: Piece | null = null;

  /** The plates `mesh` lays out, of a printer's bed, mm, where one is picked, and nothing on them yet (`put`). */
  constructor(mesh: PlatesMesh, bed: readonly number[] | undefined) {
    this.scene.add(...lamps(), this.on);

    const coat = (over: THREE.MeshStandardMaterialParameters = {}) => new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.05, roughness: 0.54, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, ...over });
    const select = token("--select", "#b08cff");
    this.materials = {
      plain: coat(),
      aside: coat({ color: new THREE.Color(DIMMED, DIMMED, DIMMED) }),
      chosen: coat({ emissive: select, emissiveIntensity: 0.45 }),
      over: coat({ emissive: select, emissiveIntensity: 0.18 }),
    };

    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    const { min, max } = mesh.geometry.boundingBox!;
    this.slabs = mesh.plates.map(({ origin }, i) => {
      // With no printer there is no bed: some room round what is printed.
      const from: [number, number] = bed ? origin : [min.x - AROUND, min.y - AROUND];
      const size: [number, number] = bed ? [bed[0]!, bed[1]!] : [max.x - min.x + 2 * AROUND, max.y - min.y + 2 * AROUND];
      const slab = new Slab(rectangle(from, size), ASIDE);
      const number = numbered(i + 1, NUMBER.size * size[0]);
      number.position.set(from[0] + size[0] * (1 + NUMBER.gap) + number.geometry.parameters.width / 2, from[1] + number.geometry.parameters.height / 2, 0);
      if (mesh.plates.length > 1) this.scene.add(number);
      this.scene.add(slab.group);
      return { slab, number, box: new THREE.Box3(new THREE.Vector3(from[0], from[1], 0), new THREE.Vector3(from[0] + size[0], from[1] + size[1], 1)) };
    });
  }

  /** The pieces where they print now, in place of those that were: the plates stay, and the view of them. */
  put({ geometry, groups, edges, pieces, plates }: PlatesMesh): void {
    this.clear();
    const index = geometry.getIndex()!.array as Uint32Array;
    const at = geometry.getAttribute("position").array as Float32Array;
    const of = pieces.map(() => [] as Array<{ start: number; count: number }>);
    for (const g of groups) of[g.body]?.push(g);
    this.pieces = pieces.map(({ key, plate }, i) => {
      // Every piece draws from the one set of points, by its own triangles: each can be lit, dimmed and met on its own.
      const shape = new THREE.BufferGeometry();
      for (const name of ["position", "normal", "color"]) shape.setAttribute(name, geometry.getAttribute(name));
      const own = new Uint32Array(of[i]!.reduce((n, g) => n + g.count, 0));
      const box = new THREE.Box3();
      const point = new THREE.Vector3();
      let n = 0;
      for (const { start, count } of of[i]!)
        for (let k = start; k < start + count; k++) {
          const v = index[k]!;
          own[n++] = v;
          box.expandByPoint(point.fromArray(at, 3 * v));
        }
      shape.setIndex(new THREE.BufferAttribute(own, 1));
      shape.boundingBox = box;
      shape.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(shape, this.materials.plain);
      this.laid.push(shape);
      this.on.add(mesh);
      return { mesh, key, plate };
    });
    const { lines } = featureLines(geometry, edges);
    const ink = new THREE.LineBasicMaterial({ color: 0x08090b, transparent: true, opacity: 0.6 });
    this.on.add(new THREE.LineSegments(lines, ink));
    this.laid.push(geometry, lines, ink);
    plates.forEach(({ origin, tower }) => {
      if (!tower) return;
      // Where it goes, and not how it stands: its depth is the slicer's, and its height the plate's last change of filament.
      const [x, y, width] = tower;
      const floor = new THREE.PlaneGeometry(width, width);
      floor.translate(origin[0] + x + width / 2, origin[1] + y + width / 2, 0.06);
      const paint = new THREE.MeshBasicMaterial({ color: TOWER, transparent: true, opacity: 0.32, depthWrite: false });
      const rim = new THREE.EdgesGeometry(floor);
      const line = new THREE.LineBasicMaterial({ color: TOWER });
      this.on.add(new THREE.Mesh(floor, paint), new THREE.LineSegments(rim, line));
      this.laid.push(floor, paint, rim, line);
    });
    this.box.makeEmpty();
    for (const { box, number } of this.slabs) {
      this.box.union(box);
      if (number.parent) this.box.expandByObject(number);
    }
    for (const { mesh } of this.pieces) this.box.union(mesh.geometry.boundingBox!);
    this.paint();
  }

  /** Show another plate, and piece, as the one chosen, and the plates as the build plate of that name. */
  choose(chosen: Met, surface: string | undefined): void {
    this.chosen = chosen;
    this.surface = surface;
    this.paint();
  }

  private paint(): void {
    this.slabs.forEach(({ slab, number }, i) => {
      const mine = i === this.chosen.plate;
      slab.look(mine ? lookOf(this.surface) : ASIDE, mine && this.slabs.length > 1 ? `#${token("--accent", "#57b6f5").getHexString()}` : undefined);
      number.material.opacity = mine ? 1 : 0.35;
    });
    for (const piece of this.pieces) {
      const mine = piece.plate === this.chosen.plate;
      piece.mesh.material = mine && piece.key && piece.key === this.chosen.piece ? this.materials.chosen : piece === this.over_ ? this.materials.over : mine ? this.materials.plain : this.materials.aside;
    }
    this.stage?.redraw();
  }

  /** What a ray meets first: a piece, with its plate, or a plate. */
  private met(ray: THREE.Raycaster): { plate: number; piece?: Piece } | null {
    const [hit] = ray.intersectObjects([...this.pieces.map((p) => p.mesh), ...this.slabs.map((s) => s.slab.face)], false);
    if (!hit) return null;
    const piece = this.pieces.find((p) => p.mesh === hit.object);
    return piece ? { plate: piece.plate, piece } : { plate: this.slabs.findIndex((s) => s.slab.face === hit.object) };
  }

  readonly attach = (stage: Stage | null): void => {
    this.stage = stage;
  };

  readonly over = (ray: THREE.Raycaster | null): boolean => {
    const met = ray && this.met(ray);
    const piece = met?.piece ?? null;
    if (piece !== this.over_) {
      this.over_ = piece;
      this.paint();
    }
    return !!met;
  };

  readonly click = (ray: THREE.Raycaster, twice: boolean): void => {
    const met = this.met(ray);
    if (!met) return;
    this.onChoose?.({ plate: met.plate, ...(met.piece?.key ? { piece: met.piece.key } : {}) });
    if (twice) this.frame(met.plate);
  };

  /** Turn the view to one plate, with what stands on it. */
  frame(plate: number): void {
    const box = this.slabs[plate]?.box.clone();
    if (!box) return;
    for (const p of this.pieces) if (p.plate === plate) box.union(p.mesh.geometry.boundingBox!);
    this.stage?.frame(box);
  }

  private clear(): void {
    this.on.clear();
    for (const made of this.laid) made.dispose();
    this.laid = [];
    this.pieces = [];
    this.over_ = null;
  }

  dispose(): void {
    this.clear();
    for (const { slab, number } of this.slabs) {
      slab.dispose();
      number.material.map?.dispose();
      number.material.dispose();
      number.geometry.dispose();
    }
    for (const material of Object.values(this.materials)) material.dispose();
  }
}

/** A plate's number as it lies on the floor beside it, `height` mm tall: "01". */
function numbered(n: number, height: number): THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 160;
  const pen = canvas.getContext("2d")!;
  pen.font = `700 150px ${getComputedStyle(document.documentElement).getPropertyValue("--font-ui") || "sans-serif"}`;
  pen.textAlign = "center";
  pen.textBaseline = "middle";
  pen.fillStyle = "#eceae4";
  pen.fillText(String(n).padStart(2, "0"), canvas.width / 2, canvas.height / 2 + 8);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return new THREE.Mesh(new THREE.PlaneGeometry((height * canvas.width) / canvas.height, height), new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false }));
}

import * as THREE from "three";
import type { Work } from "../spread";
import { at, block, cable, dice, during, hex, Kit, pulled, ring, rod, screwHead, tile, turned } from "./kit";
import type { Machine, PieceLoad } from "./workshop";

/** When the cutter is in the block. */
const CUT = [0.05, 0.93] as const;
/** The most passes it goes down in: each is the whole block gone over once. */
const PASSES = 12;

/** A small mill: a block held on its table, and a spindle on a bridge that takes away all that is not the piece, a pass at a time from the top. */
export function* makeMill(load: PieceLoad): Work<Machine> {
  const kit = new Kit();
  let committed = false;
  try {
    const object = new THREE.Group();
    const body = new THREE.Group();
    object.add(body);
    load.geometry.computeBoundingBox();
    const size = load.geometry.boundingBox!.getSize(new THREE.Vector3());
    const cutter = THREE.MathUtils.clamp(Math.min(size.x, size.y) * 0.09, 2, 6);
    const spare = 2.4 * cutter;
    const [bx, by] = [size.x + 2 * spare, size.y + 2 * spare];
    const block0 = size.z + 1.5;
    const [w, d] = [Math.max(230, bx + 110), Math.max(200, by + 110)];
    const [wide, deep] = [w + 90, d + 90];
    const table = 78;
    const floor = 6;
    const seat = table + 24 + floor;
    body.position.x = -wide / 2 - 10;

    // Cast base, slotted table, and two jaws on the block's skirt.
    kit.put(body, "dark", block(wide, deep, 44, 7), at(0, 0, 12));
    kit.put(body, "rubber", rod(18, 13), ...[-1, 1].flatMap((s) => [-1, 1].map((e) => at(s * (wide / 2 - 34), e * (deep / 2 - 34), 0))));
    kit.put(body, "blue", block(w - 10, d - 20, 12, 2), at(0, 0, 54));
    const slots = Math.max(4, Math.round(d / 36));
    const strip = d / slots;
    for (let i = 0; i < slots; i++) kit.put(body, "ground", block(w, strip - 7, 12, 0.8), at(0, -d / 2 + strip * (i + 0.5), table - 12));
    kit.put(body, "dark", block(w - 1, d - 4, 6, 0.4), at(0, 0, table - 12));
    kit.put(body, "satin", block(bx + 30, by + 4, 24, 1.6), at(0, 0, table));
    for (const s of [-1, 1]) {
      kit.put(body, "blue", block(24, Math.min(by, 90) + 16, 21, 2.4), at(s * (bx / 2 + 27), 0, table));
      kit.put(body, "steel", block(7, Math.min(by, 90) + 10, 10, 1), at(s * (bx / 2 + 12), 0, table + 21));
      kit.put(body, "steel", hex(11, 6), at(s * (bx / 2 + 27), 0, table + 21));
    }
    kit.put(body, "steel", rod(6, 30, 20), at(bx / 2 + 39, 0, table + 10, [0, 90, 0]));
    yield;

    // The bridge the spindle hangs from, on rails at the table's sides.
    const clear = seat + block0 + 28;
    const aside = wide / 2 - 17;
    const cross = clear + 66;
    for (const s of [-1, 1]) {
      kit.put(body, "satin", block(12, deep - 20, 9, 1), at(s * aside, 0, 56));
      kit.put(body, "dark", block(20, deep - 14, 5, 1), at(s * aside, 0, 54));
    }
    const bridge = new THREE.Group();
    body.add(bridge);
    for (const s of [-1, 1]) {
      const cheek = pulled([[-34, 0], [40, 0], [40, 26], [24, 52], [24, cross + 24 - 62], [-22, cross + 24 - 62], [-22, 52], [-34, 26]], 14, 1.4);
      kit.put(bridge, "white", cheek, at(s * aside - 7, 0, 62, [90, 0, 90]));
      kit.put(bridge, "steel", screwHead(3.6, 2.6), ...[14, 34].flatMap((z) => [-12, 14].map((y) => at(s * aside + 7 * s, y, cross - 30 + z, [0, 90 * s, 0]))));
    }
    kit.put(bridge, "blue", block(2 * aside - 14, 34, 64, 3), at(0, 2, cross - 40));
    for (const z of [-28, 12]) kit.put(bridge, "satin", block(2 * aside - 26, 7, 11, 1), at(0, -18, cross + z));
    kit.put(bridge, "chrome", rod(5, 2 * aside - 30, 18), at(-aside + 15, -18, cross - 5, [0, 90, 0]));
    yield;
    const slide = new THREE.Group();
    bridge.add(slide);
    kit.put(slide, "dark", block(74, 14, 92, 2.4), at(0, -29, cross - 48));
    kit.put(slide, "steel", screwHead(3.2, 2.2), ...[-1, 1].flatMap((s) => [-38, 34].map((z) => at(s * 30, -36, cross + z, [90, 0, 0]))));
    kit.put(slide, "black", block(34, 34, 36, 2.4), at(0, -34, cross + 44));
    kit.put(slide, "satin", block(36, 36, 5, 1), at(0, -34, cross + 44), at(0, -34, cross + 78));
    yield;

    // The spindle, its tip where the cutter ends.
    const spindle = new THREE.Group();
    slide.add(spindle);
    spindle.position.y = -72;
    const stick = Math.max(24, 0.55 * size.z + 14);
    kit.put(spindle, "satin", ring(24, 38, 22, 40), at(0, 0, stick + 48));
    kit.put(spindle, "satin", block(60, 26, 22, 1.6), at(0, 26, stick + 48));
    kit.put(spindle, "chrome", turned([[0, 0], [13, 0], [20, 7], [24, 12], [24, 104], [21, 108], [0, 108]], 40), at(0, 0, stick + 16));
    kit.put(spindle, "blue", turned([[24.4, 30], [24.4, 66]], 40), at(0, 0, stick + 40));
    kit.put(spindle, "black", rod(9, 14, 20), at(0, 0, stick + 122));
    kit.put(spindle, "black", cable([[0, 0, stick + 134], [2, 6, stick + 160], [20, 40, stick + 176], [60, 80, stick + 130]], 4.4));
    const turning = new THREE.Group();
    spindle.add(turning);
    kit.put(turning, "steel", hex(17, 10), at(0, 0, stick + 6));
    kit.put(turning, "steel", turned([[cutter * 0.5 + 0.6, 0], [6.4, 2.4], [6.4, 6]], 20), at(0, 0, stick));
    kit.put(turning, "steel", rod(cutter * 0.5, stick - 10, 14), at(0, 0, 11));
    kit.put(turning, "brass", twisted(cutter * 0.5, Math.min(stick - 6, 22)));
    yield;
    kit.join();
    yield;

    // The block as it is at any moment: all that is under this pass, with the skirt the jaws hold, and of this pass the rows still to come and what is left of the row the cutter is on.
    const raw = kit.own(new THREE.MeshStandardMaterial({ color: load.color, roughness: 0.42, metalness: 0.35, map: tile(passes, 24) }));
    const stock = new THREE.Group();
    stock.position.z = seat;
    body.add(stock);
    const bit = kit.own(new THREE.BoxGeometry(1, 1, 1).translate(0.5, 0.5, 0.5));
    const slabs = Array.from({ length: 3 }, () => {
      const slab = new THREE.Mesh(bit.clone(), raw);
      kit.own(slab.geometry);
      slab.castShadow = slab.receiveShadow = true;
      stock.add(slab);
      return slab;
    });
    const lay = (slab: THREE.Mesh, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
      slab.visible = x1 - x0 > 0.01 && y1 - y0 > 0.01 && z1 - z0 > 0.01;
      if (!slab.visible) return;
      const [at, uv] = [slab.geometry.getAttribute("position"), slab.geometry.getAttribute("uv")];
      const from = bit.getAttribute("position");
      const n = bit.getAttribute("normal");
      for (let i = 0; i < at.count; i++) {
        const [x, y, z] = [from.getX(i) ? x1 : x0, from.getY(i) ? y1 : y0, from.getZ(i) ? z1 : z0];
        at.setXYZ(i, x, y, z);
        uv.setXY(i, n.getX(i) ? y : x, n.getZ(i) ? y : z);
      }
      at.needsUpdate = uv.needsUpdate = true;
      slab.geometry.computeBoundingSphere();
    };

    const made = new THREE.Group();
    made.position.z = seat;
    const own = kit.own(new THREE.MeshStandardMaterial({ roughness: 0.36, metalness: 0.35, vertexColors: !!load.geometry.getAttribute("color"), ...(load.geometry.getAttribute("color") ? {} : { color: load.color }) }));
    const piece = new THREE.Mesh(load.geometry, own);
    piece.castShadow = piece.receiveShadow = true;
    made.add(piece);
    body.add(made);
    yield;

    // Chips, more of them the longer it cuts.
    const roll = dice(17);
    const chips = kit.own(new THREE.MeshStandardMaterial({ color: load.color, roughness: 0.35, metalness: 0.5, side: THREE.DoubleSide }));
    const heap = new THREE.InstancedMesh(kit.own(new THREE.TorusGeometry(1.6, 0.35, 4, 7, 4)), chips, 260);
    for (let i = 0; i < heap.count; i++) {
      const a = 2 * Math.PI * roll();
      const far = 1.05 + 0.5 * roll() ** 2;
      heap.setMatrixAt(i, at((bx / 2 + 8) * far * Math.cos(a) * 1.2, (by / 2 + 10) * far * Math.sin(a) * 1.2, table + (Math.abs(Math.cos(a)) * bx * 0.6 * far < bx / 2 + 15 && Math.abs(Math.sin(a)) * by * 0.6 * far < by / 2 + 2 ? 25 : 1), [360 * roll(), 360 * roll(), 360 * roll()]));
    }
    heap.castShadow = true;
    kit.own(heap);
    body.add(heap);
    const chipsWhole = heap.count;

    const over = new Heights(load.geometry, bx, by, cutter * 0.55);
    const passesDown = Math.max(3, Math.min(PASSES, Math.ceil(block0 / 3)));
    const drop = block0 / passesDown;
    const rows = Math.max(4, Math.round(by / (1.5 * cutter)));
    const step = by / rows;
    const pose = (p: number) => {
      const q = THREE.MathUtils.clamp((p - CUT[0]) / (CUT[1] - CUT[0]), 0, 1) * passesDown;
      const pass = Math.min(passesDown - 1, Math.floor(q));
      const row = Math.min(rows - 1, Math.floor((q - pass) * rows));
      const along = Math.min(1, (q - pass) * rows - row);
      const [high, low] = [block0 - pass * drop, Math.max(0, block0 - (pass + 1) * drop)];
      // There and back: every other row the other way, and every other pass from the back.
      const turn = pass % 2 ? -1 : 1;
      const right = row % 2 === 0;
      const y0 = turn * (-by / 2 + row * step);
      const y1 = turn * (-by / 2 + (row + 1) * step);
      const x = right ? -bx / 2 + along * bx : bx / 2 - along * bx;
      const [near, far] = [Math.min(y0, y1), Math.max(y0, y1)];
      // One in the other and not side by side: two solids that only touch show a hairline between them.
      const [from, to] = q === 0 ? [-by / 2, by / 2] : turn > 0 ? [far, by / 2] : [-by / 2, near];
      lay(slabs[0]!, -bx / 2, bx / 2, -by / 2, by / 2, -floor, low);
      lay(slabs[1]!, -bx / 2, bx / 2, from, to, 0, high);
      if (q === 0) slabs[2]!.visible = false;
      else lay(slabs[2]!, right ? x : -bx / 2, right ? bx / 2 : x, turn > 0 || from === to ? near : near - 0.5, turn > 0 && from !== to ? far + 0.5 : far, 0, high);
      const y = (near + far) / 2;
      const away = 1 - during(p, 0, CUT[0]) + during(p, CUT[1], 1);
      const tip = Math.max(low, over.at(x, y)) + away * (18 + 0.3 * size.z);
      bridge.position.y = THREE.MathUtils.lerp(y, by / 2 + 40, away) + 72;
      slide.position.x = x;
      spindle.position.z = seat + tip;
      turning.rotation.z = p * 2600;
      heap.count = Math.round((chipsWhole * Math.max(0, p - CUT[0])) / (CUT[1] - CUT[0]));
      if (heap.count > chipsWhole) heap.count = chipsWhole;
    };
    pose(0);
    const box = new THREE.Box3(new THREE.Vector3(-wide - 20, -deep / 2, 0), new THREE.Vector3(0, deep / 2 + 50, cross + 142));
    const work = new THREE.Box3(new THREE.Vector3(-bx / 2, -by / 2, table), new THREE.Vector3(bx / 2, by / 2, seat + block0 + 20)).translate(body.position);
    committed = true;
    return { object, box, work, made, pose, dispose: () => kit.dispose() };
  } finally {
    if (!committed) kit.dispose();
  }
}

/** How high the piece is under a cutter `r` round, anywhere over it: how low the cutter may go. */
class Heights {
  private readonly cells = 96;
  private readonly top = new Float32Array(96 * 96);
  private readonly w: number;
  private readonly d: number;

  constructor(geometry: THREE.BufferGeometry, w: number, d: number, r: number) {
    [this.w, this.d] = [w, d];
    const p = geometry.getAttribute("position");
    const n = this.cells;
    const low = new Float32Array(n * n);
    const corner = (i: number) => (geometry.index ? geometry.index.getX(i) : i);
    for (let t = 0; t < (geometry.index?.count ?? p.count); t += 3) {
      const [a, b, c] = [corner(t), corner(t + 1), corner(t + 2)].map((v) => [((p.getX(v) + w / 2) / w) * n, ((p.getY(v) + d / 2) / d) * n, p.getZ(v)] as const) as [Point, Point, Point];
      const twice = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (twice <= 1e-9) continue;
      for (let y = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))); y <= Math.min(n - 1, Math.max(a[1], b[1], c[1])); y++)
        for (let x = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))); x <= Math.min(n - 1, Math.max(a[0], b[0], c[0])); x++) {
          const [u, v] = [x + 0.5, y + 0.5];
          const wa = ((b[0] - u) * (c[1] - v) - (b[1] - v) * (c[0] - u)) / twice;
          const wb = ((c[0] - u) * (a[1] - v) - (c[1] - v) * (a[0] - u)) / twice;
          const wc = 1 - wa - wb;
          if (wa < -0.01 || wb < -0.01 || wc < -0.01) continue;
          low[y * n + x] = Math.max(low[y * n + x]!, wa * a[2] + wb * b[2] + wc * c[2]);
        }
    }
    const [rx, ry] = [Math.ceil((r / w) * n), Math.ceil((r / d) * n)];
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        let most = 0;
        for (let j = Math.max(0, y - ry); j <= Math.min(n - 1, y + ry); j++) for (let i = Math.max(0, x - rx); i <= Math.min(n - 1, x + rx); i++) most = Math.max(most, low[j * n + i]!);
        this.top[y * n + x] = most;
      }
  }

  at(x: number, y: number): number {
    const n = this.cells;
    const cell = (v: number, whole: number) => THREE.MathUtils.clamp(Math.floor(((v + whole / 2) / whole) * n), 0, n - 1);
    return this.top[cell(y, this.d) * n + cell(x, this.w)]!;
  }
}

type Point = readonly [number, number, number];

/** An end mill's cutting end, `r` round: four edges wound up it. */
function twisted(r: number, h: number): THREE.BufferGeometry {
  const outline = Array.from({ length: 24 }, (_, i) => {
    const a = (i * Math.PI) / 12;
    const out = r * (0.66 + 0.34 * Math.max(0, 1 - ((i % 6) / 6) * 1.5));
    return [out * Math.cos(a), out * Math.sin(a)] as const;
  });
  const shape = new THREE.ExtrudeGeometry(new THREE.Shape(outline.map(([x, y]) => new THREE.Vector2(x, y))), { depth: h, steps: 14, bevelEnabled: false });
  const p = shape.getAttribute("position");
  for (let i = 0; i < p.count; i++) {
    const a = (p.getZ(i) / h) * 3.4;
    const [x, y] = [p.getX(i), p.getY(i)];
    p.setXY(i, x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a));
  }
  shape.computeVertexNormals();
  return shape;
}

/** The marks a cutter leaves: arcs, one over the next, row by row. */
function passes(pen: CanvasRenderingContext2D, side: number): void {
  pen.fillStyle = "#e6e6e6";
  pen.fillRect(0, 0, side, side);
  const roll = dice(19);
  const r = side / 4;
  pen.lineWidth = 2;
  for (let row = 0; row < 2; row++)
    for (let i = 0; i < 64; i++) {
      const v = roll() < 0.5 ? 255 : 165;
      pen.strokeStyle = `rgba(${v},${v},${v},${0.12 + 0.16 * roll()})`;
      for (const shift of [-side, 0, side]) {
        pen.beginPath();
        pen.arc(shift + (i * side) / 64, (row + 0.5) * 2 * r, r, -Math.PI / 2, Math.PI / 2);
        pen.stroke();
      }
    }
}

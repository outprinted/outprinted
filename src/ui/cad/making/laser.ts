import * as THREE from "three";
import type { Work } from "../spread";
import { fades } from "./fading";
import { at, block, cable, dice, during, hex, Kit, pulled, rod, rounded, screwHead, slotted, spot, tile, turned } from "./kit";
import { Sheet } from "./sheet";
import type { Machine, PieceLoad } from "./workshop";

/** When the head is over the work, and when the piece comes up out of the sheet. */
const CUT = [0.07, 0.86] as const;
const LIFT = [0.89, 1] as const;
/** How far over the sheet the head stands, for the cut to be seen under it. */
const STANDS = 26;

/** A laser cutter: a honeycomb bed in a low frame, and a head on a beam that burns the piece's outline through a sheet. */
export function* makeLaser(load: PieceLoad): Work<Machine> {
  const kit = new Kit();
  let committed = false;
  try {
    const object = new THREE.Group();
    const body = new THREE.Group();
    object.add(body);
    const sheet = yield* Sheet.of(kit, load, 18, true);
    const { x: px, y: py, z: thick } = sheet.size;
    const [w, d] = [Math.max(200, px + 90), Math.max(170, py + 80)];
    const [wide, deep] = [w + 116, d + 110];
    const bed = 46;
    body.position.x = -wide / 2 - 8;

    // The tray: a dark tub, a comb of cells that holds the sheet up, a bright rim round it.
    kit.put(body, "dark", block(wide, deep, 30, 4), at(0, 0, 10));
    kit.put(body, "rubber", rod(15, 11), ...[-1, 1].flatMap((s) => [-1, 1].map((e) => at(s * (wide / 2 - 26), e * (deep / 2 - 26), 0))));
    const comb = kit.own(new THREE.MeshStandardMaterial({ color: "#8b8f96", roughness: 0.5, metalness: 0.6, map: tile(cells, 48) }));
    kit.put(body, comb, block(w + 6, d + 6, 5, 0.4), at(0, 0, bed - 5));
    for (const s of [-1, 1]) {
      kit.put(body, "satin", block(w + 22, 8, 9, 1), at(0, s * (d / 2 + 7), bed - 7));
      kit.put(body, "satin", block(8, d + 6, 9, 1), at(s * (w / 2 + 7), 0, bed - 7));
    }
    const vents = Math.floor(wide / 3 / 8);
    kit.put(body, "hole", block(3.4, 0.6, 14, 0.2), ...Array.from({ length: vents }, (_, i) => at(-wide / 2 + 30 + i * 8, -deep / 2 - 0.1, 18)));
    // Its panel, its stop button and the lamp that says the beam is on.
    kit.put(body, "black", block(84, 5, 20, 1.4), at(wide / 2 - 70, -deep / 2 - 1.5, 15));
    kit.put(body, "blueLight", block(30, 0.4, 2, 0.1), at(wide / 2 - 90, -deep / 2 - 4.2, 26));
    kit.put(body, "greenLight", spot(2.4), at(wide / 2 - 62, -deep / 2 - 4.1, 25, [90, 0, 0]));
    kit.put(body, "amberLight", rod(6, 0.6, 20), at(wide / 2 - 46, -deep / 2 - 3.8, 25, [90, 0, 0]));
    kit.put(body, "red", turned([[0, 0], [5, 0], [5, 3], [8, 4], [8.6, 7], [6, 9.4], [0, 10]], 24), at(wide / 2 - 46, -deep / 2 - 4, 25, [90, 0, 0]));
    yield;

    // Two rails, and the beam that runs on them.
    const rails = bed + 26 + thick;
    const aside = wide / 2 - 19;
    const frame = [-1, 1].map((s) => {
      const side = new THREE.Group();
      body.add(side);
      kit.put(side, "anodized", slotted(24, deep - 8), at(s * aside, deep / 2 - 4, rails, [90, 0, 0]));
      kit.put(side, "satin", block(30, 6, 34 + rails - bed, 1.4), at(s * aside, -deep / 2 + 5, 38), at(s * aside, deep / 2 - 5, 38));
      kit.put(side, "steel", screwHead(3, 2), at(s * aside, -deep / 2 + 2, rails, [90, 0, 0]));
      kit.put(side, "black", block(5, deep - 24, 1.6, 0.3), at(s * aside, 0, rails + 13));
      return side;
    });
    const gantry = new THREE.Group();
    body.add(gantry);
    kit.put(gantry, "anodized", slotted(24, 2 * aside - 34), at(-aside + 17, 30, rails + 16, [0, 90, 0]));
    kit.put(gantry, "satin", block(2 * aside - 40, 3, 7, 0.6), at(0, 16.6, rails + 12.5));
    for (const s of [-1, 1]) {
      kit.put(gantry, "red", pulled(rounded(52, 44, 6), 5, 0.8), at(s * (aside - 14) - 2.5, 30, rails + 10, [90, 0, 90]));
      kit.put(gantry, "black", rod(8, 6, 20), ...[-1, 1].map((e) => at(s * (aside - 4), 30 + 15 * e, rails + 20, [0, 90, 0])));
      kit.put(gantry, "steel", hex(7, 3), ...[-1, 1].map((e) => at(s * (aside - 20) + (s < 0 ? 0 : -3), 30 + 15 * e, rails + 20, [0, 90, 0])));
    }
    kit.put(gantry, "black", block(28, 28, 32, 2), at(aside - 14, 52, rails + 2));
    yield;

    // The head: a finned block with a lens in it, a shield that takes the glare, and what it burns with.
    const head = new THREE.Group();
    gantry.add(head);
    kit.put(head, "red", pulled(rounded(38, 56, 5), 5, 0.8), at(0, 15, 24, [90, 0, 0]));
    kit.put(head, "black", block(29, 27, 50, 2.4), at(0, -5, 1));
    kit.put(head, "dark", block(31, 29, 2, 0.4), ...Array.from({ length: 7 }, (_, i) => at(0, -5, 13 + i * 5)));
    kit.put(head, "satin", block(20, 0.8, 7, 0.3), at(0, -18.9, 43.4));
    kit.put(head, "amberLight", block(7, 0.5, 1.4, 0.2), at(-4, -19.4, 46));
    kit.put(head, "brass", turned([[1.2, -17], [2.4, -17], [7, -4], [7, 1], [0, 1]], 24), at(0, -5, 0));
    const glass = kit.own(new THREE.MeshPhysicalMaterial({ color: "#ff7a1f", roughness: 0.12, transparent: true, opacity: 0.3, side: THREE.DoubleSide, depthWrite: false }));
    kit.put(head, glass, turned([[13, -10], [13, 2]], 28), at(0, -5, 0));
    kit.put(head, "black", cable([[6, 0, 50], [12, 14, 80], [28, 32, 54], [40, 36, 20]], 2.2));
    yield;
    kit.join();
    for (const side of frame) fades(kit, side, new THREE.Vector3(0, 0, bed), Math.hypot(wide, deep) / 2);
    yield;

    // The light itself: a thread from the lens and a flare where it lands.
    const spark = new THREE.Group();
    body.add(spark);
    const beam = new THREE.Mesh(kit.own(rod(0.35, STANDS - 17, 8, 0)), kit.own(new THREE.MeshBasicMaterial({ color: "#8fd0ff", transparent: true, opacity: 0.85, toneMapped: false })));
    const flare = new THREE.Sprite(kit.own(new THREE.SpriteMaterial({ map: flareOf(), blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false })));
    flare.position.z = 1.2;
    spark.add(beam, flare);

    const made = new THREE.Group();
    made.position.z = bed;
    made.add(sheet.piece);
    body.add(made);
    sheet.object.position.z = bed;
    body.add(sheet.object);

    const home = [-w / 2 + 6, d / 2 - 4] as const;
    const pose = (p: number) => {
      const cut = sheet.cut(THREE.MathUtils.clamp((p - CUT[0]) / (CUT[1] - CUT[0]), 0, 1));
      const on = during(p, 0, CUT[0]) - during(p, CUT[1], CUT[1] + 0.09);
      const [x, y] = [THREE.MathUtils.lerp(home[0], cut.x, on), THREE.MathUtils.lerp(home[1], cut.y, on)];
      gantry.position.y = y + 5;
      head.position.set(x, 0, bed + thick + STANDS);
      spark.position.set(x, y, bed + thick);
      spark.visible = p > CUT[0] && p < CUT[1];
      // It flickers as it burns, the same at the same moment.
      flare.scale.setScalar(15 + 5 * Math.sin(p * 1900) + 3 * Math.sin(p * 3100));
      made.position.z = bed + (thick + 10) * during(p, ...LIFT);
    };
    pose(0);
    const top = rails + 100;
    const box = new THREE.Box3(new THREE.Vector3(-wide - 8, -deep / 2 - 14, 0), new THREE.Vector3(0, deep / 2 + 10, top));
    const work = new THREE.Box3(new THREE.Vector3(-px / 2 - 18, -py / 2 - 18, bed), new THREE.Vector3(px / 2 + 18, py / 2 + 18, bed + thick + 16)).translate(body.position);
    committed = true;
    return { object, box, work, made, pose, dispose: () => kit.dispose() };
  } finally {
    if (!committed) kit.dispose();
  }
}

/** Six-sided cells seen from above, dark inside: two rows to a picture, offset. */
function cells(pen: CanvasRenderingContext2D, side: number): void {
  pen.fillStyle = "#1a1b1e";
  pen.fillRect(0, 0, side, side);
  const [across, down] = [side / 8, side / 7];
  const roll = dice(3);
  pen.lineWidth = side / 130;
  for (let row = -1; row <= 14; row++)
    for (let i = -1; i <= 9; i++) {
      const [x, y] = [(i + (row & 1) / 2) * across, row * down * 0.5];
      const v = 175 + 60 * roll();
      pen.strokeStyle = `rgb(${v},${v},${v})`;
      pen.beginPath();
      pen.moveTo(x, y - down / 3);
      pen.lineTo(x + across / 2, y - down / 6);
      pen.lineTo(x + across / 2, y + down / 6);
      pen.lineTo(x, y + down / 3);
      pen.stroke();
    }
}

/** A hot spot and the glow round it. */
function flareOf(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const pen = canvas.getContext("2d")!;
  const glow = pen.createRadialGradient(64, 64, 0, 64, 64, 64);
  glow.addColorStop(0, "rgba(255,255,255,1)");
  glow.addColorStop(0.09, "rgba(255,236,190,0.95)");
  glow.addColorStop(0.25, "rgba(255,150,50,0.4)");
  glow.addColorStop(1, "rgba(255,90,20,0)");
  pen.fillStyle = glow;
  pen.fillRect(0, 0, 128, 128);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return map;
}

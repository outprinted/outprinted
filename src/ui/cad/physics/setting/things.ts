import * as THREE from "three";
import type { PropLook } from "../../../../cad/physics/types";
import { ball, box, card, cut, type Kit, leaf, type P3, pane, rod, rounded, sheet, turned } from "./kit";
import { canvasOf, mixed, type Pen, seeded, textureOf } from "./paint";

/**
 * The everyday things a part is tried with, each drawn about its middle to
 * the half-sizes the physics has of it (`THINGS` in build123d/physics.py), and
 * in its color. The places stand the same things round the part.
 */

/** `id` is what the thing is called where there are more of its kind, for those that differ from one another. */
type Draw = (kit: Kit, size: readonly number[], color: string, id?: string) => void;

const STEEL = { color: "#c9ccd1", metal: 0.85, rough: 0.28 };
const INK = "#23252b";

/** The size of a mug's handle: as physics.py makes it for a mug this big. */
const handleOf = (r: number, h: number): { path: P3[]; bar: number } => {
  const [out, bar] = [(24 * r) / 41, (5 * r) / 41];
  return { path: [[r - bar, 0, 0.5 * h], [r + out - bar, 0, 0.4 * h], [r + out - bar, 0, -0.22 * h], [r - bar, 0, -0.42 * h]], bar };
};

export const mug: Draw = (kit, [r = 41, h = 47.5], color) => {
  const glaze = { color, rough: 0.22, coat: 0.6 };
  const wall = Math.min(3.4, r * 0.09);
  kit.add(turned([[0, -h + 1.4], [r * 0.7, -h + 1.4], [r * 0.74, -h, 0.8], [r * 0.82, -h, 1], [r * 0.97, -h + 7, 9], [r, -h + 22, 14], [r, h - wall / 2, 1.4], [r - wall / 2, h, 1.2]]), glaze);
  kit.add(turned([[r - wall / 2, h, 1.2], [r - wall, h - wall / 2, 1.4], [r - wall, -h + 14, 10], [0, -h + 5]]), { color: "#f4efe4", rough: 0.25, coat: 0.5 });
  const { path, bar } = handleOf(r, h);
  const [a, b, c, d] = path as [P3, P3, P3, P3];
  const thick = (t: number) => bar * (1.12 - 0.2 * Math.sin(t * Math.PI));
  // Its round ends stay in the wall: past that they stand inside of the mug, where who looks into it sees them.
  const root = r - 0.8 * wall + thick(0);
  kit.add(rod([[root, 0, a[2]], [a[0] + (b[0] - a[0]) * 0.6, 0, a[2] + 1], [b[0], 0, b[2] - 4], [(b[0] + c[0]) / 2 + 1.4, 0, (b[2] + c[2]) / 2], [c[0] - 1, 0, c[2] + 3], [d[0] + (c[0] - d[0]) * 0.55, 0, d[2] + 3], [root, 0, d[2]]], thick, { flat: 1.25, steps: 36 }), glaze);
};

const glass: Draw = (kit, [r = 36, h = 62], color) => {
  const paint = { color, rough: 0.06, glass: 0.16 };
  const foot = r * 0.8;
  kit.add(turned([[0, -h], [foot, -h, 3], [r, h, 0.8], [r - 1.8, h, 0.8], [foot - 1.4, -h + 11, 5], [0, -h + 11]], 56), paint);
};

const bottle: Draw = (kit, [r = 36.5, h = 130], color) => {
  const neck = r * 0.68;
  const cap = h * 2 * 0.15;
  const top = h - cap * 0.62;
  kit.add(turned([[0, -h], [r - 1, -h, 4], [r, -h + 6, 3], [r, top - cap * 0.95, 20], [neck + 1.5, top - cap * 0.2, 9], [neck + 1.5, top - cap * 0.12]]), { color, rough: 0.42, coat: 0.25 });
  kit.add(turned([[neck, top - cap * 0.14], [neck, top + 0.5]]), STEEL);
  kit.add(turned([[neck + 2.6, top], [neck + 3, top + 1, 0.8], [neck + 3, top + cap * 0.42, 3], [0, top + cap * 0.43]]), { color: INK, rough: 0.5 });
  const [z, w] = [top + cap * 0.12, neck + 3];
  kit.add(rod([[-w, 0, z], [-w - 1.5, 0, z + cap * 0.32], [-w * 0.55, 0, h - 2.4], [w * 0.55, 0, h - 2.4], [w + 1.5, 0, z + cap * 0.32], [w, 0, z]], 2.4, { flat: 1.9, steps: 40 }), { color: INK, rough: 0.5 });
};

const can: Draw = (kit, [r = 33, h = 57.5], color) => {
  const label = textureOf(
    canvasOf(512, 256, (pen, w, height) => {
      pen.fillStyle = color;
      pen.fillRect(0, 0, w, height);
      for (const [y, tone, deep] of [[0.62, "#ffffff", 26], [0.72, mixed(color, "#ffffff", 0.35), 30], [0.84, mixed(color, "#1c1420", 0.35), 26]] as const) {
        pen.fillStyle = tone;
        pen.beginPath();
        pen.moveTo(0, height);
        for (let x = 0; x <= w; x += 8) pen.lineTo(x, height * y + Math.sin((x / w) * Math.PI * 4) * deep);
        pen.lineTo(w, height);
        pen.fill();
      }
      pen.fillStyle = "#ffffff";
      for (const x of [0.25, 0.75]) {
        pen.beginPath();
        pen.arc(w * x, height * 0.34, 30, 0, 7);
        pen.fill();
      }
    }),
  );
  kit.add(turned([[r, -h + 9], [r, h - 11]]), { map: label, rough: 0.3, metal: 0.25 });
  const metal = { color: "#d5d8dc", metal: 0.8, rough: 0.3 };
  kit.add(turned([[0, -h + 4], [r * 0.7, -h + 4], [r * 0.78, -h, 1.2], [r * 0.84, -h, 1], [r, -h + 9, 4], [r, -h + 9.2]]), metal);
  kit.add(turned([[r, h - 11.2], [r * 0.83, h - 1, 4], [r * 0.83, h, 0.6], [r * 0.79, h, 0.5], [r * 0.77, h - 3], [0, h - 3]]), metal);
  kit.add(cut(rounded(r * 0.42, r * 0.7, r * 0.2), 1), metal, { z: h - 2.6, y: r * 0.1 });
};

export const plate: Draw = (kit, [r = 105, h = 10], color) => {
  kit.add(turned([[0, -h + 1.5], [r * 0.58, -h + 1.5], [r * 0.6, -h, 0.8], [r * 0.64, -h, 0.8], [r * 0.68, -h + 3, 3], [r - 1, h - 1, 2], [r - 0.6, h, 0.6], [r - 2.4, h, 0.6], [r * 0.7, -h + 6.5, 12], [0, -h + 4.5]], 64), { color, rough: 0.2, coat: 0.6 });
  kit.add(turned([[r - 0.4, h - 1.6], [r - 0.4, h + 0.2, 0.3], [r - 2.8, h + 0.2, 0.3], [r - 3.4, h - 1]], 64), { color: "#44678f", rough: 0.25 });
};

/** Words across a book's back or its front, as wide as they will go. */
function lettered(pen: Pen, words: string, x: number, y: number, most: number, size: number, color: string, face = "Georgia, 'Times New Roman', serif") {
  pen.fillStyle = color;
  pen.textAlign = "center";
  pen.textBaseline = "middle";
  pen.font = `700 ${size}px ${face}`;
  pen.fillText(words, x, y, most);
}

/** A book lying flat: its back along -X, its front up. Half of its width, its height and its thickness. */
export const bookOf = (title: string, face?: string): Draw => (kit, [w = 67, l = 100, t = 13], color) => {
  const board = Math.min(2.4, t * 0.2);
  const cloth = { color, rough: 0.72 };
  const pale = new THREE.Color(color).getHSL({ h: 0, s: 0, l: 0 }).l > 0.72 ? mixed(color, "#3b2a1c", 0.82) : mixed(color, "#fff3d6", 0.86);
  kit.add(box(2 * w - 1, 2 * l, board, 0.8), cloth, { x: 0.5, z: t - board / 2 }).add(box(2 * w - 1, 2 * l, board, 0.8), cloth, { x: 0.5, z: -t + board / 2 });
  // Its back is round, as far out as the boards are thick.
  const back = new THREE.Shape().moveTo(0, -t).quadraticCurveTo(-Math.min(5, t * 0.35), 0, 0, t).lineTo(board, t).lineTo(board, -t).lineTo(0, -t);
  kit.add(new THREE.ExtrudeGeometry(back, { depth: 2 * l, bevelEnabled: false, curveSegments: 12 }).translate(0, 0, -l).rotateX(Math.PI / 2), cloth, { x: -w + 1 });
  const leaves = textureOf(
    canvasOf(16, 128, (pen, cw, ch) => {
      const random = seeded(3);
      for (let y = 0; y < ch; y++) {
        pen.fillStyle = mixed("#f5ecd8", "#c9b994", random() * 0.75);
        pen.fillRect(0, y, cw, 1);
      }
    }),
    [40, 12],
  );
  kit.add(box(2 * w - 6, 2 * l - 7, 2 * t - 2 * board, 0.4), { map: leaves, rough: 0.9 }, { x: -1 });
  const px = 5;
  const spine = textureOf(
    canvasOf(2 * l * px, 2 * t * px, (pen, cw, ch) => {
      pen.fillStyle = color;
      pen.fillRect(0, 0, cw, ch);
      pen.fillStyle = pale;
      for (const x of [0.05, 0.075, 0.925, 0.95]) pen.fillRect(cw * x, ch * 0.08, 5, ch * 0.84);
      lettered(pen, title.toUpperCase(), cw * 0.47, ch * 0.53, cw * 0.66, ch * 0.5, pale, face);
      pen.lineWidth = 4;
      pen.strokeStyle = pale;
      pen.beginPath();
      pen.arc(cw * 0.875, ch / 2, ch * 0.15, 0, 7);
      pen.stroke();
    }),
  );
  const bulge = Math.min(5, t * 0.35) * 0.5;
  const strip = new THREE.PlaneGeometry(2 * l - 2, 2 * t - 1.6, 1, 10).rotateX(Math.PI / 2).rotateZ(-Math.PI / 2);
  const at = strip.getAttribute("position");
  for (let i = 0; i < at.count; i++) at.setX(i, -bulge * (1 - (at.getZ(i) / t) ** 2) - 0.25);
  kit.add(strip, { map: spine, rough: 0.7 }, { x: -w + 1 });
  const cover = textureOf(
    canvasOf(2 * w * 3, 2 * l * 3, (pen, cw, ch) => {
      pen.fillStyle = color;
      pen.fillRect(0, 0, cw, ch);
      pen.strokeStyle = pale;
      pen.lineWidth = 3;
      pen.strokeRect(cw * 0.08, ch * 0.05, cw * 0.84, ch * 0.9);
      lettered(pen, title.split(" ")[0]!, cw / 2, ch * 0.24, cw * 0.7, cw * 0.17, pale, face);
      lettered(pen, title.split(" ").slice(1).join(" "), cw / 2, ch * 0.24 + cw * 0.18, cw * 0.7, cw * 0.17, pale, face);
      // A sprig, for a picture.
      pen.lineWidth = 5;
      pen.beginPath();
      pen.moveTo(cw / 2, ch * 0.84);
      pen.quadraticCurveTo(cw * 0.47, ch * 0.66, cw / 2, ch * 0.5);
      pen.stroke();
      pen.fillStyle = pale;
      for (let i = 0; i < 9; i++) {
        pen.save();
        pen.translate(cw / 2, ch * (0.52 + i * 0.03));
        pen.rotate((i % 2 ? 1 : -1) * 1);
        pen.beginPath();
        pen.ellipse(0, -cw * 0.07, cw * 0.028, cw * 0.07, 0, 0, 7);
        pen.fill();
        pen.restore();
      }
    }),
  );
  kit.add(sheet(2 * w - 6, 2 * l - 4), { map: cover, rough: 0.68 }, { x: 2, z: t + 0.06 });
};

/** Hills one behind another at dusk, which a phone and a laptop show. */
export function hills(pen: Pen, w: number, h: number) {
  const sky = pen.createLinearGradient(0, 0, 0, h * 0.7);
  sky.addColorStop(0, "#4f7fc4");
  sky.addColorStop(0.6, "#9db7e2");
  sky.addColorStop(1, "#d8c6e4");
  pen.fillStyle = sky;
  pen.fillRect(0, 0, w, h);
  const sun = pen.createRadialGradient(w * 0.68, h * 0.34, 2, w * 0.68, h * 0.34, Math.min(w, h) * 0.24);
  sun.addColorStop(0, "#fffbe9");
  sun.addColorStop(0.16, "#fff6dc");
  sun.addColorStop(0.2, "#fff2d455");
  sun.addColorStop(1, "#fff2d400");
  pen.fillStyle = sun;
  pen.fillRect(0, 0, w, h);
  const random = seeded(12);
  ["#b3a2d2", "#8d93c8", "#6c80b4", "#4d679c", "#355080", "#243a63", "#182a4c"].forEach((tone, i) => {
    pen.fillStyle = tone;
    pen.beginPath();
    pen.moveTo(0, h);
    const [a, b, c] = [random() * 6, random() * 6, random() * 6];
    for (let x = 0; x <= w; x += 3) {
      const u = (x / w) * (1.6 + i * 0.2);
      pen.lineTo(x, h * (0.42 + i * 0.085) - (Math.sin(u * 5 + a) * 0.05 + Math.abs(Math.sin(u * 9 + b)) * 0.045 + Math.sin(u * 23 + c) * 0.008) * h);
    }
    pen.lineTo(w, h);
    pen.fill();
  });
}

const APPS = ["#3b82f6", "#ef5a5a", "#f4f5f7", "#2fb36d", "#7a5af0", "#e85aa0", "#f2a53a", "#35b7c9", "#8a94a6"];

/** Small round-cornered pictures of apps in a row, from `x`, each `side` across. */
function apps(pen: Pen, x: number, y: number, side: number, pitch: number, count: number, from = 0) {
  for (let i = 0; i < count; i++) {
    const at = x + i * pitch;
    const tone = APPS[(i + from) % APPS.length]!;
    pen.fillStyle = tone;
    pen.beginPath();
    pen.roundRect(at, y, side, side, side * 0.27);
    pen.fill();
    pen.fillStyle = tone === "#f4f5f7" ? "#5b6b85" : "#ffffffdd";
    pen.beginPath();
    if ((i + from) % 3 === 0) pen.arc(at + side / 2, y + side / 2, side * 0.22, 0, 7);
    else if ((i + from) % 3 === 1) pen.roundRect(at + side * 0.27, y + side * 0.3, side * 0.46, side * 0.4, side * 0.08);
    else {
      pen.moveTo(at + side * 0.36, y + side * 0.26);
      pen.lineTo(at + side * 0.74, y + side * 0.5);
      pen.lineTo(at + side * 0.36, y + side * 0.74);
    }
    pen.fill();
  }
}

/** A phone lying on its back: half of its width, its height and its thickness. */
const phone: Draw = (kit, [w = 35.8, l = 73.5, t = 4], color) => {
  const r = w * 0.27;
  kit.add(cut(rounded(2 * w, 2 * l, r), 2 * t, Math.min(1.6, t * 0.45)), { color, rough: 0.34, metal: 0.55 }, { z: -t });
  kit.add(cut(rounded(2 * w - 2.4, 2 * l - 2.4, r - 1), 0.5, 0.2), { color: "#0b0d12", rough: 0.12, coat: 0.8 }, { z: t - 0.34 });
  const px = 7;
  const [sw, sl] = [2 * w - 6, 2 * l - 6];
  const shown = textureOf(
    canvasOf(sw * px, sl * px, (pen, cw, ch) => {
      pen.beginPath();
      pen.roundRect(0, 0, cw, ch, (r - 2.6) * px);
      pen.clip();
      hills(pen, cw, ch);
      const [side, pitch] = [cw * 0.155, cw * 0.225];
      for (let j = 0; j < 4; j++) apps(pen, cw * 0.085, ch * (0.45 + j * 0.102), side, pitch, 4, j * 4);
      pen.fillStyle = "#ffffff55";
      pen.beginPath();
      pen.roundRect(cw * 0.05, ch * 0.872, cw * 0.9, ch * 0.095, cw * 0.075);
      pen.fill();
      apps(pen, cw * 0.085, ch * 0.884, side, pitch, 4, 5);
      // A card for what plays, at the top: no hour on it, which would be nobody's.
      pen.fillStyle = "#ffffffd8";
      pen.beginPath();
      pen.roundRect(cw * 0.08, ch * 0.13, cw * 0.84, ch * 0.13, cw * 0.05);
      pen.fill();
      pen.fillStyle = "#31508a";
      pen.beginPath();
      pen.roundRect(cw * 0.12, ch * 0.147, ch * 0.096, ch * 0.096, cw * 0.03);
      pen.fill();
      for (const [y, wide] of [[0.17, 0.42], [0.2, 0.3]] as const) {
        pen.fillStyle = y < 0.18 ? "#2b3a55" : "#8c99b0";
        pen.beginPath();
        pen.roundRect(cw * 0.39, ch * y, cw * wide, ch * 0.013, 9);
        pen.fill();
      }
      pen.fillStyle = "#0b0d12";
      pen.beginPath();
      pen.arc(cw / 2, ch * 0.035, cw * 0.028, 0, 7);
      pen.fill();
    }),
  );
  kit.add(pane(sw, sl, r - 2.6), { map: shown, rough: 0.16, coat: 0.7, still: true }, { z: t + 0.2 });
  kit.add(box(1.2, 15, 2.2, 0.5), { color, rough: 0.3, metal: 0.6 }, { x: w - 0.1, y: l * 0.32 });
  for (const y of [0.42, 0.24]) kit.add(box(1.2, 9, 2.2, 0.5), { color, rough: 0.3, metal: 0.6 }, { x: -w + 0.1, y: l * y });
  kit.add(cut(rounded(w * 0.92, w * 0.92, w * 0.24), 1.2, 0.5), { color: mixed(color, "#ffffff", 0.06), rough: 0.3, metal: 0.4 }, { x: w * 0.42, y: l - w * 0.58, z: -t - 0.9 });
  for (const [x, y] of [[0.24, 0.4], [0.6, 0.4], [0.42, 0.76]] as const) kit.add(turned([[0, -0.6], [w * 0.13, -0.6, 0.3], [w * 0.13, 0.6]]), { color: "#0d0f14", rough: 0.1, coat: 1 }, { x: w * x, y: l - w * y, z: -t - 0.9 });
};

/** The keys, their rows as a laptop has them. */
function keys(pen: Pen, w: number, h: number) {
  const rows = [[14, 0.6], [14, 1], [14, 1], [13, 1], [12, 1], [9, 1]] as const;
  const total = rows.reduce((n, [, tall]) => n + tall, 0);
  let y = 0;
  rows.forEach(([count, tall], j) => {
    const rowH = (h * tall) / total;
    const wide = Array.from({ length: count }, (_, i) => (j === 5 ? (i === 4 ? 5 : 1.1) : (j === 1 && i === count - 1) || (j > 1 && (i === 0 || i === count - 1)) ? 1.45 + j * 0.13 : 1));
    const unit = w / wide.reduce((a, b) => a + b, 0);
    let x = 0;
    wide.forEach((k, i) => {
      const gap = unit * 0.13;
      pen.fillStyle = "#0c0e13";
      pen.beginPath();
      pen.roundRect(x + gap / 2, y + gap / 2, k * unit - gap, rowH - gap, unit * 0.13);
      pen.fill();
      pen.fillStyle = "#2a2f3a";
      pen.beginPath();
      pen.roundRect(x + gap / 2, y + gap / 2 - 1, k * unit - gap, rowH - gap - 2, unit * 0.13);
      pen.fill();
      if (k === 1 && j > 0) {
        pen.fillStyle = "#c9d0dc";
        pen.font = `500 ${rowH * 0.32}px ui-sans-serif, sans-serif`;
        pen.textAlign = "center";
        pen.textBaseline = "middle";
        const letter = ["", "`1234567890-=", " QWERTYUIOP[]", " ASDFGHJKL;'", " ZXCVBNM,./", ""][j]![i];
        if (letter && letter !== " ") pen.fillText(letter, x + (k * unit) / 2, y + rowH * 0.48);
      }
      x += k * unit;
    });
    y += rowH;
  });
}

/** A laptop, its hinge at the back: half of its width, its depth and its thickness shut; `open` how far its lid is up, degrees. */
export const laptopOf = (open: number): Draw => (kit, [w = 152, d = 106, t = 8], color) => {
  const shell = { color, rough: 0.36, metal: 0.5 };
  const [base, lid] = [open ? 2 * t * 0.74 : 2 * t * 0.66, 2 * t * 0.34];
  kit.add(cut(rounded(2 * w, 2 * d, 11), base, 1.4), shell, { z: -t });
  kit.add(cut(rounded(2 * w - 14, 2 * d - 14, 9), 1.2, 0.3), { color: INK, rough: 0.8 }, { z: -t - 0.4 });
  const top = -t + base;
  if (open) {
    const [kw, kd] = [2 * w - 34, d * 0.96];
    kit.add(cut(rounded(kw + 6, kd + 6, 4), 0.4, 0.1), { color: "#11141a", rough: 0.7 }, { y: d * 0.36, z: top - 0.25 });
    kit.add(sheet(kw, kd), { map: textureOf(canvasOf(1024, (1024 * kd) / kw, keys)), rough: 0.55, still: true }, { y: d * 0.36, z: top + 0.32 });
    kit.add(cut(rounded(w * 0.86, d * 0.62, 5), 0.3, 0.1), { color: mixed(color, "#ffffff", 0.12), rough: 0.25, metal: 0.4 }, { y: -d * 0.58, z: top - 0.12 });
    for (const x of [-1, 1]) kit.add(sheet(5, kd * 0.9), { color: mixed(color, "#20242c", 0.35), rough: 0.6, still: true }, { x: x * (w - 9), y: d * 0.36, z: top + 0.05 });
    kit.add(box(5, 13, 3, 1), { color: "#15181e", rough: 0.4 }, { x: w - 2, y: d * 0.45, z: -1 });
  }
  const shut = (into: Kit) => {
    // About its hinge: lying forward from it when shut.
    into.add(cut(rounded(2 * w, 2 * d - 3, 11), lid, 1.2), shell, { y: -d + 1.5, z: 0 });
    into.add(new THREE.ShapeGeometry(new THREE.Shape().absarc(0, 0, 9, 0, 7), 28), { color: mixed(color, "#ffffff", 0.45), rough: 0.18, metal: 0.7, still: true }, { y: -d, z: lid + 0.08 });
    if (!open) return;
    into.at({ y: -d + 1.5, z: -0.05, roll: 180 }, (face) => {
      face.add(pane(2 * w - 4, 2 * d - 7, 9), { color: "#0c0e12", rough: 0.2, coat: 0.6, still: true });
      const [sw, sd] = [2 * w - 16, 2 * d - 22];
      const canvas = canvasOf(1280, (1280 * sd) / sw, (pen, cw, ch) => {
        hills(pen, cw, ch);
        pen.fillStyle = "#e8eef788";
        pen.beginPath();
        pen.roundRect(cw * 0.28, ch * 0.895, cw * 0.44, ch * 0.08, 18);
        pen.fill();
        apps(pen, cw * 0.292, ch * 0.907, cw * 0.034, cw * 0.0475, 9);
        pen.fillStyle = "#16244a44";
        pen.fillRect(0, 0, cw, ch * 0.032);
      });
      face.add(sheet(sw, sd), { map: textureOf(canvas), glow: 0.94, still: true }, { y: -1, z: 0.12, turn: 180 });
    });
  };
  kit.at({ y: d, z: top + (open ? 1 : 0), tip: open ? -open : 0 }, shut);
};

/** A pencil standing on its end, its point up: its radius and half of its length. */
export const pencil: Draw = (kit, [r = 3.7, h = 88], color) => {
  const sharp = r * 5.2;
  const wood = h - sharp;
  const lead = h - r * 1.5;
  kit.add(new THREE.CylinderGeometry(r, r, wood + h * 0.84, 6, 1, true).rotateX(Math.PI / 2).toNonIndexed(), { color, rough: 0.35, coat: 0.5 }, { z: (wood - h * 0.84) / 2 });
  kit.add(turned([[r * 0.96, wood - 0.1], [r * 0.3, lead]], 18), { color: "#e8c795", rough: 0.8 });
  kit.add(turned([[r * 0.3, lead], [0.25, h - 0.3], [0, h]], 14), { color: "#33343a", rough: 0.5 });
  kit.add(turned([[r * 1.02, -h * 0.94], [r * 1.02, -h * 0.925], [r * 0.95, -h * 0.915], [r * 1.02, -h * 0.9], [r * 0.95, -h * 0.885], [r * 1.02, -h * 0.87], [r * 1.02, -h * 0.835]], 18), { ...STEEL, color: "#d6c98f" });
  kit.add(turned([[0, -h], [r * 0.92, -h, 1.4], [r * 0.92, -h * 0.93]], 18), { color: "#e58f92", rough: 0.85 });
};

/** A coin flat on its back, a star on it: for scale, and nobody's money. */
const coin: Draw = (kit, [r = 12.13, h = 0.875], color) => {
  const metal = { color, metal: 0.72, rough: 0.34 };
  const rim = r * 0.9;
  for (const side of [1, -1]) kit.add(turned([[rim - 0.4, h * 0.72], [rim, h, 0.25], [r - 0.2, h, 0.2], [r, h - 0.2]], 72), metal, { roll: side > 0 ? 0 : 180 }).add(new THREE.CircleGeometry(rim, 60), { ...metal, color: mixed(color, "#6d6a62", 0.3), rough: 0.5 }, { z: side * h * 0.72, roll: side > 0 ? 0 : 180 });
  const milled = new THREE.CylinderGeometry(r, r, 2 * h - 0.3, 140, 1, true).rotateX(Math.PI / 2);
  const at = milled.getAttribute("position");
  for (let i = 0; i < at.count; i++) if (i % 2) at.setXY(i, at.getX(i) * 0.985, at.getY(i) * 0.985);
  milled.computeVertexNormals();
  kit.add(milled, metal);
  const star = new THREE.Shape();
  for (let i = 0; i < 10; i++) {
    const [a, out] = [(i / 10) * Math.PI * 2 + Math.PI / 2, i % 2 ? r * 0.24 : r * 0.56];
    if (i) star.lineTo(Math.cos(a) * out, Math.sin(a) * out);
    else star.moveTo(Math.cos(a) * out, Math.sin(a) * out);
  }
  kit.add(cut(star, h * 0.34, 0.12), { ...metal, color: mixed(color, "#ffffff", 0.35), rough: 0.24 }, { z: h * 0.7 });
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    kit.add(new THREE.SphereGeometry(r * 0.03, 8, 6), metal, { x: Math.cos(a) * r * 0.76, y: Math.sin(a) * r * 0.76, z: h * 0.72 });
  }
};

export const toyBall: Draw = (kit, [r = 33], color) => {
  kit.add(ball(r), { color, rough: 0.16, coat: 0.7 });
};

/** A child's wooden block with one of three letters on each side. */
export const blockOf = (letters: string): Draw => (kit, [w = 20, d = 20, h = 20], color) => {
  const least = Math.min(w, d, h);
  kit.add(box(2 * w, 2 * d, 2 * h, least * 0.16), { color, rough: 0.42, coat: 0.25 });
  const face = (letter: string) =>
    textureOf(
      canvasOf(320, 320, (pen, cw) => {
        pen.fillStyle = color;
        pen.fillRect(0, 0, cw, cw);
        pen.strokeStyle = mixed(color, "#fff8ea", 0.9);
        pen.lineWidth = 12;
        pen.beginPath();
        pen.roundRect(16, 16, cw - 32, cw - 32, 28);
        pen.stroke();
        lettered(pen, letter, cw / 2, cw * 0.54, cw * 0.8, cw * 0.72, mixed(color, "#fff8ea", 0.94), "'Arial Rounded MT Bold', 'Nunito', Arial, sans-serif");
      }),
    );
  const pictures = [...letters].map(face);
  const of = (i: number) => ({ map: pictures[i % pictures.length]!, rough: 0.42, coat: 0.25, still: true });
  const k = 1.62;
  kit.add(sheet(w * k, d * k), of(0), { z: h + 0.06 }).add(sheet(w * k, d * k), of(1), { z: -h - 0.06, tip: 180 });
  kit.add(card(w * k, h * k), of(1), { y: -d - 0.06 }).add(card(w * k, h * k), of(2), { y: d + 0.06, turn: 180 });
  kit.add(card(d * k, h * k), of(2), { x: w + 0.06, turn: 90 }).add(card(d * k, h * k), of(0), { x: -w - 0.06, turn: -90 });
};

/** The letters of the block called `id`: no two that are numbered one after the other begin alike. */
function lettersOf(id: string): string {
  const n = [...id].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 26e4, 7);
  // Steps with no divisor in common with 26 come round to a letter only after all the others.
  return [0, 9, 17].map((more) => String.fromCharCode(65 + ((n * 7 + more) % 26))).join("");
}

const apple: Draw = (kit, [r = 37], color) => {
  const body = turned([[0, -r * 0.8], [r * 0.16, -r * 0.9, r * 0.1], [r * 0.5, -r * 0.93, r * 0.3], [r * 0.93, -r * 0.3, r * 0.6], [r * 1.02, r * 0.28, r * 0.5], [r * 0.72, r * 0.86, r * 0.5], [r * 0.3, r * 0.84, r * 0.26], [0, r * 0.52]], 40);
  const [at, normal] = [body.getAttribute("position"), body.getAttribute("normal")];
  const tones = new Float32Array(at.count * 3);
  const [red, gold] = [new THREE.Color("#ffffff"), new THREE.Color("#f3cf62").multiply(new THREE.Color(1.6, 1.6, 1.6))];
  for (let i = 0; i < at.count; i++) {
    const [x, y, z] = [at.getX(i), at.getY(i), at.getZ(i)];
    const swell = 1 + 0.035 * Math.cos(Math.atan2(y, x) * 5);
    at.setXY(i, x * swell, y * swell);
    const pale = Math.max(0, Math.min(1, (z / r - 0.55) * 1.5)) * (0.55 + 0.45 * Math.sin(Math.atan2(y, x) * 9 + z * 0.3)) + Math.max(0, -z / r - 0.7) * 1.4;
    red.clone().lerp(gold, Math.min(0.75, pale)).toArray(tones, i * 3);
  }
  normal.needsUpdate = true;
  body.setAttribute("color", new THREE.BufferAttribute(tones, 3));
  body.computeVertexNormals();
  kit.add(body, { color, rough: 0.28, coat: 0.45 });
  kit.add(rod([[0, 0, r * 0.5], [r * 0.03, 0, r * 0.8], [r * 0.12, 0, r * 1.04]], (t) => r * (0.035 + t * 0.018)), { color: "#5a4028", rough: 0.9 });
  kit.add(leaf(r * 0.62, r * 0.32, 0.3), { color: "#5c9440", rough: 0.55, thin: true }, { x: r * 0.05, z: r * 0.84, turn: -60, tip: 12 });
};

/** Leaves round a stem, `tall` over the pot at its widest `wide`: what grows in any of the pots. */
export function greenery(kit: Kit, { tall, wide, color, leaves = 26, seed = 4, broad = 0.42 }: { tall: number; wide: number; color: string; leaves?: number; seed?: number; broad?: number }) {
  const random = seeded(seed);
  for (let i = 0; i < leaves; i++) {
    const k = i / leaves;
    const turn = i * 137.5 + random() * 24;
    // From lying out at the bottom to standing up in the middle.
    const up = 8 + k * 66 + random() * 10;
    const long = Math.min(wide / Math.max(0.25, Math.cos((up * Math.PI) / 180)), tall * 0.98) * (0.82 + random() * 0.18);
    kit.add(leaf(long, long * broad, 0.22 + random() * 0.12, 0.3), { color: mixed(color, random() > 0.5 ? "#a9d072" : "#2c5b38", random() * 0.38), rough: 0.5, thin: true }, { z: k * tall * 0.1, turn, tip: up * 0.82 });
  }
}

/** A potted plant: the radius it keeps within and half of its height, its color its pot's. */
const plant: Draw = (kit, [r = 52, h = 85], color) => {
  const pot = h * 0.8;
  const top = -h + pot;
  const clay = { color, rough: 0.78 };
  kit.add(turned([[0, -h], [r * 0.5, -h, 2], [r * 0.7, top - pot * 0.24], [r * 0.78, top - pot * 0.24, 1], [r * 0.8, top, 1.6], [r * 0.72, top, 1.2], [r * 0.7, top - 6], [0, top - 6]]), clay);
  kit.add(new THREE.CircleGeometry(r * 0.71, 30), { color: "#4a3527", rough: 1 }, { z: top - 5.5 });
  kit.at({ z: top - 6 }, (into) => greenery(into, { tall: 2 * h - pot + 5, wide: r * 0.98, color: "#5b9a4c" }));
};

/** A table lamp, lit: the radius of its shade and half of its height, its color its shade's. */
const lamp: Draw = (kit, [r = 75, h = 130], color) => {
  const shade = h * 0.78;
  const under = h - shade;
  const brass = { color: "#c9a25a", metal: 0.7, rough: 0.3 };
  kit.add(turned([[0, -h], [r * 0.56, -h, 2], [r * 0.56, -h + 9, 4], [r * 0.12, -h + 13, 6], [5, -h + 26, 8], [5, under + 6]]), brass);
  kit.add(ball(r * 0.27), { color: "#fff2d2", glow: 1.25 }, { z: under + r * 0.24 });
  kit.add(turned([[r - 1.6, under], [r, under, 0.8], [r * 0.97, under + shade * 0.24, 12], [r * 0.66, h - shade * 0.2, 26], [0, h - 7, 10]], 56), { color, rough: 0.5 });
  kit.add(turned([[0, h - 9.5], [r * 0.63, h - shade * 0.21 - 2, 24], [r * 0.95, under + shade * 0.24, 12], [r - 1.6, under]], 56), { color: mixed(color, "#fff0c8", 0.65), glow: 1.05 });
  kit.add(ball(5), brass, { z: h - 5 });
};

/** Books of several colors are several books. */
const TITLES = ["Wild Flowers", "World Atlas", "Coastal Walks", "Night Sky", "Modern Chairs"];
const titled = (color: string) => TITLES[[...color].reduce((sum, c) => (sum * 7 + c.charCodeAt(0)) % 9973, 0) % TITLES.length]!;

export const THINGS: Record<Exclude<PropLook, "plain">, Draw> = {
  mug,
  glass,
  bottle,
  can,
  plate,
  book: (kit, size, color) => bookOf(titled(color))(kit, size, color),
  phone,
  laptop: laptopOf(0),
  pencil,
  coin,
  ball: toyBall,
  block: (kit, size, color, id = "") => blockOf(lettersOf(id))(kit, size, color),
  apple,
  plant,
  lamp,
};


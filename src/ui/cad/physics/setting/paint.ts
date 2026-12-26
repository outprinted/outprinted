import * as THREE from "three";
import type { Work } from "../../spread";

/**
 * What the things in a place are painted with: canvas pictures made by code,
 * each of a stated size in mm, so that a board's grain is a board's grain
 * whatever the thing it is laid on. The far ones are soft, as a camera on the
 * part would see them.
 */

/** Numbers from 0 to 1, the same ones each time for the same `seed`: a place looks as it did when it was last open. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth noise, 0 to 1, that comes round again every `across` and `down` cells. */
export function noiseOf(seed: number, across: number, down: number): (x: number, y: number) => number {
  const random = seeded(seed);
  const grid = Float32Array.from({ length: across * down }, random);
  const wrap = (v: number, n: number) => ((v % n) + n) % n;
  return (x, y) => {
    const [i, j] = [Math.floor(x), Math.floor(y)];
    const [u, v] = [x - i, y - j];
    const [s, t] = [u * u * (3 - 2 * u), v * v * (3 - 2 * v)];
    const [i0, i1] = [wrap(i, across), wrap(i + 1, across)];
    const [j0, j1] = [wrap(j, down) * across, wrap(j + 1, down) * across];
    const top = grid[j0 + i0]! + (grid[j0 + i1]! - grid[j0 + i0]!) * s;
    const low = grid[j1 + i0]! + (grid[j1 + i1]! - grid[j1 + i0]!) * s;
    return top + (low - top) * t;
  };
}

export type Pen = CanvasRenderingContext2D;

/** Rows of a picture painted point by point before it is left off for the page's next frame. */
const ROWS = 16;

/** Points as a canvas. */
const canvasFrom = (image: ImageData): HTMLCanvasElement => canvasOf(image.width, image.height, (pen) => pen.putImageData(image, 0, 0));

export function canvasOf(width: number, height: number, draw: (pen: Pen, width: number, height: number) => void): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  draw(canvas.getContext("2d")!, canvas.width, canvas.height);
  return canvas;
}

/** A canvas out of focus by about `by` pixels: made small and large again, as not every browser's canvas has a blur. */
export function soft(canvas: HTMLCanvasElement, by: number): HTMLCanvasElement {
  let now = canvas;
  const steps = Math.max(1, Math.round(Math.log2(Math.max(2, by))));
  const sizes: Array<[number, number]> = [];
  for (let i = 0; i < steps && now.width > 8 && now.height > 8; i++) {
    sizes.push([now.width, now.height]);
    const from = now;
    now = canvasOf(from.width / 2, from.height / 2, (pen, w, h) => pen.drawImage(from, 0, 0, w, h));
  }
  for (const [w, h] of sizes.reverse()) {
    const from = now;
    now = canvasOf(w, h, (pen) => {
      pen.imageSmoothingQuality = "high";
      pen.drawImage(from, 0, 0, w, h);
    });
  }
  return now;
}

/** A canvas as a texture of colors, laid once over the 0 to 1 of what it is on; `tile` lays it again and again, that many mm to a side (kit.ts maps shapes in mm). */
export function textureOf(canvas: HTMLCanvasElement, tile?: number | readonly [number, number]): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  if (tile !== undefined) {
    const [w, h] = typeof tile === "number" ? [tile, tile] : tile;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(1 / w, 1 / h);
  }
  return texture;
}

const rgbOf = (hex: string): [number, number, number] => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Between two colors, `by` of the way to the second. */
export const mixed = (a: string, b: string, by: number): string => {
  const [x, y] = [rgbOf(a), rgbOf(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i]! - v) * by).toString(16).padStart(2, "0")).join("")}`;
};

export interface Wood {
  light: string;
  dark: string;
  /** How wide each board is, mm; the grain runs along the other way. Unset, one wide board. */
  board?: number;
  /** The dark between two boards, mm. */
  gap?: number;
  /** Boards end somewhere along their run, as a floor's do. */
  ends?: boolean;
  /** How strong its grain stands out, 1 by default. */
  grain?: number;
  /** How much one board differs from the next, 0 to 1. */
  varied?: number;
  seed?: number;
}

/** Boards of wood, their grain along x, `side` mm to a tile. */
export function* wood(side: number, { light, dark, board, gap = 0, ends = false, grain = 1, varied = 0.35, seed = 7 }: Wood): Work<THREE.CanvasTexture> {
  const px = 1024;
  const boards = board ? Math.max(1, Math.round(side / board)) : 1;
  const mm = side / px;
  const random = seeded(seed);
  const each = Array.from({ length: boards }, () => ({ tone: (random() - 0.5) * varied, shift: random() * 900, end: random() * side }));
  // Cells to a tile, whole numbers, so that every one of them meets itself at the tile's edge.
  const cells = (every: number) => Math.max(2, Math.round(side / every));
  const [wide, bands, fine, hair] = [noiseOf(seed + 1, cells(230), cells(26)), noiseOf(seed + 2, cells(190), cells(6.5)), noiseOf(seed + 3, cells(60), cells(1.7)), noiseOf(seed + 4, cells(24), cells(0.9))];
  const [cw, cb, cf, ch] = [[cells(230), cells(26)], [cells(190), cells(6.5)], [cells(60), cells(1.7)], [cells(24), cells(0.9)]] as const;
  const [a, b] = [rgbOf(light), rgbOf(dark)];
  /** How dark it is `edge` mm from where two boards meet: the gap, and their rounded edges next to it. */
  const joint = (edge: number) => (gap ? Math.max(0, Math.min(1, (gap / 2 + mm - edge) / mm)) * 0.8 + Math.max(0, 1 - edge / (gap * 1.6)) * 0.1 : 0);
  const image = new ImageData(px, px);
  const out = image.data;
  for (let j = 0; j < px; j++) {
    if (j % ROWS === 0) yield;
    const v = j / px;
    const at = v * boards;
    const n = Math.min(boards - 1, Math.floor(at));
    const own = each[n]!;
    const inBoard = (at - n) * (side / boards);
    const seam = joint(Math.min(inBoard, side / boards - inBoard));
    for (let i = 0; i < px; i++) {
      const u = i / px;
      const s = own.shift / side;
      const swell = wide((u + s) * cw[0], v * cw[1]) - 0.5;
      const band = bands((u + s) * cb[0], v * cb[1] + swell * 5.5);
      const line = fine((u + s) * cf[0], v * cf[1] + swell * 9);
      const pore = hair((u + s) * ch[0], v * ch[1]);
      let k = 0.36 + own.tone + grain * ((band - 0.5) * 0.62 + (line - 0.5) * 0.36 + swell * 0.3 + (pore > 0.74 ? (pore - 0.74) * 1.1 : 0));
      const deep = ends ? Math.max(seam, joint(Math.abs(((u * side - own.end + side * 1.5) % side) - side / 2))) : seam;
      k = Math.max(0, Math.min(1, k));
      const o = (j * px + i) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (a[c]! + (b[c]! - a[c]!) * k) * (1 - deep);
      out[o + 3] = 255;
    }
  }
  return textureOf(canvasFrom(image), side);
}

/** Something woven or grown or cast: one color, uneven at `grain` mm and at five times that. `weave` crosses it with threads. */
export function* mottled(side: number, { light, dark, grain, weave = false, seed = 11 }: { light: string; dark: string; grain: number; weave?: boolean; seed?: number }): Work<THREE.CanvasTexture> {
  const px = 512;
  const cells = (every: number) => Math.max(2, Math.round(side / every));
  const [n1, n2] = [cells(grain), cells(grain * 6)];
  const [fine, wide] = [noiseOf(seed, n1, n1), noiseOf(seed + 1, n2, n2)];
  const [warp, weft] = [noiseOf(seed + 2, cells(grain * 9), n1), noiseOf(seed + 3, n1, cells(grain * 9))];
  const [a, b] = [rgbOf(light), rgbOf(dark)];
  const image = new ImageData(px, px);
  for (let j = 0; j < px; j++) {
    if (j % ROWS === 0) yield;
    for (let i = 0; i < px; i++) {
      const [u, v] = [i / px, j / px];
      const threads = weave ? warp(u * cells(grain * 9), v * n1) * 0.5 + weft(u * n1, v * cells(grain * 9)) * 0.5 : fine(u * n1, v * n1);
      const k = Math.max(0, Math.min(1, 0.5 + (threads - 0.5) * 1.25 + (wide(u * n2, v * n2) - 0.5) * 0.5));
      const o = (j * px + i) * 4;
      for (let c = 0; c < 3; c++) image.data[o + c] = a[c]! + (b[c]! - a[c]!) * k;
      image.data[o + 3] = 255;
    }
  }
  return textureOf(canvasFrom(image), side);
}

/** Thick threads woven over and under one another, `thread` mm each, and how high each stands. */
export function* woven(side: number, { light, dark, thread, seed = 11 }: { light: string; dark: string; thread: number; seed?: number }): Work<{ map: THREE.CanvasTexture; relief: THREE.CanvasTexture }> {
  const px = 512;
  // An even number of them, or the over and under would not meet at the tile's edge.
  const n = Math.max(2, Math.round(side / thread / 2) * 2);
  const random = seeded(seed);
  const [along, across] = [Array.from({ length: n }, random), Array.from({ length: n }, random)];
  const [a, b] = [rgbOf(light), rgbOf(dark)];
  const [color, height] = [new ImageData(px, px), new ImageData(px, px)];
  for (let j = 0; j < px; j++) {
    if (j % ROWS === 0) yield;
    for (let i = 0; i < px; i++) {
      const [u, v] = [(i / px) * n, (j / px) * n];
      const [x, y] = [Math.floor(u), Math.floor(v)];
      const over = (x + y) % 2 === 0;
      const [wide, long] = over ? [v - y, u - x] : [u - x, v - y];
      const high = Math.sin(Math.PI * wide) ** 0.6 * (0.45 + 0.55 * Math.sin(Math.PI * long));
      const k = Math.max(0, Math.min(1, 1.02 - high * 0.95 + ((over ? along[y]! : across[x]!) - 0.5) * 0.34 + (random() - 0.5) * 0.1));
      const o = (j * px + i) * 4;
      for (let c = 0; c < 3; c++) {
        color.data[o + c] = a[c]! + (b[c]! - a[c]!) * k;
        height.data[o + c] = high * 255;
      }
      color.data[o + 3] = height.data[o + 3] = 255;
    }
  }
  const [map, relief] = [textureOf(canvasFrom(color), side), textureOf(canvasFrom(height), side)];
  relief.colorSpace = THREE.NoColorSpace;
  return { map, relief };
}

/** Glazed tiles laid like bricks, `w` by `h` mm each, and how high each point of them stands, for the light to catch their edges. */
export function tiles({ w, h, color, grout, seed = 5 }: { w: number; h: number; color: string; grout: string; seed?: number }): { map: THREE.CanvasTexture; relief: THREE.CanvasTexture } {
  const [across, down] = [4, 8];
  const scale = 1024 / (w * across);
  const random = seeded(seed);
  const [tw, th] = [w * scale, h * scale];
  const each = (draw: (x: number, y: number) => void) => {
    for (let j = 0; j < down; j++) for (let i = -1; i <= across; i++) draw((i + (j % 2 ? 0.5 : 0)) * tw, j * th);
  };
  const joint = 2.6 * scale;
  const tones = Array.from({ length: across * down }, random);
  const map = canvasOf(tw * across, th * down, (pen, width, height) => {
    pen.fillStyle = grout;
    pen.fillRect(0, 0, width, height);
    each((x, y) => {
      const n = (((Math.round(x / tw + 1) % across) + across) % across) + Math.round(y / th) * across;
      const tone = tones[n % tones.length]! - 0.5;
      const shade = pen.createLinearGradient(0, y, 0, y + th);
      const base = tone > 0 ? mixed(color, "#ffffff", tone * 0.24) : mixed(color, "#4d6b66", -tone * 0.18);
      shade.addColorStop(0, mixed(base, "#ffffff", 0.16));
      shade.addColorStop(0.2, base);
      shade.addColorStop(1, mixed(base, "#40605c", 0.07));
      pen.fillStyle = shade;
      pen.beginPath();
      pen.roundRect(x + joint / 2, y + joint / 2, tw - joint, th - joint, 2 * scale);
      pen.fill();
    });
  });
  const relief = canvasOf(tw * across, th * down, (pen, width, height) => {
    pen.fillStyle = "#000";
    pen.fillRect(0, 0, width, height);
    each((x, y) => {
      for (let k = 0; k < 5; k++) {
        const inset = joint / 2 + k * 0.7 * scale;
        const v = 90 + k * 40;
        pen.fillStyle = `rgb(${v},${v},${v})`;
        pen.beginPath();
        pen.roundRect(x + inset, y + inset, tw - 2 * inset, th - 2 * inset, 3 * scale);
        pen.fill();
      }
    });
  });
  const side: [number, number] = [w * across, h * down];
  const height = textureOf(relief, side);
  height.colorSpace = THREE.NoColorSpace;
  return { map: textureOf(map, side), relief: height };
}

/** One spot of a view all the way round, `width` across: what is cut off at one end of the picture goes on at the other. */
function spot(pen: Pen, width: number, x: number, y: number, rx: number, ry = rx, turn = 0) {
  pen.beginPath();
  for (const at of [x - width, x, x + width]) {
    pen.moveTo(at + rx * Math.cos(turn), y + rx * Math.sin(turn));
    pen.ellipse(at, y, rx, ry, turn, 0, 7);
  }
  pen.fill();
}

/** Leaves and light a long way off, as a green blur over `top` to `bottom` of the canvas. */
function foliage(pen: Pen, width: number, [top, bottom]: readonly [number, number], tones: readonly string[], size: number, seed: number, dense = 1) {
  const random = seeded(seed);
  const count = Math.round(((width * (bottom - top)) / (size * size)) * 2.6 * dense);
  for (let i = 0; i < count; i++) {
    pen.fillStyle = tones[Math.floor(random() * tones.length)]!;
    pen.globalAlpha = 0.35 + random() * 0.5;
    spot(pen, width, random() * width, top + random() * (bottom - top), size * (0.35 + random() * 0.8), size * (0.3 + random() * 0.6), random() * 3);
  }
  pen.globalAlpha = 1;
}

/** Flowers in a bed: heads in clusters among green. */
function flowers(pen: Pen, width: number, x: number, y: number, spread: number, head: number, tones: readonly string[], seed: number, count = 26) {
  const random = seeded(seed);
  for (let i = 0; i < count; i++) {
    const [fx, fy] = [x + (random() + random() - 1) * spread, y + (random() + random() - 1) * spread * 0.62];
    pen.fillStyle = tones[Math.floor(random() * tones.length)]!;
    spot(pen, width, fx, fy, head * (0.65 + random() * 0.6));
  }
}

/** A garden all the way round: a lawn with flowers along its far side, trees and a summer sky. Twice as wide as high, for a dome. */
export function gardenRound(): THREE.CanvasTexture {
  const canvas = canvasOf(2048, 1024, (pen, w, h) => {
    pen.scale(w / 3072, h / 1536);
    [w, h] = [3072, 1536];
    const level = h * 0.5;
    const sky = pen.createLinearGradient(0, 0, 0, level);
    sky.addColorStop(0, "#6fa9e6");
    sky.addColorStop(0.6, "#a5cdf2");
    sky.addColorStop(1, "#e2f0f7");
    pen.fillStyle = sky;
    pen.fillRect(0, 0, w, level);
    const random = seeded(21);
    pen.fillStyle = "#ffffff";
    for (let i = 0; i < 16; i++) {
      const [x, y] = [random() * w, level * (0.45 + random() * 0.4)];
      for (let k = 0; k < 9; k++) {
        pen.globalAlpha = 0.28;
        spot(pen, w, x + (k - 4) * 28, y - Math.sin((k / 8) * Math.PI) * 26, 46, 24);
      }
    }
    pen.globalAlpha = 1;
    const lawn = pen.createLinearGradient(0, level, 0, h);
    lawn.addColorStop(0, "#8fc05b");
    lawn.addColorStop(0.25, "#7bb04b");
    lawn.addColorStop(1, "#5d9440");
    pen.fillStyle = lawn;
    pen.fillRect(0, level, w, h);
    // Trees a long way off, pale with the air between, then nearer ones, their light and dark sides.
    foliage(pen, w, [level * 0.86, level * 1.02], ["#8db59a", "#9cc09a", "#7fa98d", "#abcaa2"], 40, 12, 1.4);
    for (let i = 0; i < 17; i++) {
      const [x, wide, high] = [((i + random() * 0.8) / 17) * w, 70 + random() * 80, 150 + random() * 130];
      for (let k = 0; k < 90; k++) {
        const [a, out, up] = [random() * 7, Math.sqrt(random()), random()];
        pen.globalAlpha = 0.5;
        pen.fillStyle = [["#48783c", "#55873f"], ["#6a9c4b", "#7cad58"], ["#97c26c", "#a9cf7d"]][Math.min(2, Math.floor(up * 2 + random()))]![k % 2]!;
        spot(pen, w, x + Math.cos(a) * out * wide, level * 1.03 - high * (0.12 + up * 0.88) + Math.sin(a) * 12, 20 + random() * 20, 15 + random() * 12);
      }
    }
    pen.globalAlpha = 1;
    const foot = level * 1.09;
    // A border along its far side, ten steps off: a flower there is no wider than half a degree.
    for (let i = 0; i < 52; i++) {
      const x = ((i + random() * 0.7) / 52) * w;
      const tall = 30 + random() * 44;
      flowers(pen, w, x, foot - tall * 0.3, 52, 7, ["#3f7a35", "#5d9a48", "#74ad57", "#4f8a3f"], i + 90, 90);
      const tones = [["#e36aa6", "#f08fbd", "#d2508f"], ["#ffffff", "#f4eedd"], ["#e2443f", "#f06a55"], ["#f3c14b", "#f8dc83"], ["#a983d8", "#c4a4ea"]][Math.floor(random() * 5)]!;
      flowers(pen, w, x, foot - tall * 0.66, 44, 4.4, tones, i + 40, 34);
    }
    foliage(pen, w, [level * 1.09, level * 1.25], ["#86bb55", "#77ac49", "#9acb68"], 20, 31, 0.35);
  });
  return textureOf(soft(canvas, 4));
}

/** The rest of a room, all the way round and well out of focus: walls and a ceiling, a floor, a door, shelves, a bright window. Twice as wide as high, for a dome. */
export function roomRound({ wall, ceiling, floor }: { wall: string; ceiling: string; floor: string }): THREE.CanvasTexture {
  const canvas = canvasOf(1024, 512, (pen, w, h) => {
    const level = h * 0.5;
    const up = pen.createLinearGradient(0, 0, 0, level * 1.2);
    up.addColorStop(0, ceiling);
    up.addColorStop(0.42, ceiling);
    up.addColorStop(0.5, wall);
    up.addColorStop(1, mixed(wall, floor, 0.16));
    pen.fillStyle = up;
    pen.fillRect(0, 0, w, level * 1.2);
    const down = pen.createLinearGradient(0, level * 1.12, 0, h);
    down.addColorStop(0, mixed(floor, "#ffffff", 0.12));
    down.addColorStop(1, mixed(floor, "#2a211a", 0.3));
    pen.fillStyle = down;
    pen.fillRect(0, level * 1.17, w, h);
    pen.fillStyle = mixed(wall, "#ffffff", 0.6);
    pen.fillRect(0, level * 1.14, w, 9);
    // Behind whoever looks, at both ends of the canvas: a tall window, a door, a wall of shelves.
    const glow = (x: number, wide: number) => {
      pen.fillStyle = "#fffdf4";
      pen.fillRect(x, level * 0.56, wide, level * 0.44);
      pen.fillStyle = mixed(wall, "#ffffff", 0.75);
      pen.fillRect(x + wide / 2 - 3, level * 0.56, 6, level * 0.44);
    };
    glow(w * 0.02, 78);
    glow(w * 0.87, 78);
    pen.fillStyle = mixed(wall, "#ffffff", 0.45);
    pen.fillRect(w * 0.17, level * 0.62, 62, level * 0.53);
    const random = seeded(4);
    pen.fillStyle = mixed(floor, "#3a2a1c", 0.25);
    pen.fillRect(w * 0.7, level * 0.55, 112, level * 0.6);
    for (let j = 0; j < 4; j++) for (let i = 0; i < 9; i++) {
      pen.fillStyle = ["#b5574a", "#d9a441", "#4d7a8c", "#e8dfcd", "#5f8a63", "#30435c"][Math.floor(random() * 6)]!;
      pen.fillRect(w * 0.7 + 7 + i * 11, level * (0.58 + j * 0.14), 9, level * 0.11);
    }
  });
  return textureOf(soft(canvas, 14));
}

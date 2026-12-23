/**
 * A mesh as every reader of one has it — a build's objects read back, a model
 * file brought in, a piece pulled apart — and the arithmetic every reader
 * of a triangle soup does on the server, written once: a solid's volume
 * and middle, a box grown around corners, meshes joined. It runs in loops over
 * every triangle of a render, so nothing here allocates per triangle: a
 * result goes into the caller's arrays. It imports nothing.
 */

type Vec = [number, number, number];

/** The surface a face of a solid lies on, as the kernel that made it knows it: a plane and its outward normal, a cylinder, cone, sphere or torus with their sizes and where they sit (mm, degrees), or another surface, by its kind ("bsplinesurface"). */
export type Surface =
  | { kind: "plane"; normal: Vec }
  | { kind: "cylinder"; radius: number; axis: Vec; at: Vec }
  | { kind: "cone"; angle: number; axis: Vec; apex: Vec }
  | { kind: "sphere"; radius: number; center: Vec }
  | { kind: "torus"; major: number; minor: number; axis: Vec; center: Vec }
  | { kind: "other"; of: string };

/**
 * What a surface is made of, as a renderer shows it, by its name: how rough
 * it is (0 a mirror, 1 chalk), how much of a metal (its color then tints
 * what it reflects), and a clear coat over it, as paint has, with that
 * coat's own roughness. The viewport's Finishes and a GLB's materials take
 * these numbers (exports' engine/exports/glb.cpp, the same); a file made to print
 * takes none of it.
 */
export const FINISHES = {
  matte: { roughness: 0.9, metalness: 0 },
  satin: { roughness: 0.4, metalness: 0 },
  "gloss paint": { roughness: 0.3, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.05 },
  metal: { roughness: 0.4, metalness: 1 },
  chrome: { roughness: 0.08, metalness: 1 },
  rubber: { roughness: 0.95, metalness: 0 },
  glass: { roughness: 0.05, metalness: 0, clearcoat: 1, clearcoatRoughness: 0 },
} as const satisfies Record<string, { roughness: number; metalness: number; clearcoat?: number; clearcoatRoughness?: number }>;

/** How a solid looks beyond its color, where its program said: how opaque it is, from 0 clear to 1 solid, where it is less than solid (glass), and its finish. */
export interface Look {
  alpha?: number;
  finish?: keyof typeof FINISHES;
}

/** "#rrggbb", its # optional and an alpha after it ignored, as its 0–255 channels; null for anything else. */
export function rgbOf(hex: string): Vec | null {
  const m = /^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** An sRGB channel, 0–255, in linear light, 0–1. */
export const linearLight = (c: number): number => {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};

/** Bare-material gray in linear light for uncolored triangles. */
export const BARE: Vec = [0.82, 0.84, 0.88];

/** Triangle color in linear light for viewport shading, falling back to `BARE` where it has none. */
export const colorLight = (hex: string | null): Vec => {
  const c = hex === null ? null : rgbOf(hex);
  return c ? [linearLight(c[0]), linearLight(c[1]), linearLight(c[2])] : BARE;
};

/** A triangle soup, as a 3MF's objects read back are and every job of the box reads one. */
export interface ParsedMesh {
  /** Flat xyz per triangle corner, 9 floats per triangle. */
  tris: Float32Array;
  count: number;
  /** Per-triangle "#rrggbb", or null where the program set no color. */
  colors: Array<string | null>;
  /** The face of a solid each triangle is of, numbered within the mesh, where the mesh is of solids that have faces (a STEP's, read with OpenCascade); none where its faces are found from its triangles. */
  faces?: Int32Array;
  /** The surface each of those faces lies on, by its number, where the kernel that made the solids said (an exact build's run); null for a face it did not. */
  surfaces?: Array<Surface | null>;
  /** How each of those faces looks, by its number, where the program gave its solid a look (an exact build's run); null for one it did not. */
  looks?: Array<Look | null>;
  /** What each of those faces prints in, by its number, as the program named it, where it gave its solid a material of its own (an exact build's run); null for one it did not. */
  materials?: Array<string | null>;
  /** What the file calls it, where it is one object of several that have names (a 3MF's object). */
  name?: string;
  /** Drawn, but no part of what is built as it stands: an exact build's bought part, which the build's 3MF leaves out, and a job reads only where it asks for all of a build's objects (names.ts `objects`, `all`). */
  aside?: true;
}

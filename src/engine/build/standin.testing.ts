import { afterAll } from "vitest";
import type { ParsedMesh } from "../../cad/mesh/triangles";
import { ROOT } from "../../shared/env";
import { type Engine, startEngine } from "./engine";

/**
 * Stand-in test jobs (`engine/testing/standin.cpp`), started via `--testing`
 * on first call and stopped after the test file completes. Used by tests to
 * encode/decode PNG, JPEG, STL, and 3MF through the engine's own core codecs.
 */
let started: Promise<Engine> | undefined;
afterAll(async () => (await started)?.end());

/** A job of the stand-in's: its answer. */
async function standin(job: string, ...args: unknown[]): Promise<unknown> {
  started ??= startEngine(ROOT, { testing: true });
  return (await (await started).compute(`standin.${job}`, args)).result;
}

/** A PNG's or a JPEG's pixels: its size, and its rows of RGBA. */
export const pixelsOf = (bytes: Uint8Array, mimeType: "image/png" | "image/jpeg") => standin("image", bytes, mimeType) as Promise<{ width: number; height: number; data: Uint8Array }>;

/** A PNG of rows of `channels` (3, RGB, or 4, RGBA) a pixel. */
export const pngOf = (pixels: Uint8Array, width: number, height: number, channels: 3 | 4) => standin("png", pixels, width, height, channels) as Promise<Uint8Array>;

/** A JPEG of rows of RGBA at `quality`. */
export const jpegOf = (rgba: Uint8Array, width: number, height: number, quality: number) => standin("jpeg", rgba, width, height, quality) as Promise<Uint8Array>;

/** A mesh's binary STL, headed `header`. */
export const stlOf = (mesh: ParsedMesh, header: string) => standin("stl", mesh, header) as Promise<Uint8Array>;

/** A 3MF's objects as they print: each by its name, its triangles placed in millimeters, in their colors. */
export async function read3MF(bytes: Uint8Array): Promise<Array<{ name: string; mesh: ParsedMesh; painted: boolean }>> {
  const read = (await standin("read3mf", bytes)) as Array<{
    name: string;
    mesh: { tris: Uint8Array; count: number; palette?: string[]; colorIdx?: Uint8Array | Uint16Array; colors?: Array<string | null> };
    painted: boolean;
  }>;
  return read.map(({ name, mesh, painted }) => {
    let colors: Array<string | null>;
    if (mesh.palette && mesh.colorIdx) {
      const idx = mesh.colorIdx instanceof Uint16Array ? mesh.colorIdx : new Uint16Array(mesh.colorIdx.slice().buffer);
      colors = Array.from({ length: mesh.count }, (_, t) => {
        const k = idx[t] ?? 0;
        return k > 0 ? (mesh.palette![k - 1] ?? null) : null;
      });
    } else if (mesh.colors) {
      colors = mesh.colors;
    } else {
      colors = new Array<string | null>(mesh.count).fill(null);
    }
    return { name, mesh: { tris: new Float32Array(mesh.tris.slice().buffer), count: mesh.count, colors }, painted };
  });
}

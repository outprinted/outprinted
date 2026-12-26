import { describe, expect, it } from "vitest";
import { cannotRender } from "../../engine/build/runner";
import { convexPieces, FINE, type Pieces, type Solid } from "./decompose";

type P2 = readonly [r: number, z: number];

/** What a lathe makes of the closed outline `of`, in `n` steps, each face with corners of its own as the mesh on screen has them. */
function turned(of: readonly P2[], n: number, over: Partial<Solid> = {}, at: readonly number[] = [0, 0, 0]): Solid {
  const verts: number[] = [];
  const faces: number[] = [];
  const corner = ([r, z]: P2, i: number) => {
    const a = (2 * Math.PI * (i % n)) / n;
    return verts.push(r * Math.cos(a) + at[0]!, r * Math.sin(a) + at[1]!, z + at[2]!) / 3 - 1;
  };
  of.forEach((p, k) => {
    const q = of[(k + 1) % of.length]!;
    const [low, high] = [p, q].map((c) => Array.from({ length: n }, (_, i) => corner(c, i))) as [number[], number[]];
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if (p[0]) faces.push(low[i]!, low[j]!, high[j]!);
      if (q[0]) faces.push(low[i]!, high[j]!, high[i]!);
    }
  });
  return { verts: new Float32Array(verts), faces: new Uint32Array(faces), name: "s", threshold: FINE, most: 32, ...over };
}

const cornersOf = (vertsB64: string) => {
  const bytes = Buffer.from(vertsB64, "base64");
  const v = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  return Array.from({ length: v.length / 3 }, (_, i) => [v[i * 3]!, v[i * 3 + 1]!, v[i * 3 + 2]!] as const);
};

/** How deep `p` is in the deepest of `pieces`, mm; under zero where it is clear of them all. */
function depth({ hulls }: Pieces, p: readonly number[]): number {
  return Math.max(
    ...hulls.map((h) => {
      const v = cornersOf(h.vertsB64);
      const bytes = Buffer.from(h.facesB64, "base64");
      const f = new Uint32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      const middle = [0, 1, 2].map((k) => v.reduce((sum, c) => sum + c[k]!, 0) / v.length);
      let least = Infinity;
      for (let i = 0; i < f.length; i += 3) {
        const [a, b, c] = [v[f[i]!]!, v[f[i + 1]!]!, v[f[i + 2]!]!];
        const [u, w] = [b.map((x, k) => x - a[k]!), c.map((x, k) => x - a[k]!)] as [number[], number[]];
        const n = [u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!];
        const long = Math.hypot(...n);
        if (long < 1e-9) continue;
        const off = (q: readonly number[]) => q.reduce((sum, x, k) => sum + (x - a[k]!) * n[k]!, 0) / long;
        least = Math.min(least, off(middle) > 0 ? off(p) : -off(p));
      }
      return least;
    }),
  );
}

/** Outside 41 mm across and 90 tall, with walls of 3: a mug without its handle. */
const CUP: P2[] = [[0, 0], [41, 0], [41, 90], [38, 90], [38, 3], [0, 3]];

/** The pieces of `solid` once they are there, however long that takes a busy machine. */
async function opened(solid: Solid): Promise<Pieces> {
  await expect.poll(async () => (await convexPieces([solid]))[0]!.closed, { timeout: 50_000 }).toBe(false);
  return (await convexPieces([solid]))[0]!;
}

describe.skipIf(!!cannotRender())("the convex pieces of a solid", () => {
  it("leave a cup open for what goes in it, and as wide as it is, in a finely cut mesh", { timeout: 60_000 }, async () => {
    const cup = await opened(turned(CUP, 720));
    for (const p of [[0, 0, 10], [30, 0, 50], [0, -33, 80], [-24, 24, 20]]) expect(depth(cup, p), `${p}`).toBeLessThan(0);
    for (const p of [[39.5, 0, 50], [0, -39.5, 80], [-28, 28, 20], [0, 0, 1.5]]) expect(depth(cup, p), `${p}`).toBeGreaterThan(0);
    const reach = cup.hulls.flatMap((h) => cornersOf(h.vertsB64)).map(([x, y]) => Math.hypot(x, y));
    expect(Math.max(...reach)).toBeCloseTo(41, 0);
  });

  it("are as round as a wheel is, all the way round, though there is only one", { timeout: 60_000 }, async () => {
    const [wheel] = await convexPieces([turned([[0, 0], [15, 0], [15, 8], [0, 8]], 360, { most: 1 })]);
    expect(wheel!.hulls).toHaveLength(1);
    for (let deg = 0; deg < 360; deg += 7) {
      const rim = (r: number) => depth(wheel!, [r * Math.cos((deg * Math.PI) / 180), r * Math.sin((deg * Math.PI) / 180), 4]);
      expect(rim(14.9), `at ${deg}°`).toBeGreaterThan(0);
      expect(rim(15.05), `at ${deg}°`).toBeLessThan(0);
    }
  });

  it("come roughly where the fine ones take too long, and still with the cup open", { timeout: 60_000 }, async () => {
    const [cup] = await convexPieces([turned(CUP.map(([r, z]) => [r, z * 1.1] as const), 240)], { fineMs: 0 });
    expect(depth(cup!, [0, 0, 50])).toBeLessThan(0);
    expect(depth(cup!, [39.5, 0, 50])).toBeGreaterThan(0);
  });

  it("are its one hull where even that takes too long, which is said, until its own are there with nobody waiting", { timeout: 60_000 }, async () => {
    const cup = turned(CUP.map(([r, z]) => [r, z * 1.2] as const), 240);
    const [closed] = await convexPieces([cup], { fineMs: 0, roughMs: 0 });
    expect([closed!.closed, closed!.hulls.length]).toEqual([true, 1]);
    const [meanwhile] = await convexPieces([cup]);
    expect([meanwhile!.closed, meanwhile!.cached]).toEqual([true, true]);
    expect(depth(await opened(cup), [0, 0, 50])).toBeLessThan(0);
  });

  it("are worked out once for copies of a solid, each with them in its own place", { timeout: 60_000 }, async () => {
    const post: P2[] = [[0, 0], [9, 0], [9, 4], [4, 5], [4, 30], [0, 30]];
    const [a, b] = await convexPieces([turned(post, 60, { name: "a" }), turned(post, 60, { name: "b" }, [123.4, -56.7, 8.9])]);
    expect([a!.cached, b!.cached, b!.hulls[0]!.name]).toEqual([false, false, "b_c0"]);
    expect(b!.hulls).toHaveLength(a!.hulls.length);
    cornersOf(a!.hulls[0]!.vertsB64).forEach((c, i) => cornersOf(b!.hulls[0]!.vertsB64)[i]!.forEach((v, k) => expect(v).toBeCloseTo(c[k]! + [123.4, -56.7, 8.9][k]!, 2)));
    const [again] = await convexPieces([turned(post, 60)]);
    expect(again!.cached).toBe(true);
  });
});

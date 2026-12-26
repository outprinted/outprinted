import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { availableParallelism, loadavg } from "node:os";
import { createInterface } from "node:readline";
import { perProcess } from "@platform/shared/process.ts";
import COACD_WORKER_PY from "../../../build123d/coacd_worker.py?raw";
import { ROOT } from "../../shared/env";
import { getBlob, putBlob } from "../../store/blobs";
import { pythonBootstrap, pythonUnder } from "../build123d/locate";
import type { CollisionHull } from "./types";
import { AT_ONCE, type Worker, Workers } from "./workers";

/**
 * The convex pieces the solver meets each solid by, made by CoACD in a few warm
 * Python workers and kept by the solid's own shape. Never part of an ordinary
 * build: `Try it` and `check_physics` ask for them.
 *
 * A person waits for these, and how long CoACD takes cannot be told from the
 * shape: a thin hole through a block takes it longer than a sculpted car. So a
 * solid is split twice at once, roughly and as finely as is wanted: once
 * `FINE_MS` is up the rough pieces do, and what has none of those either by
 * `ROUGH_MS` is met by its one hull, which is said, until they are there.
 */

/** In the keys of what is kept, so that pieces made another way are never read as these: CoACD's version, and that of `coacd_worker.py`'s own work. */
const MADE_BY = "coacd-1.0.14:thin-1";
const CACHE_PREFIX = "outputs/coacd/";
/** How far a piece may stand off its solid, as CoACD counts it (a share of half the solid's size): wanted, and what does where that takes too long. */
export const FINE = 0.02;
const ROUGH = 0.05;
/** How long the fine pieces are waited for, over all the solids of a scene, and then the rough ones, on a machine with nothing else to do. */
const FINE_MS = 4000;
const ROUGH_MS = 8000;
/** How much longer the rough ones may take with nobody waiting for them. */
const LATER_MS = 120_000;
/** Workers that have nothing to do for this long are let go. */
const IDLE_MS = 60_000;
/** CoACD goes no faster on more threads than this, and more solids at once do. */
const THREADS = 4;

export interface Solid {
  verts: Float32Array;
  faces: Uint32Array;
  /** The pieces' names start with this. */
  name: string;
  threshold: number;
  /** At most this many pieces; one is its convex hull. */
  most: number;
}

export interface Pieces {
  hulls: CollisionHull[];
  /** The pieces' volume over the solid's. */
  volumeRatio: number;
  cached: boolean;
  /** It is one hull because there was no time for more, and what is hollow in it is filled. */
  closed: boolean;
}

interface Mesh {
  vertsB64: string;
  facesB64: string;
  vertCount: number;
  triCount: number;
}

interface Split {
  hulls: Mesh[];
  volumeRatio: number;
  closed?: boolean;
}

/** What a worker is asked: a mesh made ready to be split, or split. */
type Ask = { vertsB64: string; facesB64: string } & ({ thin: true } | { threshold: number; most: number });
type Answer = Mesh | Split;

/** One Python process, which does one thing at a time. */
class Coacd implements Worker<Ask, Answer> {
  private proc: ChildProcessWithoutNullStreams;
  private waiting: { resolve: (answer: Answer) => void; reject: (e: Error) => void } | null = null;
  gone = false;

  constructor() {
    const py = pythonUnder(ROOT);
    if (!py) throw new Error("build123d Python runtime is not installed (run pnpm setup:build123d)");
    const proc = spawn(py.bin, ["-u", "-c", pythonBootstrap("_coacd_boot", "coacd_worker.py")], {
      stdio: ["pipe", "pipe", "pipe"],
      // Threads that spin while they wait for one another take a busy machine's time from the ones they wait for.
      env: { ...process.env, OMP_NUM_THREADS: String(threads), OMP_WAIT_POLICY: "passive" },
    });
    let said = "";
    // A worker that dies while it is written to is said by its exit, below: unheard here, it takes the whole app down.
    proc.stdin.on("error", () => undefined);
    proc.stderr.on("data", (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-4000);
    });
    createInterface({ input: proc.stdout }).on("line", (line) => {
      // The native library's own words come this way too.
      if (!line.startsWith('{"ok"')) return;
      const { waiting } = this;
      this.waiting = null;
      const msg = JSON.parse(line) as { ok: true; result: Answer } | { ok: false; error: string };
      if (msg.ok) waiting?.resolve(msg.result);
      else waiting?.reject(new Error(msg.error));
    });
    const ended = (why: string) => {
      this.gone = true;
      this.waiting?.reject(new Error(`CoACD worker exited (${why})${said ? `: ${said.trim()}` : ""}`));
      this.waiting = null;
    };
    proc.on("error", (e) => ended(e.message));
    proc.on("exit", (code, sig) => ended(String(code ?? sig)));
    proc.stdin.write(`${JSON.stringify({ code: COACD_WORKER_PY })}\n`);
    this.proc = proc;
  }

  ask(what: Ask): Promise<Answer> {
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
      this.proc.stdin.write(`${JSON.stringify(what)}\n`);
    });
  }

  end() {
    this.gone = true;
    this.proc.kill();
  }
}

const threads = Math.max(1, Math.min(THREADS, Math.floor(availableParallelism() / AT_ONCE)));
const workers = perProcess("coacd-workers", () => new Workers<Ask, Answer>(() => new Coacd(), IDLE_MS));
/** What each shape was split into, or is being, by its key. */
const known = perProcess("coacd-known", () => new Map<string, Promise<Split>>());

function keyOf({ verts, faces, threshold, most }: Solid): string {
  const h = createHash("sha256");
  h.update(`${MADE_BY}:t=${threshold}:m=${most}:`);
  h.update(new Uint8Array(verts.buffer, verts.byteOffset, verts.byteLength));
  h.update(new Uint8Array(faces.buffer, faces.byteOffset, faces.byteLength));
  return h.digest("hex").slice(0, 24);
}

const b64 = (a: Float32Array | Uint32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("base64");

/** When what is still being done is let go, as `performance.now` counts. */
interface Until {
  fine: number;
  rough: number;
}

/** What `done` comes to by `at`; null where it fails, or takes longer. */
async function inTime<T>(done: Promise<T>, at: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(resolve, Math.max(0, at - performance.now()), null)));
  const got = await Promise.race([done.catch(() => null), late]);
  clearTimeout(timer);
  return got;
}

/** Splits `solid` as well as there is time for; `wanted` where that is as well as was asked, and `later` what is still being done to split it at all. */
async function split({ verts, faces, threshold, most }: Solid, until: Until): Promise<{ split: Split; wanted: boolean; later?: { done: Promise<Split>; drop: () => void } }> {
  const { vertsB64, facesB64 } = await workers.run<Mesh>({ vertsB64: b64(verts), facesB64: b64(faces), thin: true }, 0).done;
  const at = (threshold: number, most: number, turn: number) => workers.run<Split>({ vertsB64, facesB64, threshold, most }, turn);
  // One hull has nothing to split at, and looking for where takes seconds.
  const whole = () => at(1, 1, 0).done;
  if (most === 1) return { split: await whole(), wanted: true };
  const rough = at(Math.max(ROUGH, threshold), most, 1);
  if (threshold < ROUGH) {
    const fine = at(threshold, most, 2);
    const got = await inTime(fine.done, until.fine);
    (got ? rough : fine).drop();
    if (got) return { split: got, wanted: true };
  }
  const got = await inTime(rough.done, until.rough);
  if (got) return { split: got, wanted: threshold >= ROUGH };
  return { split: { ...(await whole()), closed: true }, wanted: false, later: rough };
}

/** What `solid` is split into: as it was before, on this run of the app or an earlier one, or anew. Rough pieces are kept while the app runs and no longer, as the next time may have the time for more, and one hull that fills what is hollow only till there are any: to try again whenever it is asked for would have a person wait for it every time. */
function splitOnce(solid: Solid, until: Until): { made: Promise<Split>; cached: boolean } {
  const key = keyOf(solid);
  const had = known.get(key);
  if (had) return { made: had, cached: true };
  const make = async () => {
    const path = `${CACHE_PREFIX}${key}.json`;
    const blob = await getBlob(path);
    if (blob) return JSON.parse(Buffer.from(blob).toString("utf8")) as Split;
    const made = await split(solid, until);
    if (made.wanted) void putBlob(path, Buffer.from(JSON.stringify(made.split)));
    const { later } = made;
    if (later) void inTime(later.done, performance.now() + LATER_MS).then((got) => (got ? known.set(key, Promise.resolve(got)) : later.drop()));
    return made.split;
  };
  const made = make();
  known.set(key, made);
  made.catch(() => known.delete(key));
  return { made, cached: false };
}

/** How much two copies of one solid may differ by at a corner once one is moved onto the other, mm: they are kept in single precision. */
const SAME = 1e-3;

/** How far `b` is from `a`, where they are one solid in two places; null where they are not. */
function movedBy(a: Solid, b: Solid): [number, number, number] | null {
  if (a.verts.length !== b.verts.length || a.faces.length !== b.faces.length || a.threshold !== b.threshold || a.most !== b.most) return null;
  const by = [0, 1, 2].map((k) => b.verts[k]! - a.verts[k]!) as [number, number, number];
  return a.verts.every((v, i) => Math.abs(b.verts[i]! - v - by[i % 3]!) < SAME) && a.faces.every((v, i) => v === b.faces[i]) ? by : null;
}

function moved(vertsB64: string, by: readonly number[]): string {
  const bytes = Buffer.from(vertsB64, "base64");
  const verts = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  return b64(verts.map((v, i) => v + by[i % 3]!));
}

/** How large `solid` is, for which goes first. */
function sizeOf({ verts }: Solid): number {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  verts.forEach((v, i) => {
    low[i % 3] = Math.min(low[i % 3]!, v);
    high[i % 3] = Math.max(high[i % 3]!, v);
  });
  return Math.hypot(high[0]! - low[0]!, high[1]! - low[1]!, high[2]! - low[2]!);
}

/** The convex pieces of each of `solids`, a copy of another in its place included; `fineMs` and `roughMs` are how long each way of splitting them may take. */
export async function convexPieces(solids: readonly Solid[], { fineMs = FINE_MS, roughMs = ROUGH_MS } = {}): Promise<Pieces[]> {
  // A busy machine is given longer, or what takes it seconds when it is quiet would come out closed.
  const busy = Math.max(1, loadavg()[0]! / availableParallelism());
  const until = { fine: performance.now() + fineMs, rough: performance.now() + roughMs * busy };
  const firsts: Array<{ solid: Solid; made: Promise<Split>; cached: boolean }> = [];
  const pieces = new Map<Solid, Promise<Pieces>>();
  // The largest first: if some are left closed it had better be the screws.
  for (const solid of [...solids].sort((a, b) => sizeOf(b) - sizeOf(a))) {
    let off: [number, number, number] | null = null;
    let first = firsts.find((f) => (off = movedBy(f.solid, solid)));
    if (!first) firsts.push((first = { solid, ...splitOnce(solid, until) }));
    const by = off;
    const { made, cached } = first;
    pieces.set(
      solid,
      made.then(({ hulls, volumeRatio, closed = false }) => ({ volumeRatio, cached, closed, hulls: hulls.map((h, i) => ({ ...h, name: `${solid.name}_c${i}`, vertsB64: by ? moved(h.vertsB64, by) : h.vertsB64 })) })),
    );
  }
  return Promise.all(solids.map((s) => pieces.get(s)!));
}

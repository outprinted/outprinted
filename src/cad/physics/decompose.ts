import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { perProcess } from "@platform/shared/process.ts";
import COACD_WORKER_PY from "../../../build123d/coacd_worker.py?raw";
import { ROOT } from "../../shared/env";
import { getBlob, putBlob } from "../../store/blobs";
import { pythonBootstrap, pythonUnder } from "../build123d/locate";
import type { CollisionHull } from "./types";

/**
 * Lazy persistent Python CoACD worker + content-addressed blob cache.
 * Never invoked during ordinary CAD builds — runs only on demand when entering
 * `Try it` or calling `check_physics`, caching convex decompositions by local
 * solid geometry hash, parameters, seed, and CoACD version.
 */

const COACD_VERSION = "1.0.14";
const CACHE_PREFIX = "outputs/coacd/";

export interface DecomposeInput {
  verts: Float32Array;
  faces: Uint32Array;
  threshold?: number;
  maxConvexHull?: number;
  seed?: number;
  namePrefix: string;
}

export interface DecomposeResult {
  hulls: CollisionHull[];
  volumeRatio: number;
  ms: number;
  cached: boolean;
  preprocess: string;
}

interface StoredDecomp {
  version: string;
  preprocess: string;
  volumeRatio: number;
  hulls: Array<{ vertsB64: string; facesB64: string; vertCount: number; triCount: number }>;
}

interface PendingReq {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

class CoacdWorker {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private seq = 0;
  private pending = new Map<number, PendingReq>();
  private stderrBuf = "";

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    const py = pythonUnder(ROOT);
    if (!py) throw new Error("build123d Python runtime is not installed (run pnpm setup:build123d)");
    const boot = pythonBootstrap("_coacd_boot", "coacd_worker.py");
    const proc = spawn(py.bin, ["-u", "-c", boot], { stdio: ["pipe", "pipe", "pipe"] });
    proc.stdin.write(`${JSON.stringify({ code: COACD_WORKER_PY })}\n`);
    this.stderrBuf = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf = (this.stderrBuf + chunk.toString("utf8")).slice(-4000);
    });
    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as { id?: number; ok?: boolean; results?: unknown; error?: string };
        const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
        if (!p) return;
        this.pending.delete(msg.id!);
        if (msg.ok) p.resolve(msg.results);
        else p.reject(new Error(msg.error ?? "CoACD decomposition failed"));
      } catch {
        // Ignore stray non-JSON stdout from native libs.
      }
    });
    proc.on("exit", (code, sig) => {
      this.proc = null;
      const err = new Error(`CoACD worker exited (${code ?? sig})${this.stderrBuf ? `: ${this.stderrBuf.trim()}` : ""}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    });
    this.proc = proc;
    return proc;
  }

  request(items: Array<Record<string, unknown>>): Promise<Array<StoredDecomp & { key: string; ms: number }>> {
    const proc = this.ensure();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      proc.stdin.write(`${JSON.stringify({ id, items })}\n`);
    });
  }
}

const worker = perProcess("coacd-worker", () => new CoacdWorker());
const memCache = perProcess("coacd-mem", () => new Map<string, StoredDecomp>());

function decompKey(inp: DecomposeInput): string {
  const h = createHash("sha256");
  h.update(`coacd:${COACD_VERSION}:t=${inp.threshold ?? 0.05}:m=${inp.maxConvexHull ?? 24}:s=${inp.seed ?? 42}:`);
  h.update(new Uint8Array(inp.verts.buffer, inp.verts.byteOffset, inp.verts.byteLength));
  h.update(new Uint8Array(inp.faces.buffer, inp.faces.byteOffset, inp.faces.byteLength));
  return h.digest("hex").slice(0, 24);
}

function attachNames(stored: StoredDecomp, namePrefix: string): CollisionHull[] {
  return stored.hulls.map((h, i) => ({
    name: `${namePrefix}_c${i}`,
    vertsB64: h.vertsB64,
    facesB64: h.facesB64,
    vertCount: h.vertCount,
    triCount: h.triCount,
  }));
}

/** Decompose one or more watertight CAD solid meshes into convex hulls via cached CoACD. */
export async function decomposeMeshes(inputs: DecomposeInput[]): Promise<DecomposeResult[]> {
  if (inputs.length === 0) return [];
  const keys = inputs.map(decompKey);
  const out = new Array<DecomposeResult | null>(inputs.length).fill(null);
  const misses: Array<{ idx: number; key: string; inp: DecomposeInput }> = [];

  for (let i = 0; i < inputs.length; i++) {
    const key = keys[i]!;
    const hit = memCache.get(key);
    if (hit) {
      out[i] = {
        hulls: attachNames(hit, inputs[i]!.namePrefix),
        volumeRatio: hit.volumeRatio,
        ms: 0,
        cached: true,
        preprocess: hit.preprocess,
      };
      continue;
    }
    const blob = await getBlob(`${CACHE_PREFIX}${key}.json`);
    if (blob) {
      try {
        const parsed = JSON.parse(Buffer.from(blob).toString("utf8")) as StoredDecomp;
        if (parsed.version === COACD_VERSION && Array.isArray(parsed.hulls) && parsed.hulls.length > 0) {
          memCache.set(key, parsed);
          out[i] = {
            hulls: attachNames(parsed, inputs[i]!.namePrefix),
            volumeRatio: parsed.volumeRatio,
            ms: 0,
            cached: true,
            preprocess: parsed.preprocess,
          };
          continue;
        }
      } catch {
        // Corrupt cache entry: recompute cleanly.
      }
    }
    misses.push({ idx: i, key, inp: inputs[i]! });
  }

  if (misses.length > 0) {
    // Deduplicate identical geometry keys within the same batch.
    const unique = new Map<string, { key: string; inp: DecomposeInput }>();
    for (const m of misses) {
      if (!unique.has(m.key)) unique.set(m.key, { key: m.key, inp: m.inp });
    }
    const reqItems = [...unique.values()].map(({ key, inp }) => ({
      key,
      vertsB64: Buffer.from(inp.verts.buffer, inp.verts.byteOffset, inp.verts.byteLength).toString("base64"),
      facesB64: Buffer.from(inp.faces.buffer, inp.faces.byteOffset, inp.faces.byteLength).toString("base64"),
      threshold: inp.threshold ?? 0.05,
      maxConvexHull: inp.maxConvexHull ?? 24,
      seed: inp.seed ?? 42,
    }));
    const results = await worker.request(reqItems);
    const byKey = new Map<string, StoredDecomp & { ms: number }>();
    for (const r of results) {
      const stored: StoredDecomp = {
        version: r.version,
        preprocess: r.preprocess,
        volumeRatio: r.volumeRatio,
        hulls: r.hulls,
      };
      memCache.set(r.key, stored);
      void putBlob(`${CACHE_PREFIX}${r.key}.json`, Buffer.from(JSON.stringify(stored)));
      byKey.set(r.key, { ...stored, ms: r.ms });
    }
    for (const m of misses) {
      const res = byKey.get(m.key);
      if (!res) throw new Error(`CoACD returned no result for ${m.inp.namePrefix}`);
      out[m.idx] = {
        hulls: attachNames(res, m.inp.namePrefix),
        volumeRatio: res.volumeRatio,
        ms: res.ms,
        cached: false,
        preprocess: res.preprocess,
      };
    }
  }

  return out as DecomposeResult[];
}

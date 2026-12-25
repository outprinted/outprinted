import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { feedOf, readManifest } from "@platform/desktop/feed.ts";
import { envValue } from "@platform/desktop/home.ts";
import { currentSystem } from "@platform/desktop/manifest.ts";
import { readInstalled, storePaths, syncOptionalFeaLayer } from "@platform/desktop/store.ts";
import { memo, onStop, perProcess } from "@platform/shared/process.ts";
import FEA_WORKER_PY from "../../../build123d/fea/worker.py?raw";
import SUPPORTS_PY from "../../../build123d/supports.py?raw";
import { isDesktop } from "../../account/desktop";
import type { BuildState } from "../../engine/build/state";
import { streamMade } from "../../engine/build/outputs";
import { exportFile } from "../../engine/output/export";
import { ROOT } from "../../shared/env";
import { pythonBootstrap, pythonUnder } from "../build123d/locate";
import { madeOf } from "../build123d/poses";
import { readPython } from "../build123d/program";
import { treePrintedPose } from "../build123d/tree";
import { readMesh } from "../mesh/meshbin";
import { printSettings } from "../print/group";
import { buildMesh } from "../read";
import { onScreen } from "../state";
import type { MeshPayload } from "../shapes";
import {
  SIM_MATERIALS,
  type DeclaredLoadCase,
  type SimClamp,
  type SimForce,
  type SimInitResponse,
  type SimRegion,
  type SimResult,
  type SimScenario,
  type SimSolveRequest,
  type Vec3,
} from "./types";

/**
 * Persistent warm Netgen/NGSolve FEA worker, exact B-rep STEP + face metadata
 * staging, and solve cache. Runs on the shared `.cache/build123d/python`
 * runtime (OCCT 8.0.1) with the optional `.cache/fea/site-packages` overlay
 * prepended to `sys.path`.
 */

const WORKER_TIMEOUT_MS = 45_000;
const STEP_TMP_DIR = join(tmpdir(), "cad-fea-steps");
const REFUSED_ELASTOMER = /\b(TPU|TPE|SILICONE|RUBBER|ELASTOMER)\b|^TPU/i;

/** Overlay `.cache/fea/site-packages` and preload `supports` from bundled `build123d/supports.py` so `worker.py` reads the single-source `MATERIAL_MECHANICAL` catalog. */
const FEA_PRELOAD_PY = [
  "import sys, types",
  "if _FEA_BOOT.get('site'): sys.path.insert(0, _FEA_BOOT['site'])",
  "_sup = types.ModuleType('supports')",
  "_sup.__file__ = '<build123d/supports.py>'",
  "exec(compile(_FEA_BOOT['supports'], _sup.__file__, 'exec'), _sup.__dict__)",
  "sys.modules['supports'] = _sup",
  "del _sup",
  "exec(compile(_FEA_BOOT['worker'], 'fea_worker.py', 'exec'), globals())",
].join("\n");

interface FeaPythonInstall {
  bin: string;
  site: string;
  dir: string;
  stamp?: string;
}

/** Structured error thrown when the FEA runtime is missing or refuses an unsound problem. */
export class FeaWorkerError extends Error {
  readonly code?: string;
  readonly status: number;

  constructor(message: string, code?: string, status = 400) {
    super(message);
    this.name = "FeaWorkerError";
    this.code = code;
    this.status = status;
  }
}

interface FeaSiteInstall {
  site: string;
  dir: string;
  stamp?: string;
}

/** Check whether `feaDir` holds a valid installed optional FEA site-packages overlay. */
function probeFeaDir(feaDir: string): FeaSiteInstall | null {
  const siteDir = join(feaDir, "site-packages");
  const stampFile = join(feaDir, ".installed");
  try {
    accessSync(siteDir, constants.R_OK);
    accessSync(stampFile, constants.R_OK);
  } catch {
    return null;
  }
  const realDir = realpathSync(feaDir);
  const realSite = realpathSync(join(realDir, "site-packages"));
  let stamp: string | undefined;
  try {
    stamp = readFileSync(join(realDir, ".installed"), "utf8").trim() || undefined;
  } catch {
    stamp = undefined;
  }
  return { site: realSite, dir: realDir, ...(stamp ? { stamp } : {}) };
}

/** Locate the optional FEA site-packages overlay under `<ROOT>/.cache/fea` or the desktop layer store. */
function locateFeaSite(): FeaSiteInstall | null {
  const direct = probeFeaDir(join(ROOT, ".cache", "fea"));
  if (direct) return direct;
  // In packaged desktop builds, optional layers live beside `<home>/documents` (`APP_DOCS`) under `<home>/store/fea/`.
  const docsEnv = process.env.APP_DOCS;
  if (docsEnv) {
    const home = dirname(resolve(docsEnv));
    const paths = storePaths(home);
    const installed = readInstalled(home);
    if (installed?.fea) {
      const pinned = probeFeaDir(join(paths.layer("fea", installed.fea), ".cache", "fea"));
      if (pinned) return pinned;
    }
    const storeFea = paths.kindDir("fea");
    const current = probeFeaDir(join(storeFea, "current", ".cache", "fea"));
    if (current) return current;
    try {
      for (const entry of readdirSync(storeFea).sort().reverse()) {
        const found = probeFeaDir(join(storeFea, entry, ".cache", "fea"));
        if (found) return found;
      }
    } catch {
      // Optional store layer not present.
    }
  }
  return null;
}

/** Extract `python X.Y` major.minor from an `.installed` stamp, if present. */
function pythonMinorFromStamp(stamp: string | undefined): string | undefined {
  return /\bpython (\d+\.\d+)/.exec(stamp ?? "")?.[1];
}

/** Locate the shared build123d Python interpreter paired with a compatible optional FEA site-packages overlay. */
function locateFeaPython(platform: string = process.platform): FeaPythonInstall | null {
  const py = pythonUnder(ROOT, platform);
  if (!py) return null;
  const fea = locateFeaSite();
  if (!fea) return null;
  let pyStamp: string | undefined;
  try {
    pyStamp = readFileSync(join(py.dir, ".installed"), "utf8").trim() || undefined;
  } catch {
    pyStamp = undefined;
  }
  const pyMinor = pythonMinorFromStamp(pyStamp);
  const feaMinor = pythonMinorFromStamp(fea.stamp);
  // Reject a stale FEA layer compiled for a different CPython minor version so desktop offers a fresh install.
  if (pyMinor && feaMinor && pyMinor !== feaMinor) return null;
  return { bin: py.bin, ...fea };
}

export function feaSetupHint(): string {
  return isDesktop()
    ? "The optional structural FEA solver layer is not installed yet."
    : "FEA solver (Netgen + NGSolve) is not installed. Run `pnpm setup:fea` to install the optional FEA packages into .cache/fea.";
}

/** Download, verify, and activate the optional signed FEA layer in the desktop store. */
export async function installDesktopFeaLayer(): Promise<{ installed: true; hash: string; downloaded: number }> {
  const docsEnv = process.env.APP_DOCS;
  if (!isDesktop() || !docsEnv) {
    throw new FeaWorkerError(feaSetupHint(), "fea_unavailable", 400);
  }
  const home = dirname(resolve(docsEnv));
  const system = currentSystem();
  const feed = feedOf(envValue(process.env, "UPDATES"));
  const { manifest } = await readManifest(feed);
  const res = await syncOptionalFeaLayer({
    home,
    feed,
    manifest,
    system,
    log: () => undefined,
  });
  return { installed: true, hash: res.hash, downloaded: res.downloaded };
}

interface Pending {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RequestOptions {
  signal?: AbortSignal;
  sessionKey?: string;
}

interface QueuedJob {
  payload: Record<string, unknown>;
  sessionKey?: string;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
}

class FeaWorker {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private activeJob: QueuedJob | null = null;
  private waiting: QueuedJob[] = [];

  private start(): ChildProcess {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    const py = locateFeaPython();
    if (!py) throw new FeaWorkerError(feaSetupHint(), "fea_unavailable", 503);
    const env: NodeJS.ProcessEnv =
      process.platform === "win32" && process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {};
    const boot = pythonBootstrap("_FEA_BOOT", "fea_worker.py");
    const child = spawn(py.bin, ["-I", "-B", "-X", "utf8", "-u", "-c", boot], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      windowsHide: true,
    });
    child.unref();
    this.proc = child;
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = Number(msg.id);
      const wait = this.pending.get(id);
      if (!wait) return;
      this.pending.delete(id);
      clearTimeout(wait.timer);
      if (msg.ok) {
        wait.resolve(msg);
      } else {
        const code = typeof msg.code === "string" ? msg.code : undefined;
        const errMsg = String(msg.error ?? "FEA solve failed");
        wait.reject(new FeaWorkerError(errMsg, code, code === "fea_unavailable" ? 503 : 400));
      }
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr = (stderr + String(d)).slice(-3000);
    });
    const failAll = (reason: string) => {
      if (this.proc === child) this.proc = null;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new FeaWorkerError(stderr ? `${reason}: ${stderr.trim()}` : reason, "worker_exit", 500));
        this.pending.delete(id);
      }
    };
    child.on("error", (err) => failAll(`FEA worker error: ${err.message}`));
    child.on("exit", (code, sig) => failAll(`FEA worker exited (${sig ?? code ?? "unknown"})`));
    child.stdin!.write(`${JSON.stringify({ code: FEA_PRELOAD_PY, site: py.site, supports: SUPPORTS_PY, worker: FEA_WORKER_PY })}\n`);
    return child;
  }

  private pump(): void {
    if (this.activeJob) return;
    while (this.waiting.length > 0) {
      const job = this.waiting.shift()!;
      if (job.signal && job.onAbort) {
        job.signal.removeEventListener("abort", job.onAbort);
        job.onAbort = undefined;
      }
      if (job.signal?.aborted) {
        job.reject(new FeaWorkerError("Simulation request aborted", "aborted", 499));
        continue;
      }
      this.activeJob = job;
      void this.runJob(job);
      return;
    }
  }

  private async runJob(job: QueuedJob): Promise<void> {
    let settled = false;
    const settleResolve = (v: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      job.resolve(v);
    };
    const settleReject = (e: Error) => {
      if (settled) return;
      settled = true;
      job.reject(e);
    };
    // Detach the caller immediately on abort while letting Python finish its active solve so warm mesh/LU caches stay intact.
    const onActiveAbort = () => settleReject(new FeaWorkerError("Simulation request aborted", "aborted", 499));
    job.signal?.addEventListener("abort", onActiveAbort, { once: true });
    try {
      const child = this.start();
      const id = this.nextId++;
      const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          try {
            child.kill();
          } catch {
            // Already exited.
          }
          if (this.proc === child) this.proc = null;
          reject(new FeaWorkerError("simulation timed out — try a simpler geometry or Fast quality", "solver_limit", 400));
        }, WORKER_TIMEOUT_MS);
        this.pending.set(id, { resolve, reject, timer });
        child.stdin!.write(`${JSON.stringify({ ...job.payload, id })}\n`);
      });
      settleResolve(msg);
    } catch (e) {
      settleReject(e instanceof Error ? e : new Error(String(e)));
    } finally {
      job.signal?.removeEventListener("abort", onActiveAbort);
      if (this.activeJob === job) {
        this.activeJob = null;
        this.pump();
      }
    }
  }

  request(payload: Record<string, unknown>, opts?: RequestOptions): Promise<Record<string, unknown>> {
    const signal = opts?.signal;
    const sessionKey = opts?.sessionKey?.trim() || undefined;
    if (signal?.aborted) {
      return Promise.reject(new FeaWorkerError("Simulation request aborted", "aborted", 499));
    }
    // Only supersede waiting jobs from the same client token so concurrent API callers and separate tabs queue cleanly.
    if (sessionKey) {
      for (let i = this.waiting.length - 1; i >= 0; i--) {
        const queued = this.waiting[i]!;
        if (queued.sessionKey !== sessionKey) continue;
        this.waiting.splice(i, 1);
        if (queued.signal && queued.onAbort) {
          queued.signal.removeEventListener("abort", queued.onAbort);
          queued.onAbort = undefined;
        }
        queued.reject(new FeaWorkerError("Superseded by a newer simulation request", "aborted", 499));
      }
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const job: QueuedJob = { payload, sessionKey, signal, resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiting.indexOf(job);
          if (idx >= 0) {
            this.waiting.splice(idx, 1);
            job.onAbort = undefined;
            job.reject(new FeaWorkerError("Simulation request aborted", "aborted", 499));
          }
        };
        job.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiting.push(job);
      this.pump();
    });
  }

  dispose(): void {
    const child = this.proc;
    this.proc = null;
    this.activeJob = null;
    const queued = this.waiting.splice(0, this.waiting.length);
    for (const job of queued) {
      if (job.signal && job.onAbort) {
        job.signal.removeEventListener("abort", job.onAbort);
        job.onAbort = undefined;
      }
      job.reject(new FeaWorkerError("FEA worker disposed", "worker_exit", 500));
    }
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new FeaWorkerError("FEA worker disposed", "worker_exit", 500));
      this.pending.delete(id);
    }
    if (child && !child.killed && child.exitCode === null) {
      try {
        child.stdin?.end();
        child.kill();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

const worker = perProcess("cad-fea-worker-v3", () => {
  const w = new FeaWorker();
  onStop(() => w.dispose());
  process.once("exit", () => w.dispose());
  return w;
});
const solveCache = perProcess("cad-fea-results-v3", () => memo<string, SimResult>({ most: 32 }));

async function collectBytes(body: Uint8Array | string | ReadableStream<Uint8Array>): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  if (typeof body === "string") return new TextEncoder().encode(body);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function writeAtomic(file: string, bytes: Uint8Array | string): void {
  if (existsSync(file)) return;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, file);
}

interface FaceDescriptor {
  body: number;
  center: Vec3;
  normal: Vec3;
  area: number;
  bbox: [number, number, number, number, number, number];
}

function extractFaceDescriptors(mesh: MeshPayload): {
  facesById: Record<string, FaceDescriptor>;
  bodyBoxes: Map<number, [number, number, number, number, number, number]>;
} {
  const { positions, index, groups } = mesh;
  const facesById: Record<string, FaceDescriptor> = {};
  const bodyBoxes = new Map<number, [number, number, number, number, number, number]>();

  for (const g of groups) {
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let i = g.start; i < g.start + g.count; i += 3) {
      const a = index[i]! * 3;
      const b = index[i + 1]! * 3;
      const c = index[i + 2]! * 3;
      const ax = positions[a]!;
      const ay = positions[a + 1]!;
      const az = positions[a + 2]!;
      const bx = positions[b]!;
      const by = positions[b + 1]!;
      const bz = positions[b + 2]!;
      const cx = positions[c]!;
      const cy = positions[c + 1]!;
      const cz = positions[c + 2]!;

      const ux = bx - ax;
      const uy = by - ay;
      const uz = bz - az;
      const vx = cx - ax;
      const vy = cy - ay;
      const vz = cz - az;
      nx += uy * vz - uz * vy;
      ny += uz * vx - ux * vz;
      nz += ux * vy - uy * vx;

      for (const [px, py, pz] of [
        [ax, ay, az],
        [bx, by, bz],
        [cx, cy, cz],
      ] as const) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (pz < minZ) minZ = pz;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        if (pz > maxZ) maxZ = pz;
      }
    }

    let normal: Vec3;
    if (g.surface?.kind === "plane") {
      normal = g.surface.normal;
    } else {
      const nLen = Math.hypot(nx, ny, nz) || 1;
      normal = [
        Math.round((nx / nLen) * 10000) / 10000,
        Math.round((ny / nLen) * 10000) / 10000,
        Math.round((nz / nLen) * 10000) / 10000,
      ];
    }

    if (Number.isFinite(minX)) {
      const bbox: [number, number, number, number, number, number] = [
        Math.round(minX * 10000) / 10000,
        Math.round(minY * 10000) / 10000,
        Math.round(minZ * 10000) / 10000,
        Math.round(maxX * 10000) / 10000,
        Math.round(maxY * 10000) / 10000,
        Math.round(maxZ * 10000) / 10000,
      ];
      facesById[g.faceId] = {
        body: g.body,
        center: g.center,
        normal,
        area: g.area,
        bbox,
      };
      const bb = bodyBoxes.get(g.body);
      if (!bb) {
        bodyBoxes.set(g.body, [...bbox]);
      } else {
        if (bbox[0] < bb[0]) bb[0] = bbox[0];
        if (bbox[1] < bb[1]) bb[1] = bbox[1];
        if (bbox[2] < bb[2]) bb[2] = bbox[2];
        if (bbox[3] > bb[3]) bb[3] = bbox[3];
        if (bbox[4] > bb[4]) bb[4] = bbox[4];
        if (bbox[5] > bb[5]) bb[5] = bbox[5];
      }
    }
  }
  return { facesById, bodyBoxes };
}

interface StagedBuild {
  build: string;
  stepFile: string;
  meshFile: string;
  facesFile: string;
  facesById: Record<string, FaceDescriptor>;
  bodyBoxes: Map<number, [number, number, number, number, number, number]>;
}

const stagedMetaCache = perProcess("cad-fea-staged-meta", () => memo<string, Promise<StagedBuild>>({ most: 16 }));

/** Stage exact B-rep STEP, meshbin, and face metadata files once per build hash. */
async function stageStepAndFaces(doc: BuildState): Promise<StagedBuild> {
  const screen = onScreen(doc);
  const shown = screen.shown;
  if (!shown) throw new FeaWorkerError("nothing is built yet — build the part before running a simulation", "not_built", 400);
  const key = createHash("sha256").update(shown.output).digest("hex").slice(0, 16);

  return stagedMetaCache.get(key, async () => {
    mkdirSync(STEP_TMP_DIR, { recursive: true });
    const stepFile = join(STEP_TMP_DIR, `${key}.step`);
    const meshFile = join(STEP_TMP_DIR, `${key}.mesh`);
    const facesFile = join(STEP_TMP_DIR, `${key}_faces.json`);

    if (!existsSync(stepFile)) {
      const exported = await exportFile(screen, "step");
      if (!exported) throw new FeaWorkerError("STEP export is unavailable for this build", "step_failed", 400);
      if ("refused" in exported) throw new FeaWorkerError(`STEP export failed: ${exported.refused}`, "step_failed", 400);
      const stepBytes = await collectBytes(exported.body);
      writeAtomic(stepFile, stepBytes);
    }

    const meshKey = await buildMesh(shown);
    const stream = await streamMade(meshKey);
    if (!stream) throw new FeaWorkerError("the build's mesh is not available — rebuild the part", "mesh_missing", 400);
    const meshBytes = await collectBytes(stream);
    writeAtomic(meshFile, meshBytes);

    const { mesh } = readMesh(meshBytes);
    const { facesById, bodyBoxes } = extractFaceDescriptors(mesh);
    writeAtomic(facesFile, JSON.stringify(facesById));

    return { build: shown.output, stepFile, meshFile, facesFile, facesById, bodyBoxes };
  });
}

/** Resolve viewport `faceIds` into exact geometric face regions so OCC B-rep matching works identically to declared faces. */
function resolveTargetRegions<T extends SimClamp | SimForce>(items: readonly T[], facesById: Record<string, FaceDescriptor>): T[] {
  return items.map((item) => {
    if (!item.faceIds?.length || (item.regions && item.regions.length > 0)) return item;
    const regions: SimRegion[] = [];
    for (const fid of item.faceIds) {
      const desc = facesById[fid];
      if (desc) {
        regions.push({
          kind: "face",
          center: desc.center,
          normal: desc.normal,
          area: desc.area,
          bbox: desc.bbox,
        });
      }
    }
    return regions.length === item.faceIds.length ? { ...item, regions } : item;
  });
}

/** Build-plate layer normal (+Z in bed space) transformed back into part coordinates via `printed()`'s rotation. */
function printedLayerNormal(doc: BuildState, body: number): Vec3 | undefined {
  const pose = treePrintedPose(onScreen(doc));
  const m = pose?.[body];
  if (!m || m.length < 12) return undefined;
  const nx = m[8]!;
  const ny = m[9]!;
  const nz = m[10]!;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-6) return undefined;
  return [Math.round((nx / len) * 10000) / 10000, Math.round((ny / len) * 10000) / 10000, Math.round((nz / len) * 10000) / 10000];
}

/** Build-plate layer normals for every printed body that has a `printed()` layout pose. */
function printedLayerNormalsByBody(doc: BuildState): Record<number, Vec3> | undefined {
  const pose = treePrintedPose(onScreen(doc));
  if (!pose) return undefined;
  const byBody: Record<number, Vec3> = {};
  let count = 0;
  for (let b = 0; b < pose.length; b++) {
    const normal = printedLayerNormal(doc, b);
    if (normal) {
      byBody[b] = normal;
      count++;
    }
  }
  return count > 0 ? byBody : undefined;
}

/** Extract default print material and orientation from `# [Print]` settings in `main.py`. */
async function simPrintDefaults(doc: BuildState, body = 0): Promise<SimInitResponse["printDefaults"]> {
  const read = await readPython(doc.code).catch(() => null);
  const ps = read ? printSettings(read).settings : {};
  const rawMat = ps.material ?? "PLA";
  const material = rawMat.toUpperCase().startsWith("TPU") ? "TPU" : rawMat;
  const layerNormalsByBody = printedLayerNormalsByBody(doc);
  const layerNormal = layerNormalsByBody?.[body] ?? printedLayerNormal(doc, body);
  return {
    material,
    mode: "solid",
    ...(layerNormal ? { layerNormal } : {}),
    ...(layerNormalsByBody ? { layerNormalsByBody } : {}),
  };
}

/** Convert declared Python `clamp()`/`load()` cases into viewport-ready scenarios and report FEA runtime status. */
export async function simInit(doc: BuildState): Promise<SimInitResponse> {
  const shown = onScreen(doc).shown;
  const defaults = await simPrintDefaults(doc, 0);
  const py = locateFeaPython();
  const feaAvailable = py !== null;
  const feaDesktop = isDesktop();
  const feaHint = feaAvailable ? undefined : feaSetupHint();
  if (!shown) {
    return {
      ok: true,
      build: null,
      feaAvailable,
      ...(feaDesktop ? { feaDesktop } : {}),
      ...(feaHint ? { feaHint } : {}),
      scenarios: [],
      printDefaults: defaults,
      materials: SIM_MATERIALS,
    };
  }
  const made = madeOf(shown);
  const declared = ((made as { loadCases?: DeclaredLoadCase[] } | undefined)?.loadCases ?? []) as DeclaredLoadCase[];
  const scenarios: SimScenario[] = declared.map((dc, i) => {
    const layerNormal = printedLayerNormal(doc, dc.body);
    return {
      id: `declared-${i + 1}`,
      name: dc.name,
      body: dc.body,
      material: dc.material ?? defaults.material,
      printSettings: {
        mode: "solid",
        sustained: !!dc.sustained,
        ...(layerNormal ? { layerNormal } : {}),
      },
      clamps: dc.clamps.map((c) => ({
        id: c.id,
        label: c.label,
        regions: c.regions,
        ...(c.regions[0]?.center ? { point: c.regions[0].center } : {}),
        ...(c.regions[0]?.normal ? { normal: c.regions[0].normal } : {}),
        ...(c.radius ? { radius: c.radius } : {}),
      })),
      forces: dc.forces.map((f) => ({
        id: f.id,
        label: f.label,
        vector: f.vector,
        regions: f.regions,
        ...(f.regions[0]?.center ? { point: f.regions[0].center } : {}),
        ...(f.regions[0]?.normal ? { normal: f.regions[0].normal } : {}),
        ...(f.radius ? { radius: f.radius } : {}),
      })),
      limits: {
        ...(dc.maxDeflectionMm ? { maxDeflectionMm: dc.maxDeflectionMm } : {}),
        ...(dc.requiredSafetyFactor ? { requiredSafetyFactor: dc.requiredSafetyFactor } : {}),
      },
      declared: true,
    };
  });
  return {
    ok: true,
    build: shown.output,
    feaAvailable,
    ...(feaDesktop ? { feaDesktop } : {}),
    ...(feaHint ? { feaHint } : {}),
    scenarios,
    printDefaults: defaults,
    materials: SIM_MATERIALS,
  };
}

/** Solve one load simulation on `doc`'s built B-rep STEP solid using the isolated Netgen/NGSolve worker. */
export async function solveLoadSimulation(doc: BuildState, req: SimSolveRequest, opts?: RequestOptions): Promise<SimResult> {
  if (opts?.signal?.aborted) {
    throw new FeaWorkerError("Simulation request aborted", "aborted", 499);
  }
  if (!req.clamps.length) {
    throw new FeaWorkerError("At least one clamp is required to constrain rigid-body motion.", "underconstrained", 400);
  }
  if (!req.forces.length) {
    throw new FeaWorkerError("At least one non-zero force load is required.", "invalid_input", 400);
  }
  if (REFUSED_ELASTOMER.test(req.material.trim())) {
    throw new FeaWorkerError(
      `Material '${req.material}' is an elastomer; small-strain linear-elastic FEA cannot accurately model hyperelastic materials.`,
      "unsupported_material",
      400,
    );
  }
  if (!locateFeaPython()) {
    throw new FeaWorkerError(feaSetupHint(), "fea_unavailable", 503);
  }

  const staged = await stageStepAndFaces(doc);
  if (opts?.signal?.aborted) {
    throw new FeaWorkerError("Simulation request aborted", "aborted", 499);
  }
  const shown = onScreen(doc).shown!;
  const made = madeOf(shown);
  const stepSolidIndex = made?.stepOrder?.[req.body] ?? req.body;
  const expectedBbox = made?.physics?.solids?.[req.body]?.box ?? staged.bodyBoxes.get(req.body) ?? null;
  const layerNormal = req.printSettings.layerNormal ?? printedLayerNormal(doc, req.body);

  const resolvedClamps = resolveTargetRegions(req.clamps, staged.facesById);
  const resolvedForces = resolveTargetRegions(req.forces, staged.facesById);

  const payload = {
    stepFile: staged.stepFile,
    meshFile: staged.meshFile,
    facesFile: staged.facesFile,
    stepSolidIndex,
    ...(expectedBbox ? { expectedBbox } : {}),
    body: req.body,
    clamps: resolvedClamps,
    forces: resolvedForces,
    material: req.material,
    printSettings: { mode: "solid" as const, ...(req.printSettings.sustained ? { sustained: true } : {}), ...(layerNormal ? { layerNormal } : {}) },
    limits: req.limits ?? {},
    quality: req.quality ?? "standard",
    includeFields: req.includeFields ?? true,
    checkRefinement: req.checkRefinement ?? false,
    timeoutS: 42,
  };

  const cacheKey = createHash("sha256").update(JSON.stringify({ build: staged.build, ...payload })).digest("hex");
  const cached = solveCache.peek(cacheKey);
  if (cached) return solveCache.get(cacheKey, () => cached.value);
  const raw = await worker.request(payload, opts);
  const result: SimResult = { ...(raw as unknown as SimResult), build: staged.build };
  // Only cache non-aborted completions so canceled/superseded drag previews never poison solveCache.
  solveCache.get(cacheKey, () => result);
  if (opts?.signal?.aborted) {
    throw new FeaWorkerError("Simulation request aborted", "aborted", 499);
  }
  return result;
}

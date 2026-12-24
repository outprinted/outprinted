import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { memo, perProcess } from "@platform/shared/process.ts";
import FEA_PY from "../../../build123d/fea.py?raw";
import SUPPORTS_PY from "../../../build123d/supports.py?raw";
import type { BuildState } from "../../engine/build/state";
import { streamMade } from "../../engine/build/outputs";
import { pythonBootstrap } from "../build123d/locate";
import { madeOf } from "../build123d/poses";
import { readPython } from "../build123d/program";
import { locatePython, setupHint } from "../build123d/run";
import { treePrintedPose } from "../build123d/tree";
import { readMesh } from "../mesh/meshbin";
import { printSettings } from "../print/group";
import { buildMesh } from "../read";
import { onScreen } from "../state";
import type { MeshPayload } from "../shapes";
import {
  SIM_MATERIALS,
  type DeclaredLoadCase,
  type SimInitResponse,
  type SimResult,
  type SimScenario,
  type SimSolveRequest,
  type Vec3,
} from "./types";

/**
 * Persistent warm Python FEA worker, binary mesh staging, and solve cache.
 * Launches `build123d/fea.py` inside the bundled Python runtime so mesh and
 * LU factorizations stay hot across interactive force edits (~10-50 ms).
 */

const WORKER_TIMEOUT_MS = 35_000;
const MESH_TMP_DIR = join(tmpdir(), "cad-fea-meshes");

const BOOTSTRAP_CODE = [
  "import sys, types",
  "_s = types.ModuleType('supports')",
  "exec(compile(_FEA_INIT['supports'], '<supports>', 'exec'), _s.__dict__)",
  "sys.modules['supports'] = _s",
  "_f = types.ModuleType('fea')",
  "exec(compile(_FEA_INIT['fea'], '<fea>', 'exec'), _f.__dict__)",
  "sys.modules['fea'] = _f",
  "_f._run_worker()",
].join("\n");

interface Pending {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class FeaWorker {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private queue: Promise<void> = Promise.resolve();

  private start(): ChildProcess {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    const py = locatePython();
    if (!py) throw new Error(setupHint());
    const child = spawn(py.bin, ["-I", "-B", "-X", "utf8", "-c", pythonBootstrap("_FEA_INIT", "<fea-boot>")], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {},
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
      if (msg.ok) wait.resolve(msg);
      else wait.reject(new Error(String(msg.error ?? "FEA solve failed")));
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr = (stderr + String(d)).slice(-2000);
    });
    const failAll = (reason: string) => {
      if (this.proc === child) this.proc = null;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(stderr ? `${reason}: ${stderr.trim()}` : reason));
        this.pending.delete(id);
      }
    };
    child.on("error", (err) => failAll(`FEA worker error: ${err.message}`));
    child.on("exit", (code, sig) => failAll(`FEA worker exited (${sig ?? code ?? "unknown"})`));
    // Send bootstrap payload as line 1 of stdin.
    child.stdin!.write(`${JSON.stringify({ code: BOOTSTRAP_CODE, supports: SUPPORTS_PY, fea: FEA_PY })}\n`);
    return child;
  }

  request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = async () => {
      const child = this.start();
      const id = this.nextId++;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          // Kill stalled worker so the next request spawns fresh rather than deadlocking behind it.
          try {
            child.kill();
          } catch {
            // Already gone.
          }
          if (this.proc === child) this.proc = null;
          reject(new Error("simulation timed out — try a simpler geometry or Fast quality"));
        }, WORKER_TIMEOUT_MS);
        this.pending.set(id, { resolve, reject, timer });
        child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`);
      });
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

const worker = perProcess("cad-fea-worker", () => new FeaWorker());
const solveCache = perProcess("cad-fea-results", () => memo<string, Promise<SimResult>>({ most: 32 }));

/** Drain a ReadableStream<Uint8Array> into a single Uint8Array. */
async function collectBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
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

/** Write the decoded build mesh once into a compact binary transfer file for the Python FEA worker. */
async function stageBuildMesh(doc: BuildState): Promise<{ build: string; meshFile: string; mesh: MeshPayload }> {
  const shown = onScreen(doc).shown;
  if (!shown) throw new Error("nothing is built yet — build the part before running a simulation");
  const name = await buildMesh(shown);
  const stream = await streamMade(name);
  if (!stream) throw new Error("the build's mesh is not available — rebuild the part");
  const bytes = await collectBytes(stream);
  const { mesh } = readMesh(bytes);
  const key = createHash("sha256").update(shown.output).digest("hex").slice(0, 16);
  mkdirSync(MESH_TMP_DIR, { recursive: true });
  const meshFile = join(MESH_TMP_DIR, `${key}.feabin`);
  if (!existsSync(meshFile)) {
    const groups = mesh.groups.map((g) => ({
      body: g.body,
      faceId: g.faceId,
      start: g.start,
      count: g.count,
      kind: g.kind,
      center: g.center,
      area: g.area,
    }));
    const meta = Buffer.from(
      JSON.stringify({
        meshKey: key,
        vertexCount: mesh.positions.length / 3,
        indexCount: mesh.index.length,
        groups,
      }),
      "utf8",
    );
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(meta.length, 0);
    const posBuf = Buffer.from(mesh.positions.buffer, mesh.positions.byteOffset, mesh.positions.byteLength);
    const idxBuf = Buffer.from(mesh.index.buffer, mesh.index.byteOffset, mesh.index.byteLength);
    writeFileSync(meshFile, Buffer.concat([lenBuf, meta, posBuf, idxBuf]));
  }
  return { build: shown.output, meshFile, mesh };
}

/** Build-plate layer normal (+Z in bed space) transformed back into part coordinates via `printed()`'s rotation. */
function printedLayerNormal(doc: BuildState, body: number): Vec3 | undefined {
  const pose = treePrintedPose(onScreen(doc));
  const m = pose?.[body];
  if (!m || m.length < 12) return undefined;
  // Build bed normal is +Z (row 2 of R^T = row 2 of R in world -> bed: n_part = R^T * [0, 0, 1] = [m8, m9, m10]).
  const nx = m[8]!;
  const ny = m[9]!;
  const nz = m[10]!;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-6) return undefined;
  return [Math.round((nx / len) * 10000) / 10000, Math.round((ny / len) * 10000) / 10000, Math.round((nz / len) * 10000) / 10000];
}

/** Extract default print material/walls/infill from `# [Print]` settings in `main.py`. */
async function simPrintDefaults(doc: BuildState, body = 0): Promise<SimInitResponse["printDefaults"]> {
  const read = await readPython(doc.code).catch(() => null);
  const ps = read ? printSettings(read).settings : {};
  const rawMat = ps.material ?? "PLA";
  const material = rawMat.startsWith("TPU") ? "TPU" : rawMat;
  const walls = ps.walls ?? 2;
  const infill = ps.infill ?? 15;
  const layerNormal = printedLayerNormal(doc, body);
  return {
    material,
    walls,
    infill,
    mode: ps.walls !== undefined || ps.infill !== undefined ? "printed" : "solid",
    ...(layerNormal ? { layerNormal } : {}),
  };
}

/** Convert declared Python `clamp()`/`load()` cases into viewport-ready scenarios, matching regions onto faceIds where possible. */
export async function simInit(doc: BuildState): Promise<SimInitResponse> {
  const shown = onScreen(doc).shown;
  const defaults = await simPrintDefaults(doc, 0);
  if (!shown) {
    return { ok: true, build: null, scenarios: [], printDefaults: defaults, materials: SIM_MATERIALS };
  }
  const made = madeOf(shown);
  const declared = (made?.loadCases ?? []) as DeclaredLoadCase[];
  const scenarios: SimScenario[] = declared.map((dc, i) => {
    const layerNormal = printedLayerNormal(doc, dc.body);
    return {
      id: `declared-${i + 1}`,
      name: dc.name,
      body: dc.body,
      material: dc.material ?? defaults.material,
      printSettings: {
        mode: defaults.mode,
        walls: defaults.walls,
        infill: defaults.infill,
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
  return { ok: true, build: shown.output, scenarios, printDefaults: defaults, materials: SIM_MATERIALS };
}

/** Solve one load simulation on `doc`'s current built mesh, reusing cached meshes, LU factors, and identical results. */
export async function solveLoadSimulation(doc: BuildState, req: SimSolveRequest): Promise<SimResult> {
  const { build, meshFile } = await stageBuildMesh(doc);
  const layerNormal = req.printSettings.layerNormal ?? printedLayerNormal(doc, req.body);
  const payload = {
    meshFile,
    body: req.body,
    clamps: req.clamps,
    forces: req.forces,
    material: req.material,
    printSettings: { ...req.printSettings, ...(layerNormal ? { layerNormal } : {}) },
    limits: req.limits ?? {},
    quality: req.quality ?? "standard",
    includeFields: req.includeFields ?? true,
  };
  const cacheKey = createHash("sha256").update(JSON.stringify({ build, ...payload })).digest("hex");
  return solveCache.get(cacheKey, async () => {
    const raw = await worker.request(payload);
    return { ...(raw as unknown as SimResult), build };
  });
}

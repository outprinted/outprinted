import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { OK } from "../../commands/commands";
import { getSession, mutateCode } from "../../document/session";
import { streamMade } from "../../engine/build/outputs";
import { cannotRender } from "../../engine/build/runner";
import { ROOT } from "../../shared/env";
import { decodeSimFields, evaluateLiveMetrics } from "../../ui/cad/sim/simMath";
import { CHECK_LOAD } from "../checks/load";
import { readMesh } from "../mesh/meshbin";
import { buildMesh } from "../read";
import { SIM_ROUTE } from "./routes";
import { SIM_MATERIALS } from "./types";
import { feaSetupHint, FeaWorkerError, simInit, solveLoadSimulation } from "./worker";

/**
 * Structural load simulation backend tests: isolated FEA runtime discovery,
 * strict HTTP route validation, TPU elastomer refusal, end-to-end Netgen +
 * NGSolve P2 FEA accuracy against cantilever beam theory, reaction equilibrium,
 * live Gauss-point superposition consistency, factorization caching, and
 * advisory `check_load` reporting.
 */

const BEAM_WITH_LOADS = `from build123d import *
from ocp_vscode import show

# [Beam]
length = 60  # [30:1:120]
width = 10  # [6:1:30]
thickness = 5  # [3:0.5:12]

beam = Pos(length / 2, 0, thickness / 2) * Box(length, width, thickness)
beam.label = "beam"
clamp(beam.faces().sort_by(Axis.X)[0], label="Wall root", case="Tip load")
load(beam.faces().sort_by(Axis.X)[-1], (0, 0, -50), label="50 N downward", case="Tip load", max_deflection=15.0, safety_factor=20.0)
show(beam)
`;

/** Parse the `MATERIAL_MECHANICAL = { ... }` dict literal from `build123d/supports.py` without spawning Python. */
function parseSupportsMaterialMechanical(): Record<
  string,
  {
    id: string;
    name: string;
    E_mpa: number;
    yield_xy_mpa: number;
    yield_z_mpa: number | null;
    shear_z_mpa: number | null;
    printed: boolean;
    supported: boolean;
  }
> {
  const src = readFileSync(join(ROOT, "build123d", "supports.py"), "utf8");
  const start = src.indexOf("MATERIAL_MECHANICAL = {");
  if (start < 0) throw new Error("MATERIAL_MECHANICAL not found in build123d/supports.py");
  const open = src.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  const pyDict = src
    .slice(open, end)
    .replace(/\bTrue\b/g, "true")
    .replace(/\bFalse\b/g, "false")
    .replace(/\bNone\b/g, "null")
    .replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(pyDict);
}

const HAS_FEA_INSTALL =
  existsSync(join(ROOT, ".cache", "fea", ".installed")) &&
  existsSync(join(ROOT, ".cache", "fea", "site-packages"));

describe("FEA runtime discovery and HTTP request validation", () => {
  it("locates an optional .cache/fea site-packages overlay paired with .cache/build123d/python (or desktop store fea layer)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fea-locate-"));
    const home = join(dir, "desktop-home");
    const dummyDoc = { id: "dummy", code: "", title: "", history: [], report: null } as unknown as Parameters<typeof simInit>[0];
    vi.resetModules();
    vi.doMock("../../shared/env", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../shared/env")>()),
      ROOT: dir,
    }));
    vi.stubEnv("APP_DOCS", "");
    vi.stubEnv("APP_DESKTOP", "");
    try {
      const { simInit: isolatedInit } = await import("./worker");
      expect((await isolatedInit(dummyDoc)).feaAvailable).toBe(false);

      // Shared build123d Python must exist alongside the FEA site-packages overlay.
      const pyBinRel = process.platform === "win32" ? ["python.exe"] : ["bin", "python3"];
      const pyBin = join(dir, ".cache", "build123d", "python", ...pyBinRel);
      mkdirSync(join(dir, ".cache", "build123d", "python", ...(process.platform === "win32" ? [] : ["bin"])), { recursive: true });
      writeFileSync(pyBin, "#!/bin/sh\nexit 0\n");
      if (process.platform !== "win32") chmodSync(pyBin, 0o755);
      writeFileSync(join(dir, ".cache", "build123d", ".installed"), "build123d 0.13.0\n");
      expect((await isolatedInit(dummyDoc)).feaAvailable).toBe(false);

      mkdirSync(join(dir, ".cache", "fea", "site-packages"), { recursive: true });
      // Still missing .installed marker.
      expect((await isolatedInit(dummyDoc)).feaAvailable).toBe(false);
      writeFileSync(join(dir, ".cache", "fea", ".installed"), "ngsolve 6.2.2608.post471.dev0, python 3.13.11\n");
      expect((await isolatedInit(dummyDoc)).feaAvailable).toBe(true);

      // A stale FEA layer built for an older CPython minor version is treated as not installed.
      writeFileSync(join(dir, ".cache", "build123d", ".installed"), "build123d 0.13.0, python 3.14.0\n");
      expect((await isolatedInit(dummyDoc)).feaAvailable).toBe(false);
      writeFileSync(join(dir, ".cache", "build123d", ".installed"), "build123d 0.13.0, python 3.13.11\n");
      expect((await isolatedInit(dummyDoc)).feaAvailable).toBe(true);

      // Remove checkout .cache/fea and verify desktop store discovery checks current.json's fea hash first.
      rmSync(join(dir, ".cache", "fea"), { recursive: true, force: true });
      vi.stubEnv("APP_DOCS", join(home, "documents"));
      vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:45555/desktop?key=test");
      const missingDesktop = await isolatedInit(dummyDoc);
      expect(missingDesktop.feaAvailable).toBe(false);
      expect(missingDesktop.feaDesktop).toBe(true);
      expect(missingDesktop.feaHint).toBe("The optional structural FEA solver layer is not installed yet.");

      const feaHash = "deadbeef1234";
      mkdirSync(join(home, "store", "fea", feaHash, ".cache", "fea", "site-packages"), { recursive: true });
      writeFileSync(join(home, "store", "fea", feaHash, ".cache", "fea", ".installed"), "ngsolve desktop\n");
      writeFileSync(
        join(home, "store", "current.json"),
        JSON.stringify({
          schema: 1,
          version: "1.0.0",
          system: "linux-x64",
          app: "aaaaaaaaaaaa",
          shell: "bbbbbbbbbbbb",
          node: "cccccccccccc",
          engine: "dddddddddddd",
          deps: "eeeeeeeeeeee",
          fea: feaHash,
        }),
      );
      expect((await isolatedInit(dummyDoc)).feaAvailable).toBe(true);
    } finally {
      vi.doUnmock("../../shared/env");
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects zero-magnitude forces, empty clamps, and excessive counts at the HTTP route", async () => {
    const open = async () => {
      throw new Error("should not open session on invalid body");
    };
    const post = (body: unknown) =>
      SIM_ROUTE.POST({
        request: new Request("http://localhost/api/session/test/sim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        params: { id: "test" },
        open,
      });

    const zeroForce = await post({
      body: 0,
      clamps: [{ id: "c1", label: "Root", point: [0, 0, 0] }],
      forces: [{ id: "f1", label: "Zero", point: [10, 0, 0], vector: [0, 0, 0] }],
    });
    expect(zeroForce.status).toBe(400);
    expect(((await zeroForce.json()) as { error: string }).error).toContain("non-zero");

    const noClamps = await post({
      body: 0,
      clamps: [],
      forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
    });
    expect(noClamps.status).toBe(400);

    const tooManyClamps = await post({
      body: 0,
      clamps: Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, label: `C${i}`, point: [0, 0, 0] })),
      forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
    });
    expect(tooManyClamps.status).toBe(400);

    const badSafetyFactor = await post({
      body: 0,
      clamps: [{ id: "c1", label: "Root", point: [0, 0, 0] }],
      forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
      limits: { requiredSafetyFactor: -2 },
    });
    expect(badSafetyFactor.status).toBe(400);

    // REGION.boxes accepts up to 16 6-tuples and rejects oversized arrays.
    const tooManyBoxes = await post({
      body: 0,
      clamps: [
        {
          id: "c1",
          label: "Multi-contact",
          regions: [{ kind: "contact", center: [0, 0, 0], boxes: Array.from({ length: 17 }, () => [0, 0, 0, 1, 1, 1]) }],
        },
      ],
      forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
    });
    expect(tooManyBoxes.status).toBe(400);

    let openedWithBoxes = false;
    const okBoxes = await SIM_ROUTE.POST({
      request: new Request("http://localhost/api/session/test/sim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: 0,
          clamps: [
            {
              id: "c1",
              label: "Multi-contact",
              regions: [{ kind: "contact", center: [5, 5, 0], boxes: [[0, 0, 0, 4, 4, 1], [6, 6, 0, 10, 10, 1]] }],
            },
          ],
          forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
        }),
      }),
      params: { id: "test" },
      open: async () => {
        openedWithBoxes = true;
        throw new FeaWorkerError("stopped after validation", "test_stop", 418);
      },
    }).catch((e) => {
      if (e instanceof FeaWorkerError) return new Response(JSON.stringify({ code: e.code }), { status: e.status });
      throw e;
    });
    expect(openedWithBoxes).toBe(true);
    expect(okBoxes.status).toBe(418);

    // REGION.cylinders accepts valid axis-aligned cylinders (up to 16) and rejects bad axis, non-positive radius, or oversized arrays.
    const badCylAxis = await post({
      body: 0,
      clamps: [
        {
          id: "c1",
          label: "Screw contact",
          regions: [{ kind: "contact", center: [0, 0, 0], cylinders: [{ center: [0, 0, 0], axis: 3, radius: 1.5, min: 0, max: 10 }] }],
        },
      ],
      forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
    });
    expect(badCylAxis.status).toBe(400);

    const badCylRadius = await post({
      body: 0,
      clamps: [
        {
          id: "c1",
          label: "Screw contact",
          regions: [{ kind: "contact", center: [0, 0, 0], cylinders: [{ center: [0, 0, 0], axis: 2, radius: 0, min: 0, max: 10 }] }],
        },
      ],
      forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
    });
    expect(badCylRadius.status).toBe(400);

    const tooManyCyls = await post({
      body: 0,
      clamps: [
        {
          id: "c1",
          label: "Screw contact",
          regions: [
            {
              kind: "contact",
              center: [0, 0, 0],
              cylinders: Array.from({ length: 17 }, () => ({ center: [0, 0, 0], axis: 2, radius: 1.5, min: 0, max: 10 })),
            },
          ],
        },
      ],
      forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
    });
    expect(tooManyCyls.status).toBe(400);

    let openedWithCyls = false;
    const okCyls = await SIM_ROUTE.POST({
      request: new Request("http://localhost/api/session/test/sim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: 0,
          clamps: [
            {
              id: "c1",
              label: "Screw contact",
              regions: [
                {
                  kind: "contact",
                  center: [5, 5, 5],
                  cylinders: [
                    { center: [5, 5, 0], axis: 2, radius: 1.5, min: 0, max: 10 },
                    { center: [5, 5, 10], axis: 2, radius: 3.0, min: 10, max: 13 },
                  ],
                },
              ],
            },
          ],
          forces: [{ id: "f1", label: "Push", point: [10, 0, 0], vector: [0, 0, -10] }],
        }),
      }),
      params: { id: "test" },
      open: async () => {
        openedWithCyls = true;
        throw new FeaWorkerError("stopped after validation", "test_stop", 418);
      },
    }).catch((e) => {
      if (e instanceof FeaWorkerError) return new Response(JSON.stringify({ code: e.code }), { status: e.status });
      throw e;
    });
    expect(openedWithCyls).toBe(true);
    expect(okCyls.status).toBe(418);
  });

  it("queues concurrent unscoped and distinct-client requests without 499s while superseding same-client queued jobs and dropping aborts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fea-queue-"));
    const binRel = process.platform === "win32" ? ["python.exe"] : ["bin", "python3"];
    const binPath = join(dir, ".cache", "build123d", "python", ...binRel);
    mkdirSync(join(dir, ".cache", "build123d", "python", ...(process.platform === "win32" ? [] : ["bin"])), { recursive: true });
    writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
    if (process.platform !== "win32") chmodSync(binPath, 0o755);
    writeFileSync(join(dir, ".cache", "build123d", ".installed"), "mock\n");
    mkdirSync(join(dir, ".cache", "fea", "site-packages"), { recursive: true });
    writeFileSync(join(dir, ".cache", "fea", ".installed"), "mock\n");

    const received: Array<{ id: number; forceLabel: string }> = [];
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    let bootSeen = false;
    let buf = "";
    stdin.on("data", (chunk) => {
      buf += String(chunk);
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (!bootSeen) {
          bootSeen = true;
          continue;
        }
        const msg = JSON.parse(line) as { id: number; forces: Array<{ label: string }> };
        received.push({ id: msg.id, forceLabel: msg.forces[0]?.label ?? "" });
      }
    });
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      killed: false,
      exitCode: null as number | null,
      unref() {},
      kill() {
        this.killed = true;
        this.exitCode = 0;
        return true;
      },
    });
    const respond = (id: number, label: string) => {
      stdout.write(`${JSON.stringify({ id, ok: true, tag: label, metrics: { maxDeflectionMm: id } })}\n`);
    };

    const g = globalThis as Record<symbol, unknown>;
    const workerSym = Symbol.for("process.cad-fea-worker-v3");
    const cacheSym = Symbol.for("process.cad-fea-results-v3");
    const stagedSym = Symbol.for("process.cad-fea-staged-meta");
    const prevWorker = g[workerSym];
    const prevCache = g[cacheSym];
    const prevStaged = g[stagedSym];
    delete g[workerSym];
    delete g[cacheSym];
    delete g[stagedSym];

    vi.resetModules();
    vi.doMock("node:child_process", () => ({ spawn: () => fakeChild }));
    vi.doMock("../../shared/env", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../shared/env")>()),
      ROOT: dir,
    }));
    vi.doMock("../../document/session", () => ({
      ready: async (s: unknown) => s,
    }));
    vi.doMock("../state", () => ({
      onScreen: () => ({ shown: { output: `mock-build-${dir}` } }),
    }));
    vi.doMock("../build123d/poses", () => ({ madeOf: () => undefined }));
    vi.doMock("../build123d/tree", () => ({ treePrintedPose: () => undefined }));
    vi.doMock("../../engine/output/export", () => ({
      exportFile: async () => ({ body: new Uint8Array([1, 2, 3]) }),
    }));
    vi.doMock("../read", () => ({ buildMesh: async () => "mesh-key" }));
    vi.doMock("../../engine/build/outputs", () => ({
      streamMade: async () => new Uint8Array([4, 5, 6]),
    }));
    vi.doMock("../mesh/meshbin", () => ({
      readMesh: () => ({ mesh: { positions: new Float32Array(0), index: new Uint32Array(0), groups: [] } }),
    }));

    try {
      const { SIM_ROUTE: isolatedRoute } = await import("./routes");
      const doc = { id: "doc-1", code: "", title: "", history: [], report: null } as unknown as Parameters<typeof solveLoadSimulation>[0];
      const mkReq = (label: string) => ({
        body: 0,
        clamps: [{ id: "c1", label: "Root", point: [0, 0, 0] as [number, number, number] }],
        forces: [{ id: "f1", label, point: [10, 0, 0] as [number, number, number], vector: [0, 0, -25] as [number, number, number] }],
        material: "PLA",
        printSettings: { mode: "solid" as const },
        quality: "fast" as const,
        includeFields: false,
      });
      const postSim = (label: string, opts?: { clientId?: string; signal?: AbortSignal }) =>
        isolatedRoute.POST({
          request: new Request("http://localhost/api/session/doc-1/sim", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(opts?.clientId !== undefined ? { "x-sim-client": opts.clientId } : {}),
            },
            body: JSON.stringify(mkReq(label)),
            ...(opts?.signal ? { signal: opts.signal } : {}),
          }),
          params: { id: "doc-1" },
          open: async () => doc as never,
        });

      // (a) Concurrent requests on the same document WITHOUT x-sim-client or with DISTINCT x-sim-client tokens
      // must all queue politely and succeed with 200 OK (0 errors, 0 499s).
      const concurrentSpecs: Array<{ label: string; clientId?: string }> = [
        { label: "anon-1" },
        { label: "anon-2" },
        { label: "anon-3", clientId: "   " },
        { label: "tab-a-concurrent", clientId: "sim-tab-a" },
        { label: "tab-b-concurrent", clientId: "sim-tab-b" },
      ];
      const concurrentPromises = concurrentSpecs.map((spec) => postSim(spec.label, spec.clientId !== undefined ? { clientId: spec.clientId } : undefined));
      for (let i = 0; i < concurrentSpecs.length; i++) {
        await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(i + 1));
        respond(received[i]!.id, received[i]!.forceLabel);
      }
      const concurrentResponses = await Promise.all(concurrentPromises);
      expect(concurrentResponses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      for (const res of concurrentResponses) {
        expect((await res.json()) as { ok: boolean }).toMatchObject({ ok: true });
      }
      expect(new Set(received.slice(0, 5).map((r) => r.forceLabel))).toEqual(new Set(concurrentSpecs.map((s) => s.label)));

      // (b) Rapid requests from the SAME x-sim-client still supersede intermediate waiting jobs cleanly (499),
      // while preserving waiting jobs from other clients / unscoped callers and dropping aborted waiting jobs before Python.
      const baseCount = received.length;
      const p1 = postSim("first", { clientId: "sim-tab-a" });
      await vi.waitFor(() => expect(received).toHaveLength(baseCount + 1));
      expect(received[baseCount]!.forceLabel).toBe("first");

      const p2 = postSim("stale-middle", { clientId: "sim-tab-a" });
      const pOtherTab = postSim("other-tab", { clientId: "sim-tab-b" });
      const pUnscoped = postSim("unscoped-waiting");
      await new Promise((r) => setTimeout(r, 15));

      // Same client queues a newer drag position -> stale-middle rejects immediately with 499,
      // while other-tab and unscoped-waiting stay queued.
      const p3 = postSim("latest", { clientId: "sim-tab-a" });
      const staleRes = await p2;
      expect(staleRes.status).toBe(499);
      expect((await staleRes.json()) as { ok: boolean; code?: string }).toMatchObject({ ok: false, code: "aborted" });

      // Another client queues a waiting job and aborts it before Python becomes free -> never sent to Python.
      const ac4 = new AbortController();
      const p4 = postSim("aborted-other", { clientId: "sim-tab-c", signal: ac4.signal });
      await new Promise((r) => setTimeout(r, 15));
      ac4.abort();
      const abortedRes = await p4;
      expect(abortedRes.status).toBe(499);
      expect((await abortedRes.json()) as { ok: boolean; code?: string }).toMatchObject({ ok: false, code: "aborted" });

      // Finish job 1 -> Python must receive ONLY "other-tab", "unscoped-waiting", and "latest"
      // (skipping both "stale-middle" and "aborted-other").
      respond(received[baseCount]!.id, "first");
      expect((await p1).status).toBe(200);

      for (const idx of [baseCount + 1, baseCount + 2, baseCount + 3]) {
        await vi.waitFor(() => expect(received).toHaveLength(idx + 1));
        respond(received[idx]!.id, received[idx]!.forceLabel);
      }
      expect(received.slice(baseCount + 1, baseCount + 4).map((r) => r.forceLabel)).toEqual([
        "other-tab",
        "unscoped-waiting",
        "latest",
      ]);
      expect((await pOtherTab).status).toBe(200);
      expect((await pUnscoped).status).toBe(200);
      expect((await p3).status).toBe(200);

      // The previously superseded "stale-middle" request must not have poisoned solveCache.
      const pRetry = postSim("stale-middle", { clientId: "sim-tab-a" });
      await vi.waitFor(() => expect(received).toHaveLength(baseCount + 5));
      expect(received[baseCount + 4]!.forceLabel).toBe("stale-middle");
      respond(received[baseCount + 4]!.id, "stale-middle");
      expect((await pRetry).status).toBe(200);

      // Now that "stale-middle" succeeded, repeating it hits solveCache without spawning another Python call.
      const pCached = await postSim("stale-middle", { clientId: "sim-tab-a" });
      expect(pCached.status).toBe(200);
      expect((await pCached.json()) as { ok: boolean }).toMatchObject({ ok: true });
      expect(received).toHaveLength(baseCount + 5);
    } finally {
      (g[workerSym] as { dispose?: () => void } | undefined)?.dispose?.();
      if (prevWorker === undefined) delete g[workerSym];
      else g[workerSym] = prevWorker;
      if (prevCache === undefined) delete g[cacheSym];
      else g[cacheSym] = prevCache;
      if (prevStaged === undefined) delete g[stagedSym];
      else g[stagedSym] = prevStaged;
      vi.doUnmock("node:child_process");
      vi.doUnmock("../../shared/env");
      vi.doUnmock("../../document/session");
      vi.doUnmock("../state");
      vi.doUnmock("../build123d/poses");
      vi.doUnmock("../build123d/tree");
      vi.doUnmock("../../engine/output/export");
      vi.doUnmock("../read");
      vi.doUnmock("../../engine/build/outputs");
      vi.doUnmock("../mesh/meshbin");
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports refinement check confirmed, converged, and skipped states plus 0.15 mm³ hot-region in check_load", async () => {
    vi.resetModules();
    const baseResult = {
      ok: true as const,
      build: "b1",
      body: 0,
      quality: "standard" as const,
      modelAssumption: { mode: "homogeneous_solid" as const, validated: false as const, note: "solid" },
      reactionBalance: {
        appliedForceN: [0, 0, -50] as [number, number, number],
        reactionForceN: [0, 0, 50] as [number, number, number],
        forceErrorPct: 0.001,
        momentErrorPct: 0.002,
        balanced: true,
      },
      material: {
        id: "PLA",
        name: "PLA",
        E_mpa: 3300,
        nu: 0.36,
        yieldXyMpa: 50,
        yieldZMpa: 26,
        shearZMpa: 18,
        limitMpa: 50,
        brittle: true,
        printed: true,
        sustained: false,
        notes: "",
      },
      metrics: {
        maxDeflectionMm: 0.4,
        maxDeflectionAt: [40, 0, 5] as [number, number, number],
        p995StressMpa: 2.0,
        hotRegionStressMpa: 36.0,
        p95StressMpa: 1.5,
        peakStressMpa: 92.0,
        designStressMpa: 36.0,
        peakAt: [5, 0, 5] as [number, number, number],
        peakDisp: [0, 0, -0.02] as [number, number, number],
        singularitySuspected: true,
        refinementChecked: true,
        referenceRatio: 1.39,
        referenceRatioXy: 1.39,
        limitingMode: "in_plane_tension",
        overloadedPct: 0,
        yieldsAtScale: 1.39,
        maxDeflectionLimitMm: 1.0,
        deflectionWithinTarget: true,
        autoExaggerate: 10,
      },
      orientations: [],
      bestOrientation: null,
      clamps: [{ id: "c1", label: "Root", matchedFaces: 1, matchedAreaMm2: 100, matchedDofs: 90 }],
      forces: [{ id: "f1", label: "Push", matchedFaces: 1, matchedAreaMm2: 50, magnitudeN: 50 }],
      warnings: [],
      meshStats: {
        engine: "Netgen + NGSolve P2",
        tets: 500,
        nodes: 1000,
        dofs: 3000,
        gpCount: 2000,
        hMm: 2.5,
        diagMm: 80,
        displayVertices: 600,
        meshHit: false,
        factorHit: false,
        meshMs: 50,
        assembleMs: 30,
        factorMs: 40,
        solveMs: 10,
        totalMs: 130,
      },
    };
    const nextMetrics = { current: { ...baseResult.metrics } as Record<string, unknown> };
    vi.doMock("../../commands/commands", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../commands/commands")>()),
      builtDoc: async () => ({ id: "mock-doc" }),
    }));
    vi.doMock("./worker", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./worker")>()),
      simInit: async () => ({
        ok: true,
        build: "b1",
        feaAvailable: true,
        scenarios: [
          {
            id: "declared-1",
            name: "Peg bend",
            body: 0,
            material: "PLA",
            printSettings: { mode: "solid" as const },
            clamps: [{ id: "c1", label: "Root", point: [0, 0, 0] }],
            forces: [{ id: "f1", label: "Push", point: [40, 0, 5], vector: [0, 0, -50] }],
            limits: {},
          },
        ],
        printDefaults: { material: "PLA", mode: "solid" as const },
        materials: SIM_MATERIALS,
      }),
      solveLoadSimulation: async () => ({ ...baseResult, metrics: { ...baseResult.metrics, ...nextMetrics.current } }),
    }));

    try {
      const { CHECK_LOAD: mockedCheckLoad } = await import("../checks/load");
      const docArg = {
        current: async () => ({ id: "mock-doc" }),
        id: () => "mock-doc",
        link: (p: string) => p,
        asked: new Set<string>(),
        reader: () => ({}),
        bring: async () => ({ error: "unused" }),
      } as unknown as Parameters<typeof CHECK_LOAD.run>[0];

      // 1. Confirmed singularity cites design stress (36.00 MPa), never misleading smaller p99.5 (2.00 MPa).
      const confirmed = await mockedCheckLoad.run(docArg, { check_refinement: true });
      const confirmedText = confirmed.lines.join("\n");
      expect(confirmedText).toContain("hot-region (0.15 mm³)");
      expect(confirmedText).toContain("mesh refinement confirmed a stress singularity");
      expect(confirmedText).toContain("design stress (36.00 MPa)");

      // 2. Converged refinement prints refinementNote.
      nextMetrics.current = {
        singularitySuspected: false,
        refinementChecked: true,
        refinementStatus: "converged",
        refinementNote: "Refinement converged: peak changed 2.1% while deflection changed 0.3%.",
      };
      const converged = await mockedCheckLoad.run(docArg, { check_refinement: true });
      expect(converged.lines.join("\n")).toContain("Refinement check: Refinement converged: peak changed 2.1% while deflection changed 0.3%.");

      // 2b. Non-converged refinement must NEVER say "confirmed a stress singularity" even if peak moved significantly.
      nextMetrics.current = {
        singularitySuspected: false,
        refinementChecked: true,
        refinementStatus: "not_converged",
        refinementNote: "Mesh refinement check did not converge (deflection shifted 0.78%, p99.5 shifted 0.28%, design stress shifted 15.8%, peak shifted +18.7%); rerun at higher quality.",
      };
      const notConverged = await mockedCheckLoad.run(docArg, { check_refinement: true });
      const notConvText = notConverged.lines.join("\n");
      expect(notConvText).toContain("Mesh refinement check did not converge");
      expect(notConvText.toLowerCase()).not.toContain("confirmed a stress singularity");

      // 3. Skipped refinement prints explicit reason.
      nextMetrics.current = {
        singularitySuspected: false,
        refinementChecked: false,
        refinementNote: undefined,
        refinementSkippedReason: "refined mesh exceeded 250000 DOF limit",
      };
      const skipped = await mockedCheckLoad.run(docArg, { check_refinement: true });
      expect(skipped.lines.join("\n")).toContain("Refinement check skipped: refined mesh exceeded 250000 DOF limit");
    } finally {
      vi.doUnmock("../../commands/commands");
      vi.doUnmock("./worker");
      vi.resetModules();
    }
  });

  it("keeps SIM_MATERIALS in exact field-for-field parity with build123d/supports.py MATERIAL_MECHANICAL", () => {
    const pyCatalog = parseSupportsMaterialMechanical();
    const supportedPy = Object.values(pyCatalog).filter((m) => m.supported);
    expect(SIM_MATERIALS.map((m) => m.id)).toEqual(supportedPy.map((m) => m.id));
    for (const mat of SIM_MATERIALS) {
      const py = pyCatalog[mat.id];
      expect(py, `missing ${mat.id} in supports.py`).toBeDefined();
      expect(mat.name).toBe(py!.name);
      expect(mat.E_mpa).toBe(py!.E_mpa);
      expect(mat.yieldXyMpa).toBe(py!.yield_xy_mpa);
      expect(mat.yieldZMpa).toBe(py!.yield_z_mpa);
      expect(mat.shearZMpa).toBe(py!.shear_z_mpa);
      expect(mat.printed).toBe(py!.printed);
    }
  });

  it("reports a desktop-honest setup hint instead of pnpm setup:fea when running in packaged desktop mode", () => {
    vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:45555/desktop?key=test");
    try {
      expect(feaSetupHint()).toBe("The optional structural FEA solver layer is not installed yet.");
      expect(feaSetupHint()).not.toContain("pnpm setup:fea");
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv("APP_DESKTOP", "");
    try {
      expect(feaSetupHint()).toContain("pnpm setup:fea");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses TPU elastomer before spawning Python", async () => {
    await expect(
      solveLoadSimulation(
        { id: "dummy", code: "", title: "", history: [], report: null } as unknown as Parameters<typeof solveLoadSimulation>[0],
        {
          body: 0,
          clamps: [{ id: "c1", label: "Root", point: [0, 0, 0] }],
          forces: [{ id: "f1", label: "Load", point: [10, 0, 0], vector: [0, 0, -10] }],
          material: "TPU 95A",
          printSettings: { mode: "solid" },
        },
      ),
    ).rejects.toMatchObject({ code: "unsupported_material" });
  });
});

describe.skipIf(!!cannotRender() || !HAS_FEA_INSTALL)("load simulation (isolated Netgen + NGSolve P2 FEA)", () => {
  it("solves declared cantilever beam accurately, verifies reaction balance & Gauss-point superposition, caches factors, and runs advisory check_load", { timeout: 120_000 }, async () => {
    const doc = await getSession(`sim-beam-${Date.now()}`);
    const built = await mutateCode(doc, () => BEAM_WITH_LOADS, "build cantilever beam");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);

    const init = await simInit(doc);
    expect(init.feaAvailable).toBe(true);
    expect(init.scenarios).toHaveLength(1);
    expect(init.scenarios[0]!.name).toBe("Tip load");
    expect(init.scenarios[0]!.clamps).toHaveLength(1);
    expect(init.scenarios[0]!.forces).toHaveLength(1);
    expect(init.scenarios[0]!.limits.requiredSafetyFactor).toBe(20);

    const sc = init.scenarios[0]!;
    const res = await solveLoadSimulation(doc, {
      body: sc.body,
      clamps: sc.clamps,
      forces: sc.forces,
      material: "PLA",
      printSettings: { mode: "solid" },
      limits: sc.limits,
      quality: "standard",
      includeFields: true,
    });

    expect(res.ok).toBe(true);
    expect(res.modelAssumption.mode).toBe("homogeneous_solid");
    expect(res.modelAssumption.validated).toBe(false);
    expect(res.reactionBalance.balanced).toBe(true);
    expect(res.reactionBalance.forceErrorPct).toBeLessThan(0.1);
    expect(res.reactionBalance.momentErrorPct).toBeLessThan(0.1);

    // Analytical Timoshenko cantilever deflection for 60x10x5 mm, 50 N, E=3300 MPa is ~10.45 mm.
    expect(res.metrics.maxDeflectionMm).toBeGreaterThan(9.5);
    expect(res.metrics.maxDeflectionMm).toBeLessThan(11.6);
    expect(res.metrics.p995StressMpa).toBeGreaterThan(50);

    // Gauss-point fields are returned and client superposition reproduces server volume-weighted metrics.
    expect(res.fields?.gpCount).toBeGreaterThan(100);
    const decoded = decodeSimFields(res.fields!);
    const liveAt1 = evaluateLiveMetrics(res, [1], decoded);
    expect(liveAt1.maxDeflectionMm).toBeCloseTo(res.metrics.maxDeflectionMm, 2);
    expect(liveAt1.p995StressMpa).toBeCloseTo(res.metrics.p995StressMpa, 1);

    // Bending along X creates tension along X, so X-layers must rank weaker than Z/Y layers.
    expect(res.orientations.length).toBeGreaterThanOrEqual(3);
    const xLay = res.orientations.find((o) => o.normal[0] > 0.9)!;
    expect(res.bestOrientation!.interactionIndex).toBeLessThan(xLay.interactionIndex * 0.5);

    // Moving the force onto the mid-span reuses cached mesh and LU factorization.
    const moved = await solveLoadSimulation(doc, {
      body: sc.body,
      clamps: sc.clamps,
      forces: [{ id: "f1", label: "Mid 50 N", point: [30, 0, 5], vector: [0, 0, -50] }],
      material: "PLA",
      printSettings: { mode: "solid" },
      quality: "standard",
      includeFields: false,
    });
    expect(moved.meshStats.meshHit).toBe(true);
    expect(moved.meshStats.factorHit).toBe(true);
    expect(moved.metrics.maxDeflectionMm).toBeLessThan(res.metrics.maxDeflectionMm * 0.6);

    // Unmatched load returns a structured FeaWorkerError with error code.
    await expect(
      solveLoadSimulation(doc, {
        body: sc.body,
        clamps: sc.clamps,
        forces: [{ id: "f_far", label: "Floating", point: [500, 500, 500], vector: [0, 0, -10] }],
        material: "PLA",
        printSettings: { mode: "solid" },
        quality: "fast",
        includeFields: false,
      }),
    ).rejects.toBeInstanceOf(FeaWorkerError);

    // HTTP GET and POST /api/session/:id/sim routes work end-to-end.
    const getRes = await SIM_ROUTE.GET({
      request: new Request(`http://localhost/api/session/${doc.id}/sim`),
      params: { id: doc.id },
      open: async () => doc,
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { ok: boolean; feaAvailable: boolean; scenarios: unknown[] };
    expect(getJson.ok).toBe(true);
    expect(getJson.feaAvailable).toBe(true);
    expect(getJson.scenarios).toHaveLength(1);

    const postRes = await SIM_ROUTE.POST({
      request: new Request(`http://localhost/api/session/${doc.id}/sim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: sc.body,
          clamps: sc.clamps,
          forces: sc.forces,
          material: "PLA",
          printSettings: { mode: "solid" },
          quality: "fast",
          includeFields: false,
        }),
      }),
      params: { id: doc.id },
      open: async () => doc,
    });
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as { ok: boolean; result: { metrics: { maxDeflectionMm: number } } };
    expect(postJson.ok).toBe(true);
    expect(postJson.result.metrics.maxDeflectionMm).toBeGreaterThan(8.5);

    const tpuRes = await SIM_ROUTE.POST({
      request: new Request(`http://localhost/api/session/${doc.id}/sim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: sc.body,
          clamps: sc.clamps,
          forces: sc.forces,
          material: "TPU",
          printSettings: { mode: "solid" },
        }),
      }),
      params: { id: doc.id },
      open: async () => doc,
    });
    expect(tpuRes.status).toBe(400);
    expect(((await tpuRes.json()) as { code?: string }).code).toBe("unsupported_material");

    // Viewport faceIds clicks resolve to exact OCC B-rep faces via staged face metadata.
    const meshBytes = new Uint8Array(await new Response((await streamMade(await buildMesh(doc.shown!)))!).arrayBuffer());
    const { mesh } = readMesh(meshBytes);
    const rootFace = mesh.groups.find((g) => Math.abs(g.center[0]) < 0.5)!;
    const tipFace = mesh.groups.find((g) => Math.abs(g.center[0] - 60) < 0.5)!;
    expect(rootFace).toBeDefined();
    expect(tipFace).toBeDefined();
    const byFaceId = await solveLoadSimulation(doc, {
      body: 0,
      clamps: [{ id: "c_ui", label: "Clicked root", faceIds: [rootFace.faceId] }],
      forces: [{ id: "f_ui", label: "Clicked tip", faceIds: [tipFace.faceId], vector: [0, 0, -50] }],
      material: "PLA",
      printSettings: { mode: "solid" },
      quality: "fast",
      includeFields: false,
    });
    expect(byFaceId.metrics.maxDeflectionMm).toBeGreaterThan(9.5);
    expect(byFaceId.metrics.maxDeflectionMm).toBeLessThan(11.6);

    // Advisory MCP check_load runs cleanly, exits OK, and gives honest unverified disclosure.
    const cmd = await CHECK_LOAD.run(
      {
        current: async () => doc,
        id: () => doc.id,
        link: (p) => p,
        asked: new Set(),
        reader: () => ({}),
        bring: async () => ({ error: "unused" }),
      },
      { quality: "fast" },
    );
    expect(cmd.exit).toBe(OK);
    const out = cmd.lines.join("\n");
    expect(out).toContain("[Tip load]");
    expect(out).toContain("below advisory target ratio 20x");
    expect(out).toContain("Reaction equilibrium:");
    expect(out).toContain("Print orientation interlayer ranking");
    expect(out).toContain("does not model printed walls/infill");
    expect(out.toLowerCase()).not.toContain("estimated pass");

    // Advisory MCP check_load stays OK even when a case is refused (e.g. TPU elastomer).
    const tpuCmd = await CHECK_LOAD.run(
      {
        current: async () => doc,
        id: () => doc.id,
        link: (p) => p,
        asked: new Set(),
        reader: () => ({}),
        bring: async () => ({ error: "unused" }),
      },
      { material: "TPU", quality: "fast" },
    );
    expect(tpuCmd.exit).toBe(OK);
    expect(tpuCmd.lines.join("\n")).toContain("unsupported_material");
  });

  it("matches TypeScript Gauss-point superposition against 100 independent two-force solves through cancellation and reversal", { timeout: 120_000 }, async () => {
    const TWO_FORCE_BEAM = `from build123d import *
from ocp_vscode import show

beam = Pos(30, 0, 0) * Box(60, 12, 10)
beam.label = "TwoForceBeam"
clamp(beam.faces().sort_by(Axis.X)[0], label="Root")
load(beam.faces().sort_by(Axis.X)[-1], (0, 0, -25), label="Tip down")
load(beam.faces().sort_by(Axis.Z)[-1], (0, 12, 20), label="Top pull+side")
show(beam)
`;
    const doc = await getSession(`sim-twoforce-${Date.now()}`);
    const built = await mutateCode(doc, () => TWO_FORCE_BEAM, "build two-force cantilever beam");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);
    const init = await simInit(doc);
    expect(init.scenarios).toHaveLength(1);
    const sc = init.scenarios[0]!;
    expect(sc.forces).toHaveLength(2);

    const base = await solveLoadSimulation(doc, {
      body: sc.body,
      clamps: sc.clamps,
      forces: sc.forces,
      material: "PLA",
      printSettings: { mode: "solid" },
      quality: "fast",
      includeFields: true,
    });
    expect(base.fields?.forceCount).toBe(2);
    const decoded = decodeSimFields(base.fields!);

    // Sweep 10x10 = 100 combinations across negative reversal, cancellation, and opposing directions.
    const grid = [-1.5, -1.1, -0.75, -0.4, -0.15, 0.15, 0.4, 0.75, 1.1, 1.5];
    let maxDispRelErr = 0;
    let maxP995RelErr = 0;
    let maxHotspotDriftMm = 0;
    let checkedNonDegenerate = 0;
    const elemH = base.fields!.gpElementH;

    for (const s1 of grid) {
      for (const s2 of grid) {
        const live = evaluateLiveMetrics(base, [s1, s2], decoded);
        const f1 = sc.forces[0]!;
        const f2 = sc.forces[1]!;
        const indep = await solveLoadSimulation(doc, {
          body: sc.body,
          clamps: sc.clamps,
          forces: [
            { ...f1, vector: [f1.vector[0] * s1, f1.vector[1] * s1, f1.vector[2] * s1] },
            { ...f2, vector: [f2.vector[0] * s2, f2.vector[1] * s2, f2.vector[2] * s2] },
          ],
          material: "PLA",
          printSettings: { mode: "solid" },
          quality: "fast",
          includeFields: false,
        });

        const dispRef = Math.max(indep.metrics.maxDeflectionMm, 1e-6);
        const p995Ref = Math.max(indep.metrics.p995StressMpa, 1e-6);
        const dispErr = Math.abs(live.maxDeflectionMm - indep.metrics.maxDeflectionMm) / dispRef;
        const p995Err = Math.abs(live.p995StressMpa - indep.metrics.p995StressMpa) / p995Ref;
        if (dispErr > maxDispRelErr) maxDispRelErr = dispErr;
        if (p995Err > maxP995RelErr) maxP995RelErr = p995Err;

        if (indep.metrics.peakStressMpa > 0.5) {
          checkedNonDegenerate++;
          const dx = live.peakAt[0] - indep.metrics.peakAt[0];
          const dy = live.peakAt[1] - indep.metrics.peakAt[1];
          const dz = live.peakAt[2] - indep.metrics.peakAt[2];
          const drift = Math.hypot(dx, dy, dz);
          if (drift > maxHotspotDriftMm) maxHotspotDriftMm = drift;
          // Top recommended orientation matches independent solve when margins are non-tied.
          if (indep.orientations.length >= 2 && indep.orientations[0]!.interactionIndex < indep.orientations[1]!.interactionIndex * 0.98) {
            expect(live.orientations[0]?.label).toBe(indep.orientations[0]?.label);
          }
        }
      }
    }

    expect(checkedNonDegenerate).toBe(100);
    expect(maxDispRelErr).toBeLessThan(0.01);
    expect(maxP995RelErr).toBeLessThan(0.01);
    expect(maxHotspotDriftMm).toBeLessThanOrEqual(elemH);
  });

  it("populates distinct per-body print layer normals in simInit.printDefaults.layerNormalsByBody", { timeout: 120_000 }, async () => {
    const MULTI_BODY = `from build123d import *
from ocp_vscode import show

flat = Box(30, 10, 6)
flat.label = "flat"
side = Pos(40, 0, 0) * Box(30, 10, 6)
side.label = "side"

show(flat, side)

def printed():
    side.location = Pos(40, 0, 0) * Rot(0, 90, 0)
`;
    const doc = await getSession(`sim-multibody-${Date.now()}`);
    const built = await mutateCode(doc, () => MULTI_BODY, "build multi-body printed pose");
    expect(built.ok, built.ok ? "" : built.error).toBe(true);
    const init = await simInit(doc);
    const byBody = init.printDefaults.layerNormalsByBody;
    expect(byBody).toBeDefined();
    // Body 0 prints flat (not moved in printed(), so defaults to Z), while Body 1 is rotated 90 deg about Y (layer normal ~ X).
    expect(byBody![0]).toBeUndefined();
    expect(Math.abs(byBody![1]?.[0] ?? 0)).toBeGreaterThan(0.95);
  });
});

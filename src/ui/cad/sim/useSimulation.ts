import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { randomUuid } from "@platform/shared/uuid.ts";
import { sendJson } from "@platform/ui/fetch.ts";
import type { SimForce, SimInitResponse, SimQuality, SimResult, SimScenario, Vec3 } from "../../../cad/sim/types";
import {
  commitForceScale,
  decodeSimFields,
  defaultForceVector,
  evaluateLiveMetrics,
  formatSimPrompt,
  moveForceAnchor,
  solvedForceMagnitude,
  vecLength,
  type DecodedSimFields,
} from "./simMath";
import type { SimTool } from "./SimHud";
import type { SimViewportHandle, SurfaceHit } from "./simView";

/**
 * React state controller for interactive 3D FEA stress tests: loads declared
 * `clamp()`/`load()` cases and runtime availability from `/api/session/$id/sim`,
 * manages interactive clamp/force edits, drives 60 fps volume-weighted
 * Gauss-point superposition, and executes race-safe backend FEA solves.
 */

interface Options {
  sessionId: string | null;
  build: string | undefined;
  active: boolean;
  viewport: RefObject<SimViewportHandle | null>;
  onAsk: (text: string) => void;
}

function scenarioSolveKey(sc: SimScenario, build: string | undefined, feaAvailable: boolean): string {
  return JSON.stringify({
    build,
    feaAvailable,
    body: sc.body,
    material: sc.material,
    printSettings: sc.printSettings,
    clamps: sc.clamps,
    forces: sc.forces,
    limits: sc.limits,
  });
}

function makeEmptyScenario(index: number, defaults: SimInitResponse["printDefaults"] | null): SimScenario {
  return {
    id: `case-${randomUuid().slice(0, 8)}`,
    name: index === 0 ? "Load test" : `Load test ${index + 1}`,
    body: 0,
    material: defaults?.material ?? "PLA",
    printSettings: {
      mode: "solid",
      sustained: false,
    },
    clamps: [],
    forces: [],
    limits: {},
  };
}

export function useSimulation({ sessionId, build, active, viewport, onAsk }: Options) {
  const [feaAvailable, setFeaAvailable] = useState(true);
  const [feaDesktop, setFeaDesktop] = useState(false);
  const [feaHint, setFeaHint] = useState<string | null>(null);
  const [installingFea, setInstallingFea] = useState(false);
  const [initTick, setInitTick] = useState(0);
  const [defaults, setDefaults] = useState<SimInitResponse["printDefaults"] | null>(null);
  const [scenarios, setScenarios] = useState<SimScenario[]>(() => [makeEmptyScenario(0, null)]);
  const [activeId, setActiveId] = useState<string>(() => scenarios[0]!.id);
  const [tool, setTool] = useState<SimTool>("clamp");
  const [result, setResult] = useState<SimResult | null>(null);
  const [decoded, setDecoded] = useState<DecodedSimFields | null>(null);
  const [forceScales, setForceScales] = useState<number[]>([]);
  const [exaggerateOn, setExaggerateOn] = useState(true);
  const [exaggerateFactor, setExaggerateFactor] = useState(10);
  const [solving, setSolving] = useState(false);
  const [roughPreview, setRoughPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clientIdRef = useRef(`sim-${randomUuid().slice(0, 12)}`);
  const declaredRef = useRef<SimScenario[]>([]);
  const solveReqId = useRef(0);
  const draggingMoveRef = useRef(false);
  const previewInFlightRef = useRef(false);
  const pendingPreviewRef = useRef<SimScenario | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const solveAbortRef = useRef<AbortController | null>(null);
  const skipEffectSolveKeyRef = useRef<string | null>(null);

  const scenario = useMemo(() => scenarios.find((s) => s.id === activeId) ?? scenarios[0]!, [scenarios, activeId]);
  const scenarioRef = useRef(scenario);
  scenarioRef.current = scenario;

  const cancelPendingPreview = useCallback(() => {
    draggingMoveRef.current = false;
    pendingPreviewRef.current = null;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
  }, []);

  useEffect(() => {
    solveReqId.current++;
    cancelPendingPreview();
    solveAbortRef.current?.abort();
    solveAbortRef.current = null;
    skipEffectSolveKeyRef.current = null;
    setResult(null);
    setDecoded(null);
    setForceScales([]);
    setError(null);
    setSolving(false);
    setRoughPreview(false);
    const fresh = makeEmptyScenario(0, null);
    setScenarios([fresh]);
    setActiveId(fresh.id);
    declaredRef.current = [];
  }, [sessionId, cancelPendingPreview]);

  useEffect(
    () => () => {
      cancelPendingPreview();
      solveAbortRef.current?.abort();
    },
    [cancelPendingPreview],
  );

  // Load declared clamp()/load() cases, print defaults, and FEA runtime status on activation or rebuild.
  useEffect(() => {
    if (!active || !sessionId || !build) return;
    let cancelled = false;
    void fetch(`/api/session/${encodeURIComponent(sessionId)}/sim`)
      .then((r) => (r.ok ? (r.json() as Promise<SimInitResponse>) : null))
      .then((data) => {
        if (cancelled || !data?.ok) return;
        setFeaAvailable(data.feaAvailable);
        setFeaDesktop(Boolean(data.feaDesktop));
        setFeaHint(data.feaHint ?? null);
        setDefaults(data.printDefaults);
        declaredRef.current = data.scenarios;
        if (data.scenarios.length > 0) {
          setScenarios((cur) => {
            const hadCustom = cur.some((c) => !c.declared && (c.clamps.length > 0 || c.forces.length > 0));
            return hadCustom ? [...data.scenarios, ...cur.filter((c) => !c.declared)] : data.scenarios;
          });
          setActiveId((curId) => (data.scenarios.some((s) => s.id === curId) ? curId : data.scenarios[0]!.id));
          setTool("select");
        } else {
          setScenarios((cur) => {
            if (cur.length === 1 && cur[0]!.clamps.length === 0 && cur[0]!.forces.length === 0) {
              const updated: SimScenario = {
                ...cur[0]!,
                material: data.printDefaults.material,
                printSettings: {
                  mode: "solid",
                  sustained: !!cur[0]!.printSettings.sustained,
                },
              };
              return [updated];
            }
            return cur;
          });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [active, sessionId, build, initTick]);

  const handleInstallFea = useCallback(async () => {
    if (!sessionId || installingFea) return;
    setInstallingFea(true);
    setError(null);
    try {
      const res = await sendJson(`/api/session/${encodeURIComponent(sessionId)}/sim`, { action: "install_fea" });
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !body.ok) {
        setError(body.error ?? "Failed to install optional FEA solver layer.");
        return;
      }
      setInitTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setInstallingFea(false);
    }
  }, [sessionId, installingFea]);

  const clearSolveState = useCallback(() => {
    solveReqId.current++;
    cancelPendingPreview();
    solveAbortRef.current?.abort();
    solveAbortRef.current = null;
    skipEffectSolveKeyRef.current = null;
    setResult(null);
    setDecoded(null);
    setForceScales([]);
    setRoughPreview(false);
    setSolving(false);
    setError(null);
  }, [cancelPendingPreview]);

  const runSolve = useCallback(
    async (sc: SimScenario, quality: SimQuality = "standard", isRough = false) => {
      if (!sessionId || !build || !feaAvailable) return;
      if (!sc.clamps.length || !sc.forces.length) {
        clearSolveState();
        return;
      }
      cancelPendingPreview();
      solveAbortRef.current?.abort();
      const ac = new AbortController();
      solveAbortRef.current = ac;
      const reqId = ++solveReqId.current;
      setSolving(true);
      setRoughPreview(isRough);
      setError(null);
      try {
        const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}/sim`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-sim-client": clientIdRef.current,
          },
          body: JSON.stringify({
            body: sc.body,
            clamps: sc.clamps,
            forces: sc.forces,
            material: sc.material,
            printSettings: sc.printSettings,
            limits: sc.limits,
            quality,
            includeFields: true,
          }),
          signal: ac.signal,
        });
        const body = (await res.json()) as { ok: boolean; result?: SimResult; error?: string };
        if (ac.signal.aborted || solveReqId.current !== reqId) return;
        if (!body.ok || !body.result) {
          setResult(null);
          setDecoded(null);
          setForceScales([]);
          setRoughPreview(false);
          setError(body.error ?? "Simulation failed");
          return;
        }
        setResult(body.result);
        setDecoded(body.result.fields ? decodeSimFields(body.result.fields) : null);
        setForceScales(sc.forces.map(() => 1));
        setExaggerateFactor((prev) => (prev === 10 || !isRough ? body.result!.metrics.autoExaggerate : prev));
        setRoughPreview(isRough);
      } catch (e) {
        if (ac.signal.aborted || solveReqId.current !== reqId) return;
        setResult(null);
        setDecoded(null);
        setForceScales([]);
        setRoughPreview(false);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (solveAbortRef.current === ac) solveAbortRef.current = null;
        if (solveReqId.current === reqId) setSolving(false);
      }
    },
    [sessionId, build, feaAvailable, clearSolveState, cancelPendingPreview],
  );

  const solveKey = useMemo(() => scenarioSolveKey(scenario, build, feaAvailable), [build, feaAvailable, scenario]);

  useEffect(() => {
    if (!active) {
      skipEffectSolveKeyRef.current = null;
      return;
    }
    if (!feaAvailable || draggingMoveRef.current) return;
    if (skipEffectSolveKeyRef.current === solveKey) {
      skipEffectSolveKeyRef.current = null;
      return;
    }
    skipEffectSolveKeyRef.current = null;
    void runSolve(scenario, "standard", false);
  }, [active, solveKey]);

  const live = useMemo(() => {
    if (!result) return null;
    const scales = forceScales.length === result.forces.length ? forceScales : result.forces.map(() => 1);
    return evaluateLiveMetrics(result, scales, decoded);
  }, [result, forceScales, decoded]);

  useEffect(() => {
    if (!active) {
      viewport.current?.setSimRender?.(null);
      return;
    }
    const clampedFaceIds = scenario.clamps.flatMap((c) => c.faceIds ?? []);
    viewport.current?.setSimRender?.({
      active: true,
      body: scenario.body,
      clampedFaceIds,
      result,
      decoded,
      forceScales: forceScales.length === scenario.forces.length ? forceScales : scenario.forces.map(() => 1),
      liveDesignStressMpa: live?.designStressMpa,
      exaggerate: exaggerateOn ? exaggerateFactor : 1,
      showGhost: exaggerateOn,
    });
  }, [active, scenario.body, scenario.clamps, scenario.forces.length, result, decoded, forceScales, live?.designStressMpa, exaggerateOn, exaggerateFactor, viewport]);

  const updateScenario = useCallback(
    (patch: Partial<SimScenario>) => {
      if (patch.body !== undefined && patch.body !== scenario.body) setError(null);
      setScenarios((cur) =>
        cur.map((sc) => {
          if (sc.id !== scenario.id) return sc;
          const bodyChanged = patch.body !== undefined && patch.body !== sc.body;
          let printSettings = patch.printSettings ?? sc.printSettings;
          if (bodyChanged && !patch.printSettings) {
            const { layerNormal: _prevNormal, ...restPrint } = sc.printSettings;
            const bodyNormal = defaults?.layerNormalsByBody?.[patch.body!];
            printSettings = bodyNormal ? { ...restPrint, layerNormal: bodyNormal } : restPrint;
          }
          return {
            ...sc,
            ...patch,
            printSettings,
            ...(sc.declared ? { edited: true } : {}),
          };
        }),
      );
    },
    [scenario.id, scenario.body, defaults],
  );

  const handleSelectScenario = useCallback(
    (id: string) => {
      if (id === activeId) return;
      clearSolveState();
      setActiveId(id);
    },
    [activeId, clearSolveState],
  );

  const handleSurfacePick = useCallback(
    (hit: SurfaceHit) => {
      if (!feaAvailable) return;
      const hasItems = scenario.clamps.length > 0 || scenario.forces.length > 0;
      if (hasItems && hit.face.body !== scenario.body) {
        setError("Single-body FEA: place clamps and loads on the same part, or switch the simulated part above.");
        return;
      }
      setError(null);
      if (tool === "clamp") {
        const idx = scenario.clamps.length + 1;
        const nextClamps = [
          ...scenario.clamps,
          {
            id: `clamp-${randomUuid().slice(0, 6)}`,
            label: idx === 1 ? "Clamp 1" : `Clamp ${idx}`,
            faceIds: [hit.face.faceId],
            point: hit.face.center,
            normal: hit.normal,
          },
        ];
        updateScenario({ body: hit.face.body, clamps: nextClamps });
        if (scenario.forces.length === 0) setTool("force");
      } else if (tool === "force") {
        const idx = scenario.forces.length + 1;
        // Apply clicked forces as a localized patch at the click point so initial placement and dragging are continuous.
        const nextForces: SimForce[] = [
          ...scenario.forces,
          {
            id: `force-${randomUuid().slice(0, 6)}`,
            label: idx === 1 ? "Load" : `Load ${idx}`,
            point: hit.point,
            normal: hit.normal,
            vector: defaultForceVector(hit.normal, 50),
          },
        ];
        updateScenario({ body: hit.face.body, forces: nextForces });
        setTool("select");
      }
    },
    [feaAvailable, tool, scenario.body, scenario.clamps, scenario.forces, updateScenario],
  );

  const handleLiveScale = useCallback(
    (forceId: string, scale: number) => {
      const idx = scenario.forces.findIndex((f) => f.id === forceId);
      if (idx < 0) return;
      setForceScales((cur) => {
        const next = cur.length === scenario.forces.length ? cur.slice() : scenario.forces.map(() => 1);
        next[idx] = scale;
        return next;
      });
    },
    [scenario.forces],
  );

  const handleCommitScale = useCallback(
    (forceId: string, newVector: Vec3) => {
      const idx = scenario.forces.findIndex((f) => f.id === forceId);
      if (idx >= 0 && result) {
        const solvedMag = solvedForceMagnitude(scenario.forces[idx]!, idx, result);
        if (solvedMag > 1e-6) {
          setForceScales((cur) => {
            const next = cur.length === result.forces.length ? cur.slice() : result.forces.map(() => 1);
            next[idx] = commitForceScale(cur[idx] ?? 1, newVector, solvedMag);
            return next;
          });
        }
      }
      updateScenario({
        forces: scenario.forces.map((f) => (f.id === forceId ? { ...f, vector: newVector } : f)),
      });
    },
    [scenario.forces, result, updateScenario],
  );

  const drainPreview = useCallback(async () => {
    if (previewInFlightRef.current) return;
    if (!sessionId || !build || !feaAvailable) {
      pendingPreviewRef.current = null;
      return;
    }
    previewInFlightRef.current = true;
    solveAbortRef.current?.abort();
    solveAbortRef.current = null;
    const dragEpoch = ++solveReqId.current;
    try {
      while (pendingPreviewRef.current && draggingMoveRef.current && solveReqId.current === dragEpoch) {
        const nextSc = pendingPreviewRef.current;
        pendingPreviewRef.current = null;
        if (!nextSc.clamps.length || !nextSc.forces.length) break;

        const ac = new AbortController();
        previewAbortRef.current = ac;
        setSolving(true);
        setRoughPreview(true);
        setError(null);
        try {
          const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}/sim`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-sim-client": clientIdRef.current,
            },
            body: JSON.stringify({
              body: nextSc.body,
              clamps: nextSc.clamps,
              forces: nextSc.forces,
              material: nextSc.material,
              printSettings: nextSc.printSettings,
              limits: nextSc.limits,
              quality: "fast",
              includeFields: true,
            }),
            signal: ac.signal,
          });
          const body = (await res.json()) as { ok: boolean; result?: SimResult; error?: string };
          if (ac.signal.aborted || !draggingMoveRef.current || solveReqId.current !== dragEpoch) break;
          if (body.ok && body.result) {
            setResult(body.result);
            setDecoded(body.result.fields ? decodeSimFields(body.result.fields) : null);
            setForceScales(nextSc.forces.map(() => 1));
            setExaggerateFactor((prev) => (prev === 10 ? body.result!.metrics.autoExaggerate : prev));
            setRoughPreview(true);
          } else if (body.error) {
            setError(body.error);
          }
        } catch (e) {
          if (ac.signal.aborted || !draggingMoveRef.current || solveReqId.current !== dragEpoch) break;
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          if (previewAbortRef.current === ac) previewAbortRef.current = null;
        }
      }
    } finally {
      previewInFlightRef.current = false;
      if (pendingPreviewRef.current && draggingMoveRef.current) {
        void drainPreview();
      } else if (solveReqId.current === dragEpoch) {
        setSolving(false);
      }
    }
  }, [sessionId, build, feaAvailable]);

  const handleMoveForcePreview = useCallback(
    (forceId: string, hit: SurfaceHit) => {
      draggingMoveRef.current = true;
      skipEffectSolveKeyRef.current = null;
      const base = scenarioRef.current;
      const nextForces = base.forces.map((f) => (f.id === forceId ? moveForceAnchor(f, hit.point, hit.normal) : f));
      const previewScenario = { ...base, forces: nextForces, ...(base.declared ? { edited: true } : {}) };
      scenarioRef.current = previewScenario;
      setScenarios((cur) => cur.map((sc) => (sc.id === base.id ? previewScenario : sc)));
      pendingPreviewRef.current = previewScenario;
      if (previewInFlightRef.current) return;
      void drainPreview();
    },
    [drainPreview],
  );

  const handleMoveForceCommit = useCallback(
    (forceId: string, hit: SurfaceHit) => {
      cancelPendingPreview();
      const base = scenarioRef.current;
      const nextForces = base.forces.map((f) => (f.id === forceId ? moveForceAnchor(f, hit.point, hit.normal) : f));
      const committed = { ...base, forces: nextForces, ...(base.declared ? { edited: true } : {}) };
      scenarioRef.current = committed;
      skipEffectSolveKeyRef.current = scenarioSolveKey(committed, build, feaAvailable);
      setScenarios((cur) => cur.map((sc) => (sc.id === base.id ? committed : sc)));
      void runSolve(committed, "standard", false);
    },
    [cancelPendingPreview, build, feaAvailable, runSolve],
  );

  const handleUpdateForce = useCallback(
    (forceId: string, patch: Partial<SimForce>) => {
      if (patch.vector && result) {
        const idx = scenario.forces.findIndex((f) => f.id === forceId);
        if (idx >= 0) {
          const prev = scenario.forces[idx]!;
          const solvedMag = solvedForceMagnitude(prev, idx, result);
          const prevLen = vecLength(prev.vector);
          const nextLen = vecLength(patch.vector);
          if (solvedMag > 1e-6 && prevLen > 1e-6 && nextLen > 1e-6) {
            const cos =
              (prev.vector[0] * patch.vector[0] + prev.vector[1] * patch.vector[1] + prev.vector[2] * patch.vector[2]) /
              (prevLen * nextLen);
            if (Math.abs(cos) > 0.99) {
              setForceScales((cur) => {
                const curSign = (cur[idx] ?? 1) < 0 ? -1 : 1;
                const nextScale = (cos < 0 ? -curSign : curSign) * (nextLen / solvedMag);
                const next = cur.length === result.forces.length ? cur.slice() : result.forces.map(() => 1);
                next[idx] = nextScale;
                return next;
              });
            }
          }
        }
      }
      updateScenario({
        forces: scenario.forces.map((f) => (f.id === forceId ? { ...f, ...patch } : f)),
      });
    },
    [scenario.forces, result, updateScenario],
  );

  const handleRemoveForce = useCallback(
    (forceId: string) => {
      updateScenario({ forces: scenario.forces.filter((f) => f.id !== forceId) });
    },
    [scenario.forces, updateScenario],
  );

  const handleRemoveClamp = useCallback(
    (clampId: string) => {
      updateScenario({ clamps: scenario.clamps.filter((c) => c.id !== clampId) });
    },
    [scenario.clamps, updateScenario],
  );

  const handleAddScenario = useCallback(() => {
    clearSolveState();
    const fresh = makeEmptyScenario(scenarios.length, defaults);
    setScenarios((cur) => [...cur, fresh]);
    setActiveId(fresh.id);
    setTool("clamp");
  }, [scenarios.length, defaults, clearSolveState]);

  const handleRemoveScenario = useCallback(
    (id: string) => {
      if (activeId === id) clearSolveState();
      setScenarios((cur) => {
        const rest = cur.filter((s) => s.id !== id);
        if (!rest.length) {
          const fresh = makeEmptyScenario(0, defaults);
          setActiveId(fresh.id);
          return [fresh];
        }
        if (activeId === id) setActiveId(rest[0]!.id);
        return rest;
      });
    },
    [activeId, defaults, clearSolveState],
  );

  const handleResetScenario = useCallback(() => {
    const orig = declaredRef.current.find((d) => d.id === scenario.id);
    if (orig) {
      setScenarios((cur) => cur.map((sc) => (sc.id === scenario.id ? { ...orig, edited: false } : sc)));
      setTool("select");
    } else {
      updateScenario({ clamps: [], forces: [] });
      setTool("clamp");
    }
  }, [scenario.id, updateScenario]);

  const handleFindWeakPoint = useCallback(() => {
    const pt = live?.peakAt ?? result?.metrics.peakAt;
    if (!pt) return;
    viewport.current?.showSpot({ at: pt, name: `Peak ${(live?.peakStressMpa ?? result?.metrics.peakStressMpa ?? 0).toFixed(1)} MPa` });
  }, [live, result, viewport]);

  const handleExplain = useCallback(() => {
    if (!result || !live) return;
    onAsk(formatSimPrompt("explain", scenario, result, live));
  }, [scenario, result, live, onAsk]);

  const handleStrengthen = useCallback(() => {
    if (!result || !live) return;
    onAsk(formatSimPrompt("strengthen", scenario, result, live));
  }, [scenario, result, live, onAsk]);

  return {
    feaAvailable,
    feaDesktop,
    feaHint,
    installingFea,
    handleInstallFea,
    scenarios,
    activeId,
    handleSelectScenario,
    scenario,
    tool,
    setTool,
    result,
    live,
    forceScales,
    solving,
    roughPreview,
    error,
    exaggerateOn,
    setExaggerateOn,
    exaggerateFactor,
    setExaggerateFactor,
    updateScenario,
    handleSurfacePick,
    handleLiveScale,
    handleCommitScale,
    handleMoveForcePreview,
    handleMoveForceCommit,
    handleUpdateForce,
    handleRemoveForce,
    handleRemoveClamp,
    handleAddScenario,
    handleRemoveScenario,
    handleResetScenario,
    handleFindWeakPoint,
    handleExplain,
    handleStrengthen,
  };
}

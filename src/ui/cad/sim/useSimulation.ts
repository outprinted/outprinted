import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { randomUuid } from "@platform/shared/uuid.ts";
import { sendJson } from "@platform/ui/fetch.ts";
import type { SimForce, SimInitResponse, SimQuality, SimResult, SimScenario, Vec3 } from "../../../cad/sim/types";
import type { ViewportHandle } from "../Viewport";
import { decodeSimFields, defaultForceVector, evaluateLiveMetrics, formatSimPrompt, vecLength, type DecodedSimFields } from "./simMath";
import type { SimTool } from "./SimHud";
import type { SurfaceHit } from "./simView";

/**
 * React state controller for interactive 3D load simulations: loads declared
 * `clamp()`/`load()` cases from `/api/session/$id/sim`, manages interactive
 * clamp/force edits, drives 60 fps WebGL superposition updates, and runs
 * race-safe FEA solves on the warm backend worker.
 */

interface Options {
  sessionId: string | null;
  build: string | undefined;
  active: boolean;
  viewport: RefObject<ViewportHandle | null>;
  onAsk: (text: string) => void;
}

function makeEmptyScenario(index: number, defaults: SimInitResponse["printDefaults"] | null): SimScenario {
  return {
    id: `case-${randomUuid().slice(0, 8)}`,
    name: index === 0 ? "Load test" : `Load test ${index + 1}`,
    body: 0,
    material: defaults?.material ?? "PLA",
    printSettings: {
      mode: defaults?.mode ?? "solid",
      walls: defaults?.walls ?? 2,
      infill: defaults?.infill ?? 15,
      sustained: false,
      ...(defaults?.layerNormal ? { layerNormal: defaults.layerNormal } : {}),
    },
    clamps: [],
    forces: [],
    limits: { requiredSafetyFactor: 2.0 },
  };
}

export function useSimulation({ sessionId, build, active, viewport, onAsk }: Options) {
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

  const declaredRef = useRef<SimScenario[]>([]);
  const solveReqId = useRef(0);
  const draggingMoveRef = useRef(false);

  const scenario = useMemo(() => scenarios.find((s) => s.id === activeId) ?? scenarios[0]!, [scenarios, activeId]);

  // Reset when switching documents.
  useEffect(() => {
    solveReqId.current++;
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
  }, [sessionId]);

  // Load declared clamp()/load() cases and print defaults whenever Simulation activates or the build updates.
  useEffect(() => {
    if (!active || !sessionId || !build) return;
    let cancelled = false;
    void fetch(`/api/session/${encodeURIComponent(sessionId)}/sim`)
      .then((r) => (r.ok ? (r.json() as Promise<SimInitResponse>) : null))
      .then((data) => {
        if (cancelled || !data?.ok) return;
        setDefaults(data.printDefaults);
        declaredRef.current = data.scenarios;
        if (data.scenarios.length > 0) {
          setScenarios((cur) => {
            const hadCustom = cur.some((c) => !c.declared && (c.clamps.length > 0 || c.forces.length > 0));
            const next = hadCustom ? [...data.scenarios, ...cur.filter((c) => !c.declared)] : data.scenarios;
            return next;
          });
          setActiveId((curId) => (data.scenarios.some((s) => s.id === curId) ? curId : data.scenarios[0]!.id));
          setTool("select");
        } else {
          setScenarios((cur) => {
            if (cur.length === 1 && cur[0]!.clamps.length === 0 && cur[0]!.forces.length === 0) {
              const updated = {
                ...cur[0]!,
                material: data.printDefaults.material,
                printSettings: {
                  ...cur[0]!.printSettings,
                  mode: data.printDefaults.mode,
                  walls: data.printDefaults.walls,
                  infill: data.printDefaults.infill,
                  ...(data.printDefaults.layerNormal ? { layerNormal: data.printDefaults.layerNormal } : {}),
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
  }, [active, sessionId, build]);

  const runSolve = useCallback(
    async (sc: SimScenario, quality: SimQuality = "standard", isRough = false) => {
      if (!sessionId || !build) return;
      if (!sc.clamps.length || !sc.forces.length) {
        solveReqId.current++;
        setResult(null);
        setDecoded(null);
        setForceScales([]);
        setSolving(false);
        setRoughPreview(false);
        setError(null);
        return;
      }
      const reqId = ++solveReqId.current;
      setSolving(true);
      setRoughPreview(isRough);
      setError(null);
      try {
        const res = await sendJson(`/api/session/${encodeURIComponent(sessionId)}/sim`, {
          body: sc.body,
          clamps: sc.clamps,
          forces: sc.forces,
          material: sc.material,
          printSettings: sc.printSettings,
          limits: sc.limits,
          quality,
          includeFields: true,
        });
        const body = (await res.json()) as { ok: boolean; result?: SimResult; error?: string };
        if (solveReqId.current !== reqId) return;
        if (!body.ok || !body.result) {
          setError(body.error ?? "Simulation failed");
          return;
        }
        setResult(body.result);
        setDecoded(body.result.fields ? decodeSimFields(body.result.fields) : null);
        setForceScales(sc.forces.map(() => 1));
        setExaggerateFactor((prev) => (prev === 10 || !isRough ? body.result!.metrics.autoExaggerate : prev));
        setRoughPreview(isRough);
      } catch (e) {
        if (solveReqId.current === reqId) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (solveReqId.current === reqId) setSolving(false);
      }
    },
    [sessionId, build],
  );

  // Trigger solve whenever active scenario inputs change while Simulate is active.
  const solveKey = useMemo(
    () =>
      JSON.stringify({
        build,
        body: scenario.body,
        material: scenario.material,
        printSettings: scenario.printSettings,
        clamps: scenario.clamps,
        forces: scenario.forces,
        limits: scenario.limits,
      }),
    [build, scenario],
  );

  useEffect(() => {
    if (!active || draggingMoveRef.current) return;
    void runSolve(scenario, "standard", false);
  }, [active, solveKey]);

  // Clear WebGL sim overlay when leaving Simulate mode.
  useEffect(() => {
    if (!active) {
      viewport.current?.setSimRender(null);
      return;
    }
    const clampedFaceIds = scenario.clamps.flatMap((c) => c.faceIds ?? []);
    viewport.current?.setSimRender({
      active: true,
      body: scenario.body,
      clampedFaceIds,
      result,
      decoded,
      forceScales: forceScales.length === scenario.forces.length ? forceScales : scenario.forces.map(() => 1),
      exaggerate: exaggerateOn ? exaggerateFactor : 1,
      showGhost: exaggerateOn,
    });
  }, [active, scenario.body, scenario.clamps, scenario.forces.length, result, decoded, forceScales, exaggerateOn, exaggerateFactor, viewport]);

  const live = useMemo(() => {
    if (!result) return null;
    const scales = forceScales.length === result.forces.length ? forceScales : result.forces.map(() => 1);
    return evaluateLiveMetrics(result, scales, decoded);
  }, [result, forceScales, decoded]);

  const updateScenario = useCallback(
    (patch: Partial<SimScenario>) => {
      setScenarios((cur) =>
        cur.map((sc) => (sc.id === scenario.id ? { ...sc, ...patch, ...(sc.declared ? { edited: true } : {}) } : sc)),
      );
    },
    [scenario.id],
  );

  const handleSurfacePick = useCallback(
    (hit: SurfaceHit) => {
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
        // Smooth two-click onboarding: once first clamp is placed with no forces yet, arm Add force automatically.
        if (scenario.forces.length === 0) setTool("force");
      } else if (tool === "force") {
        const idx = scenario.forces.length + 1;
        const nextForces: SimForce[] = [
          ...scenario.forces,
          {
            id: `force-${randomUuid().slice(0, 6)}`,
            label: idx === 1 ? "Load" : `Load ${idx}`,
            faceIds: [hit.face.faceId],
            point: hit.point,
            normal: hit.normal,
            vector: defaultForceVector(hit.normal, 50),
          },
        ];
        updateScenario({ body: hit.face.body, forces: nextForces });
        setTool("select");
      }
    },
    [tool, scenario.clamps, scenario.forces, updateScenario],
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
      // Pure magnitude scaling updates scenario vector cleanly; reset live scale back to 1 when solve updates.
      updateScenario({
        forces: scenario.forces.map((f) => (f.id === forceId ? { ...f, vector: newVector } : f)),
      });
    },
    [scenario.forces, updateScenario],
  );

  const handleMoveForcePreview = useCallback(
    (forceId: string, hit: SurfaceHit) => {
      draggingMoveRef.current = true;
      const nextForces = scenario.forces.map((f) => {
        if (f.id !== forceId) return f;
        const mag = vecLength(f.vector) || 50;
        return {
          ...f,
          faceIds: undefined,
          regions: undefined,
          point: hit.point,
          normal: hit.normal,
          vector: defaultForceVector(hit.normal, mag),
        };
      });
      const previewScenario = { ...scenario, forces: nextForces, ...(scenario.declared ? { edited: true } : {}) };
      setScenarios((cur) => cur.map((sc) => (sc.id === scenario.id ? previewScenario : sc)));
      void runSolve(previewScenario, "fast", true);
    },
    [scenario, runSolve],
  );

  const handleMoveForceCommit = useCallback(
    (forceId: string, hit: SurfaceHit) => {
      draggingMoveRef.current = false;
      const nextForces = scenario.forces.map((f) => {
        if (f.id !== forceId) return f;
        const mag = vecLength(f.vector) || 50;
        return {
          ...f,
          faceIds: undefined,
          regions: undefined,
          point: hit.point,
          normal: hit.normal,
          vector: defaultForceVector(hit.normal, mag),
        };
      });
      const committed = { ...scenario, forces: nextForces, ...(scenario.declared ? { edited: true } : {}) };
      setScenarios((cur) => cur.map((sc) => (sc.id === scenario.id ? committed : sc)));
      void runSolve(committed, "standard", false);
    },
    [scenario, runSolve],
  );

  const handleUpdateForce = useCallback(
    (forceId: string, patch: Partial<SimForce>) => {
      updateScenario({
        forces: scenario.forces.map((f) => (f.id === forceId ? { ...f, ...patch } : f)),
      });
    },
    [scenario.forces, updateScenario],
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
    const fresh = makeEmptyScenario(scenarios.length, defaults);
    setScenarios((cur) => [...cur, fresh]);
    setActiveId(fresh.id);
    setTool("clamp");
  }, [scenarios.length, defaults]);

  const handleRemoveScenario = useCallback(
    (id: string) => {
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
    [activeId, defaults],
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
    scenarios,
    activeId,
    setActiveId,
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

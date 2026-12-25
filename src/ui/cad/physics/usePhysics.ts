import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { applyMassOverrides } from "../../../cad/physics/mjcf";
import type { GrabMode, PhysicsSnapshot } from "../../../cad/physics/sim";
import type {
  CompiledPhysicsScene,
  DeclaredTrial,
  InitialPenetration,
  PhysicsTrialReport,
  Vec3,
} from "../../../cad/physics/types";
import type { Ask } from "../../workbench/rail";
import type { ViewportHandle } from "../Viewport";
import type { PhysicsWorkerIn, PhysicsWorkerOut } from "./worker";

/**
 * Interactive MuJoCo `Try it` React controller: fetches compiled scene & CoACD
 * hulls on demand, drives a dedicated MuJoCo 4.2 Web Worker at fixed 1 ms
 * ticks with rAF sync, streams poses into `ViewportHandle`, supports 6-DOF
 * force/torque-limited hand grabbing, joint-space dragging, independent spawn
 * poses, measured mass overrides, and repeatable trial checks.
 */

interface Options {
  sessionId: string | null;
  build: string | null;
  viewport: RefObject<ViewportHandle | null>;
  ask: (a: Ask) => void;
  onExit: () => void;
}

export function usePhysics({ sessionId, build, viewport, ask, onExit }: Options) {
  const [active, setActive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baseScene, setBaseScene] = useState<CompiledPhysicsScene | null>(null);
  const [scene, setScene] = useState<CompiledPhysicsScene | null>(null);
  const [snapshot, setSnapshot] = useState<PhysicsSnapshot | null>(null);
  const [penetrations, setPenetrations] = useState<InitialPenetration[]>([]);
  const [posePenetrations, setPosePenetrations] = useState<Record<string, InitialPenetration[]>>({});
  const [activePoseId, setActivePoseId] = useState<string>("cad");
  const [playing, setPlaying] = useState(true);
  const [slowMo, setSlowMo] = useState(false);
  const [showCollisions, setShowCollisions] = useState(false);
  const [panelOpen, setPanelOpen] = useState(true);
  const [grabbingLabel, setGrabbingLabel] = useState<string | null>(null);
  const [grabMode, setGrabMode] = useState<GrabMode | null>(null);
  const [heldBody, setHeldBody] = useState<{ bodyId: string; label: string } | null>(null);
  const [massOverrides, setMassOverrides] = useState<Record<string, number>>({});
  const [trialReports, setTrialReports] = useState<Record<string, PhysicsTrialReport>>({});
  const [verifyingTrialId, setVerifyingTrialId] = useState<string | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const readyRef = useRef(false);
  const steppingRef = useRef(false);
  const buildIdRef = useRef("");
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const slowMoRef = useRef(slowMo);
  slowMoRef.current = slowMo;
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const posePensRef = useRef(posePenetrations);
  posePensRef.current = posePenetrations;
  const activePoseRef = useRef(activePoseId);
  activePoseRef.current = activePoseId;
  const pendingVerifyQueue = useRef<DeclaredTrial[]>([]);

  const post = useCallback((msg: PhysicsWorkerIn) => {
    workerRef.current?.postMessage(msg);
  }, []);

  const stopWorker = useCallback(() => {
    readyRef.current = false;
    steppingRef.current = false;
    pendingVerifyQueue.current = [];
    if (workerRef.current) {
      workerRef.current.postMessage({ type: "dispose" } satisfies PhysicsWorkerIn);
      workerRef.current.terminate();
      workerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    stopWorker();
    viewport.current?.disposePhysics();
    setActive(false);
    setScene(null);
    setBaseScene(null);
    setSnapshot(null);
    setPenetrations([]);
    setPosePenetrations({});
    setActivePoseId("cad");
    setGrabbingLabel(null);
    setGrabMode(null);
    setHeldBody(null);
    setError(null);
    setVerifyingTrialId(null);
    onExit();
  }, [onExit, stopWorker, viewport]);

  const startWorkerWithScene = useCallback(
    (
      sc: CompiledPhysicsScene,
      initPen: InitialPenetration[],
      colVisible: boolean,
      opts?: { poseId?: string; preservePlaying?: boolean; preserveCamera?: boolean },
    ) => {
      stopWorker();
      const bId = `${sc.build}:${Date.now()}`;
      buildIdRef.current = bId;
      viewport.current?.mountPhysics(sc, initPen, colVisible, opts?.preserveCamera);

      const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
      workerRef.current = w;
      w.onmessage = (ev: MessageEvent<PhysicsWorkerOut>) => {
        const msg = ev.data;
        if (msg.buildId !== buildIdRef.current) return;
        if (msg.type === "error") {
          setError(msg.message);
          setLoading(false);
          steppingRef.current = false;
          setVerifyingTrialId(null);
          return;
        }
        if (msg.type === "ready") {
          readyRef.current = true;
          steppingRef.current = false;
          setPosePenetrations(msg.posePenetrations);
          setPenetrations(msg.initialPenetrations);
          setActivePoseId(msg.snapshot.activePoseId);
          setSnapshot(msg.snapshot);
          viewport.current?.setPhysicsPenetrations(msg.initialPenetrations);
          viewport.current?.applyPhysics(msg.snapshot);
          // Pause automatically if severe initial overlaps exist in the starting pose so parts don't explode silently!
          if (msg.initialPenetrations.length > 0) {
            setPlaying(false);
            setShowCollisions(true);
            viewport.current?.setPhysicsCollisions(true);
          } else if (opts?.preservePlaying !== undefined) {
            setPlaying(opts.preservePlaying);
          } else {
            setPlaying(true);
          }
          setLoading(false);
          return;
        }
        if (msg.type === "frame") {
          steppingRef.current = false;
          setActivePoseId(msg.snapshot.activePoseId);
          setGrabMode(msg.snapshot.grabLine?.mode ?? null);
          setSnapshot(msg.snapshot);
          viewport.current?.applyPhysics(msg.snapshot);
          return;
        }
        if (msg.type === "trialReport") {
          setTrialReports((prev) => ({ ...prev, [msg.report.id]: msg.report }));
          const next = pendingVerifyQueue.current.shift();
          if (next) {
            setVerifyingTrialId(next.id);
            w.postMessage({ type: "runTrial", buildId: buildIdRef.current, trial: next } satisfies PhysicsWorkerIn);
          } else {
            setVerifyingTrialId(null);
          }
        }
      };
      w.onerror = (ev) => {
        setError(ev.message || "MuJoCo worker crashed");
        setLoading(false);
      };
      w.postMessage({ type: "init", buildId: bId, scene: sc, poseId: opts?.poseId ?? null } satisfies PhysicsWorkerIn);
    },
    [stopWorker, viewport],
  );

  // Fetch compiled physics scene whenever `active`, `sessionId`, or `build` changes.
  useEffect(() => {
    if (!active || !sessionId || !build) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setHeldBody(null);
    setGrabbingLabel(null);
    setGrabMode(null);
    setTrialReports({});
    setMassOverrides({});

    fetch(`/api/session/${encodeURIComponent(sessionId)}/physics`)
      .then(
        (r) =>
          r.json() as Promise<{
            ok: boolean;
            scene?: CompiledPhysicsScene;
            initialPenetrations?: InitialPenetration[];
            posePenetrations?: Record<string, InitialPenetration[]>;
            error?: string;
          }>,
      )
      .then((data) => {
        if (cancelled) return;
        if (!data.ok || !data.scene) {
          setError(data.error ?? "Could not prepare physics scene");
          setLoading(false);
          return;
        }
        setBaseScene(data.scene);
        setScene(data.scene);
        const pens = data.initialPenetrations ?? [];
        setPenetrations(pens);
        if (data.posePenetrations) setPosePenetrations(data.posePenetrations);
        startWorkerWithScene(data.scene, pens, showCollisions || pens.length > 0);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      stopWorker();
      viewport.current?.disposePhysics();
    };
  }, [active, sessionId, build]);

  // Fixed-timestep rAF loop pumping the MuJoCo Web Worker cleanly at 60 fps.
  useEffect(() => {
    if (!active) return;
    let raf = 0;
    let last = performance.now();
    let accMs = 0;

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(50, Math.max(0, now - last));
      last = now;
      if (!readyRef.current || !playingRef.current || steppingRef.current) return;
      const scale = slowMoRef.current ? 0.25 : 1.0;
      accMs = Math.min(40, accMs + dt * scale);
      const ticks = Math.floor(accMs);
      if (ticks <= 0) return;
      accMs -= ticks;
      steppingRef.current = true;
      post({ type: "step", buildId: buildIdRef.current, ticks });
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [active, post]);

  const toggle = useCallback(() => {
    if (active) close();
    else setActive(true);
  }, [active, close]);

  const onReset = useCallback(() => {
    if (!readyRef.current) return;
    setHeldBody(null);
    setGrabbingLabel(null);
    setGrabMode(null);
    post({ type: "reset", buildId: buildIdRef.current });
  }, [post]);

  const onSelectPose = useCallback(
    (poseId: string) => {
      if (!readyRef.current) return;
      setHeldBody(null);
      setGrabbingLabel(null);
      setGrabMode(null);
      const pens = posePensRef.current[poseId] ?? [];
      setPenetrations(pens);
      setActivePoseId(poseId);
      viewport.current?.setPhysicsPenetrations(pens);
      if (pens.length > 0) {
        setPlaying(false);
        setShowCollisions(true);
        viewport.current?.setPhysicsCollisions(true);
      } else {
        setPlaying(true);
      }
      post({ type: "reset", buildId: buildIdRef.current, settleMs: 0, poseId });
    },
    [post, viewport],
  );

  const onToggleCollisions = useCallback(() => {
    setShowCollisions((prev) => {
      const next = !prev;
      viewport.current?.setPhysicsCollisions(next);
      return next;
    });
  }, [viewport]);

  const onGrabStart = useCallback(
    (bodyId: string, label: string, pointMm: Vec3) => {
      if (!readyRef.current) return;
      setHeldBody(null);
      setGrabbingLabel(label);
      if (!playingRef.current) setPlaying(true);
      post({ type: "grab", buildId: buildIdRef.current, bodyId, pointMm });
    },
    [post],
  );

  const onHoldBody = useCallback(
    (bodyId: string, label: string) => {
      if (!readyRef.current) return;
      setHeldBody({ bodyId, label });
      setGrabbingLabel(label);
      setGrabMode("free6dof");
      if (!playingRef.current) setPlaying(true);
      post({ type: "hold", buildId: buildIdRef.current, bodyId, liftMm: 3 });
    },
    [post],
  );

  const onGrabMove = useCallback(
    (targetMm: Vec3) => {
      if (!readyRef.current) return;
      post({ type: "moveGrab", buildId: buildIdRef.current, targetMm });
    },
    [post],
  );

  const onGrabRotate = useCallback(
    (axisWorld: Vec3, angleRad: number) => {
      if (!readyRef.current) return;
      post({ type: "rotateGrab", buildId: buildIdRef.current, axisWorld, angleRad });
    },
    [post],
  );

  const onGrabLevel = useCallback(() => {
    if (!readyRef.current) return;
    post({ type: "levelGrab", buildId: buildIdRef.current });
  }, [post]);

  const onSyncGrabTarget = useCallback(() => {
    if (!readyRef.current) return;
    post({ type: "syncGrabTarget", buildId: buildIdRef.current });
  }, [post]);

  const onGrabEnd = useCallback(() => {
    setHeldBody(null);
    setGrabbingLabel(null);
    setGrabMode(null);
    if (!readyRef.current) return;
    post({ type: "releaseGrab", buildId: buildIdRef.current });
  }, [post]);

  const onMassOverride = useCallback(
    (bodyId: string, massG: number) => {
      if (!baseScene) return;
      const next = { ...massOverrides, [bodyId]: massG };
      setMassOverrides(next);
      // Mass changes restart the worker and invalidate prior trial verdicts; clear any held-body handle
      // while preserving the selected start pose and play/pause state.
      setHeldBody(null);
      setGrabbingLabel(null);
      setGrabMode(null);
      setTrialReports({});
      setVerifyingTrialId(null);
      pendingVerifyQueue.current = [];
      const updated = applyMassOverrides(baseScene, next);
      setScene(updated);
      const keepPose = activePoseRef.current;
      const keepPens = posePensRef.current[keepPose] ?? penetrations;
      startWorkerWithScene(updated, keepPens, showCollisions, {
        poseId: keepPose,
        preservePlaying: playingRef.current,
        preserveCamera: true,
      });
    },
    [baseScene, massOverrides, penetrations, showCollisions, startWorkerWithScene],
  );

  const onTriggerLiveTrial = useCallback(
    (tr: DeclaredTrial) => {
      const sc = sceneRef.current;
      if (!sc || !readyRef.current) return;
      const rawPose = tr.spawnPose ?? "cad";
      let poseId = "cad";
      if (rawPose !== "cad") {
        const matchedPose =
          sc.spawnPoses.find((p) => p.id === rawPose) ??
          sc.spawnPoses.find((p) => p.name.toLowerCase() === rawPose.toLowerCase()) ??
          null;
        if (!matchedPose) {
          setError(`Trial "${tr.name}" references unknown spawn pose "${rawPose}".`);
          return;
        }
        poseId = matchedPose.id;
      }
      setError(null);
      setHeldBody(null);
      setGrabbingLabel(null);
      setGrabMode(null);
      const pens = posePensRef.current[poseId] ?? [];
      setActivePoseId(poseId);
      setPenetrations(pens);
      viewport.current?.setPhysicsPenetrations(pens);
      // Do not blast an overlapping start pose with live impulses: show red collision overlay and pause at t = 0.
      if (pens.length > 0) {
        setPlaying(false);
        setShowCollisions(true);
        viewport.current?.setPhysicsCollisions(true);
        post({ type: "reset", buildId: buildIdRef.current, settleMs: 0, poseId });
        return;
      }
      if (tr.targetError) {
        setError(`Trial "${tr.name}": ${tr.targetError}`);
        return;
      }
      let targetBody = null;
      let targetProp = null;
      let targetJoint = null;
      if (tr.target !== null && tr.target !== undefined) {
        if (tr.target.trim().length === 0) {
          setError(`Trial "${tr.name}" has an empty target.`);
          return;
        }
        const low = tr.target.toLowerCase();
        targetJoint =
          sc.joints.find((j) => j.id === tr.target || j.child === tr.target || j.label.toLowerCase() === low) ?? null;
        targetBody =
          sc.bodies.find((b) => b.id === tr.target || b.label.toLowerCase() === low) ??
          (targetJoint ? (sc.bodies.find((b) => b.id === targetJoint!.child) ?? null) : null);
        if (!targetBody && !targetJoint) {
          targetProp = sc.props.find((p) => p.id === tr.target || p.label.toLowerCase() === low) ?? null;
        }
        if (!targetBody && !targetProp && !targetJoint) {
          setError(`Trial "${tr.name}" target "${tr.target}" was not found in the scene.`);
          return;
        }
      } else {
        targetBody = sc.bodies.find((b) => !b.fixed) ?? sc.bodies[0] ?? null;
        targetJoint = targetBody ? (sc.joints.find((j) => j.child === targetBody!.id) ?? null) : null;
      }

      const targetEntity = targetBody ?? targetProp;
      setPlaying(true);
      if (tr.action === "drop") {
        if (targetEntity && targetEntity.fixed) {
          setError(`Trial "${tr.name}" action "drop" cannot drive fixed body "${targetEntity.label}".`);
          return;
        }
        post({ type: "reset", buildId: buildIdRef.current, settleMs: 0, poseId });
        return;
      }
      if ((tr.action === "push" || tr.action === "pull") && targetEntity && !targetEntity.fixed) {
        const dir: Vec3 = tr.dir ?? (tr.action === "pull" ? [0, 0, 1] : [1, 0, 0]);
        post({
          type: "pulse",
          buildId: buildIdRef.current,
          bodyId: targetEntity.id,
          forceN: tr.forceN ?? 1.0,
          dir,
          durationMs: tr.durationMs,
          pointMm: tr.point ?? null,
          resetSettleMs: tr.settleMs,
          poseId,
        });
      } else if ((tr.action === "turn" || tr.action === "press") && targetJoint) {
        post({
          type: "jointDrive",
          buildId: buildIdRef.current,
          jointId: targetJoint.id,
          force: tr.torqueNm ?? tr.forceN ?? (tr.action === "turn" ? 0.08 : 5.0),
          durationMs: tr.durationMs,
          resetSettleMs: tr.settleMs,
          poseId,
        });
      } else if (tr.action === "drive" && targetJoint && targetJoint.kind !== "ball") {
        const isHinge = targetJoint.kind === "hinge";
        const targetUser = isHinge ? tr.targetDeg : tr.targetMm;
        if (targetUser === null || targetUser === undefined || !Number.isFinite(targetUser)) {
          setError(`Trial "${tr.name}" action "drive" requires ${isHinge ? "target_deg" : "target_mm"}.`);
          return;
        }
        post({
          type: "jointMotorDrive",
          buildId: buildIdRef.current,
          jointId: targetJoint.id,
          targetUser,
          maxEffort: isHinge
            ? (tr.maxTorqueNm ?? tr.torqueNm ?? 0.06)
            : (tr.maxForceN ?? tr.forceN ?? 6.0),
          speedUser: tr.speed ?? (isHinge ? 180 : 60),
          durationMs: tr.durationMs > 70 ? tr.durationMs : tr.runMs,
          resetSettleMs: tr.settleMs,
          poseId,
        });
      } else {
        setError(`Trial "${tr.name}" action "${tr.action}" is incompatible with its target.`);
      }
    },
    [post, viewport],
  );

  const onVerifyTrial = useCallback(
    (tr: DeclaredTrial) => {
      if (!readyRef.current) return;
      pendingVerifyQueue.current = [];
      setVerifyingTrialId(tr.id);
      post({ type: "runTrial", buildId: buildIdRef.current, trial: tr });
    },
    [post],
  );

  const onVerifyAll = useCallback(() => {
    const sc = sceneRef.current;
    if (!sc || !readyRef.current || sc.trials.length === 0) return;
    const [first, ...rest] = sc.trials;
    if (!first) return;
    pendingVerifyQueue.current = rest;
    setVerifyingTrialId(first.id);
    post({ type: "runTrial", buildId: buildIdRef.current, trial: first });
  }, [post]);

  const onFixOverlap = useCallback(() => {
    if (penetrations.length === 0) return;
    const summary = penetrations.map((p) => `${p.bodyA} overlaps ${p.bodyB} by ${p.penetrationMm} mm`).join("; ");
    ask({
      words: `MuJoCo detected an initial collision overlap at t=0 (${summary}). Please inspect the clearance in main.py, fix the geometry or joint placement so parts don't intersect at rest, rebuild, and verify with check_physics.`,
      add: false,
    });
  }, [ask, penetrations]);

  const onAskChange = useCallback(() => {
    const sc = sceneRef.current;
    const snap = snapshot;
    const failed = Object.values(trialReports).filter((r) => r.passed === false);
    const detail = failed.length
      ? `Failed physics trials: ${failed.map((r) => `${r.name} (${r.notes.join("; ")})`).join(" · ")}.`
      : snap
        ? `In MuJoCo Try it (t=${snap.simTimeS.toFixed(1)} s, peak contact ${snap.peakContactForceN.toFixed(1)} N), adjust the design to improve stability / mechanism travel.`
        : "Adjust the design based on the MuJoCo physics test.";
    ask({
      words: `${detail}${sc ? ` Current scene has ${sc.bodies.length} bodies.` : ""} Please update main.py and re-verify with check_physics.`,
      add: true,
    });
  }, [ask, snapshot, trialReports]);

  return {
    active,
    loading,
    error,
    scene,
    snapshot,
    penetrations,
    posePenetrations,
    activePoseId,
    playing,
    setPlaying,
    slowMo,
    setSlowMo,
    showCollisions,
    panelOpen,
    setPanelOpen,
    grabbingLabel,
    grabMode,
    heldBody,
    massOverrides,
    trialReports,
    verifyingTrialId,
    toggle,
    close,
    onReset,
    onSelectPose,
    onToggleCollisions,
    onGrabStart,
    onHoldBody,
    onGrabMove,
    onGrabRotate,
    onGrabLevel,
    onSyncGrabTarget,
    onGrabEnd,
    onMassOverride,
    onTriggerLiveTrial,
    onVerifyTrial,
    onVerifyAll,
    onFixOverlap,
    onAskChange,
  };
}

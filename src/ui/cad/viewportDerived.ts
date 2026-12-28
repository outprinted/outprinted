import type { MountedHost } from "../../cad/host";
import type { ExplodeMap } from "../../cad/pieces";
import type { FitMapStats, MotionRange } from "../../cad/shared";
import { buildHostVisual } from "./hostMesh";
import { fetchDerived, fetchExplode, fetchPoses, paintSelection, type DerivedExplode, type DerivedMesh, type MeshSource, type ShownMesh } from "./mesh";
import { framePhysicsScene, syncPhysicsFlexMeshes } from "./physics/physicsView";
import { placeInk, showCurrent } from "./viewportPose";
import { adopt, buildView, cutOff, derivedViews, disposeEditorHost, dress, dropView, dropViews, dwarfed, editorHostReplaces, frame, placeGrid, recoloring, repaint, untouched } from "./viewportScene";
import { epochOf, STANDARD, type HardwareState, type LeftPose, type State, type View } from "./viewportState";

export interface DerivedDeps {
  getState: () => State | null;
  getSessionId: () => string;
  getSource?: () => MeshSource | null | undefined;
  onEpoch: (build: string | null) => void;
  onPosed: (posed: boolean, left?: LeftPose) => void;
  onHardware: (state: HardwareState) => void;
  /** Whether hardware toggles may auto-frame the Editor camera (false when Try it enables hardware for physics). */
  shouldFrameHardware?: () => boolean;
}

/**
 * Coordinates mesh updates, hardware/explode/motion/print-bed/fit-map derived
 * views, and pose state so async fetches discard stale responses whenever the
 * build or hardware epoch advances.
 */
export function createDerivedController(deps: DerivedDeps) {
  let hardwareLoads = 0;
  let hardwareLoad: Promise<void> | null = null;
  let printBedSeq = 0;
  let fitMapLoad: { of: string | null; load: Promise<FitMapStats | null> } | null = null;
  let motionsLoad: { of: number | undefined; load: Promise<MotionRange[] | null> } | null = null;

  const ensureEditorHost = (cur: State, host: MountedHost | undefined, refView: View, replaceExisting: boolean) => {
    if (!host || (!replaceExisting && cur.editorHost)) return;
    disposeEditorHost(cur);
    refView.mesh.geometry.computeBoundingSphere();
    const viewR = Math.max(40, refView.mesh.geometry.boundingSphere?.radius ?? 80);
    const cutSpan = Math.max(10, host.sMax - host.sMin);
    const cutDepth = Math.max(10, Math.abs(host.dFront - host.dBack));
    // Keep Editor's solid tabletop strictly inside the cardinal-view camera distance (~4.5 * viewR) so Front/Back/Left views never sit inside the desk.
    const widthMm = Math.min(Math.max(260, cutSpan * 4.5), Math.max(240, viewR * 4.2));
    const depthMm = Math.min(Math.max(150, cutDepth * 3.2), Math.max(140, viewR * 2.1));
    const visual = buildHostVisual(host, {
      includeLegs: false,
      widthMm,
      depthMm,
      clippingPlanes: cur.section.on ? [cur.section.clip] : [],
    });
    cur.scene.add(visual.group);
    cur.editorHost = { host, solids: new Set(host.solids), visual, replaces: false, replacesFit: false };
    if (cur.withHardware) {
      dress(cur, cur.withHardware);
      cur.editorHost.replaces = editorHostReplaces(cur, cur.withHardware);
    }
    if (cur.fitMap) {
      dress(cur, cur.fitMap.view);
      cur.editorHost.replacesFit = editorHostReplaces(cur, cur.fitMap.view);
    }
  };

  const shouldFrameHardware = () => deps.shouldFrameHardware?.() ?? true;

  const switched = (s: State, query: string) => (s.hardware ? `${query}&hardware=1` : query);

  const askDerived = (id: string, query: string) => deps.getSource?.()?.fetchDerived?.(id, query) ?? fetchDerived(id, query);
  const askExplode = (id: string, query: string) => deps.getSource?.()?.fetchExplode?.(id, query) ?? fetchExplode(id, query);
  const askPoses = (id: string, query: string) => deps.getSource?.()?.fetchPoses?.(id, query) ?? fetchPoses(id, query);

  const fetchFitting = async (query: string): Promise<DerivedMesh | null> => {
    for (let again = false; ; again = true) {
      const loaded = await askDerived(deps.getSessionId(), query);
      if (!loaded) return null;
      const cur = deps.getState();
      if (!cur?.main || loaded.motion !== cur.motion || loaded.hardware !== cur.hardware) throw new Error("the view is not of the part on screen");
      if (again || loaded.build === cur.build || loaded.build === cur.recolor?.from) return loaded;
    }
  };

  const fetchFittingExplode = async (query: string): Promise<DerivedExplode | null> => {
    for (let again = false; ; again = true) {
      const loaded = await askExplode(deps.getSessionId(), query);
      if (!loaded) return null;
      const cur = deps.getState();
      if (!cur?.main || loaded.motion !== cur.motion || loaded.hardware !== cur.hardware) throw new Error("the view is not of the part on screen");
      if (again || loaded.build === cur.build || loaded.build === cur.recolor?.from) return loaded;
    }
  };

  const setPose = (s: State, values: Record<string, number> | null, cleared = false) => {
    const was = s.values ? { ...s.values } : null;
    s.values = values;
    const now = s.values !== null;
    if (!!was === now) return;
    deps.onPosed(now, was && !cleared ? { values: was, motion: s.motion } : undefined);
    namesForInk();
  };

  const loadHardware = (): Promise<void> => {
    const s = deps.getState();
    if (!s?.main || !s.hardware) return Promise.resolve();
    if (s.withHardware) return Promise.resolve(showCurrent(s));
    const my = ++hardwareLoads;
    deps.onHardware("loading");
    const load = (async () => {
      try {
        const loaded = await fetchFitting("?hardware=1").catch(() => null);
        const cur = deps.getState();
        if (!loaded || !cur || cur.withHardware) return;
        cur.withHardware = adopt(cur, loaded);
        if (cur.physics?.active && syncPhysicsFlexMeshes(cur)) {
          dress(cur, cur.withHardware);
        }
        ensureEditorHost(cur, loaded.host, cur.withHardware, true);
        showCurrent(cur);
        if (cur.physics?.active) framePhysicsScene(cur);
        else if (shouldFrameHardware() && !cur.onStage && cur.fitted && untouched(cur) && cutOff(cur, cur.withHardware.mesh)) {
          frame(cur, cur.withHardware.mesh, cur.fitted.dir);
        }
      } finally {
        if (my === hardwareLoads) {
          const cur = deps.getState();
          deps.onHardware(cur?.hardware && !cur.withHardware ? "not drawn" : null);
          hardwareLoad = null;
        }
      }
    })();
    hardwareLoad = load;
    return load;
  };

  const loadExplode = async (): Promise<ExplodeMap | null> => {
    const s = deps.getState();
    if (!s?.main) return null;
    if (s.explode && s.explode.of === s.derived) return s.explode.map;
    if (s.hardware && !s.withHardware) await (hardwareLoad ?? loadHardware());
    const cur0 = deps.getState();
    if (!cur0?.main) return null;
    const loaded = await fetchFittingExplode(switched(cur0, "?explode=1")).catch(() => null);
    const cur = deps.getState();
    if (!loaded?.explode || !cur) return null;
    if (cur.explode && cur.explode.of === cur.derived) return cur.explode.map;
    cur.explode = { map: loaded.explode, value: loaded.explode.rest, of: cur.derived };
    return loaded.explode;
  };

  const setExplode = (value: number) => {
    const s = deps.getState();
    if (!s?.main || !s.explode) return;
    const keep = !s.onStage && !s.clip && untouched(s) ? s.fitted!.dir : null;
    s.explode.value = value;
    showCurrent(s);
    if (keep && s.shown) frame(s, s.shown.mesh, keep);
  };

  const namesForInk = () => {
    const s = deps.getState();
    if (!s?.values || s.explode || !s.ink.onPieces) return;
    void loadExplode().then((map) => {
      const cur = deps.getState();
      if (!map || !cur) return;
      placeInk(cur);
      cur.redraw();
    });
  };

  const motionsOnce = async (): Promise<MotionRange[] | null> => {
    const s = deps.getState();
    if (!s?.main) return null;
    if (s.poses?.of === s.derived) return s.poses.motions;
    if (s.hardware && !s.withHardware) await (hardwareLoad ?? loadHardware());
    const cur0 = deps.getState();
    if (!cur0?.main) return null;
    const loaded = await askPoses(deps.getSessionId(), switched(cur0, "?poses=1"));
    const cur = deps.getState();
    if (cur?.hardware && !cur.withHardware) throw new Error("the part with its hardware drawn did not come");
    if (!loaded || !cur?.main || loaded.motion !== cur.motion || loaded.hardware !== cur.hardware) return null;
    if (loaded.printed) cur.printedPose = loaded.printed;
    if (cur.poses?.of === cur.derived) return cur.poses.motions;
    cur.poses = { motions: loaded.motions, of: cur.derived };
    if (cur.values) {
      const kept = Object.entries(cur.values).flatMap(([name, v]): Array<[string, number]> => {
        const m = loaded.motions.find((x) => x.name === name);
        return m ? [[name, Math.min(Math.max(m.from, m.to), Math.max(Math.min(m.from, m.to), v))]] : [];
      });
      setPose(cur, kept.some(([, v]) => v !== 0) ? Object.fromEntries(kept) : null);
      showCurrent(cur);
    }
    return loaded.motions;
  };

  const loadMotions = (): Promise<MotionRange[] | null> => {
    const of = deps.getState()?.derived;
    const going = motionsLoad;
    if (going && going.of === of) return going.load;
    const load: Promise<MotionRange[] | null> = motionsOnce()
      .catch(() => motionsOnce())
      .finally(() => {
        if (motionsLoad?.load === load) motionsLoad = null;
      });
    motionsLoad = { of, load };
    return load;
  };

  const setPrintBed = async (on: boolean): Promise<boolean> => {
    const my = ++printBedSeq;
    const s = deps.getState();
    if (!s?.main) return false;
    if (!on) {
      if (!s.bedPose) return false;
      const keep = !s.onStage && !s.clip && untouched(s) ? s.fitted!.dir : null;
      s.bedPose = false;
      showCurrent(s);
      if (keep && s.shown) frame(s, s.shown.mesh, keep);
      return false;
    }
    // Load printed() transforms from /mesh?poses=1 (without hardware=1 since printed() transforms printed solids).
    if (!s.printedPose) {
      const loaded = await askPoses(deps.getSessionId(), "?poses=1").catch(() => null);
      const cur = deps.getState();
      if (!loaded?.printed || !cur?.main || loaded.motion !== cur.motion) return false;
      cur.printedPose = loaded.printed;
    }
    const cur = deps.getState();
    if (my !== printBedSeq || !cur?.main || !cur.printedPose || cur.physics?.active) return false;
    const keep = !cur.onStage && !cur.clip && untouched(cur) ? cur.fitted!.dir : null;
    cur.bedPose = true;
    showCurrent(cur);
    if (keep && cur.shown) frame(cur, cur.shown.mesh, keep);
    return true;
  };

  const setFitMap = async (on: boolean): Promise<FitMapStats | null> => {
    const s = deps.getState();
    if (!s?.main) return null;
    s.fitMapOn = on;
    if (!on) {
      showCurrent(s);
      if (!s.hardware && s.fitted?.hardware && shouldFrameHardware() && !s.onStage && !s.physics?.active && !s.clip && untouched(s)) {
        frame(s, s.main.mesh, s.fitted.dir);
      }
      return null;
    }
    if (s.fitMap) {
      if (!s.physics?.active) showCurrent(s);
      return s.fitMap.stats;
    }
    const build = s.build;
    if (fitMapLoad && fitMapLoad.of === build) return fitMapLoad.load;
    const run = async (): Promise<FitMapStats | null> => {
      const loaded = await askDerived(deps.getSessionId(), "?fit_map=1").catch(() => null);
      const cur = deps.getState();
      if (!loaded?.fitMap || !cur?.main || loaded.motion !== cur.motion) {
        if (cur) {
          cur.fitMapOn = false;
          showCurrent(cur);
        }
        return null;
      }
      if (cur.fitMap) dropView(cur, cur.fitMap.view);
      const view = buildView(cur, loaded.geometry, loaded.groups, loaded.edges, loaded.build, loaded.looks);
      cur.fitMap = { view, stats: loaded.fitMap };
      ensureEditorHost(cur, loaded.host, view, false);
      if (cur.fitMapOn && !cur.physics?.active) showCurrent(cur);
      return loaded.fitMap;
    };
    const load: Promise<FitMapStats | null> = run().finally(() => {
      if (fitMapLoad?.load === load) fitMapLoad = null;
    });
    fitMapLoad = { of: build, load };
    return load;
  };

  const repose = () => {
    const at = deps.getState()?.derived;
    void loadMotions()
      .catch(() => null)
      .then((m) => {
        const s = deps.getState();
        if (m || !s || s.derived !== at || !s.values) return;
        if (s.poses && s.poses.of !== s.derived) s.poses = null;
        setPose(s, null);
        showCurrent(s);
      });
  };

  const putBack = async (left: LeftPose): Promise<boolean> => {
    const s = deps.getState();
    if (!s?.main || s.motion !== left.motion) return false;
    const came = !!(await loadMotions().catch(() => null));
    if (!came || deps.getState() !== s || s.motion !== left.motion) return false;
    setPose(s, left.values);
    showCurrent(s);
    return true;
  };

  const showMotions = (values: Record<string, number>) => {
    const s = deps.getState();
    if (!s?.main || !s.poses) return;
    if (s.bedPose) {
      ++printBedSeq;
      s.bedPose = false;
    }
    const at = { ...(s.values ?? {}), ...values };
    setPose(s, Object.values(at).some((v) => v !== 0) ? at : null);
    showCurrent(s);
  };

  const motionValues = () => {
    const values = deps.getState()?.values;
    return values ? { ...values } : null;
  };

  const showRest = () => {
    const s = deps.getState();
    if (!s) return;
    setPose(s, null);
    showCurrent(s);
  };

  const applyMesh = (mesh: ShownMesh | null, sessionId: string, selectedFaceIds: string[], clearMeasure: () => void) => {
    const s = deps.getState();
    if (!s) return;
    const old = s.main;
    const colors = old && mesh && s.framed === sessionId && mesh.motion === s.motion ? recoloring(old.groups, mesh.groups) : null;
    const unexploded = !colors && !!s.explode && s.explode.value !== s.explode.map.rest;
    const heldValues = !colors && mesh && s.framed === sessionId && s.values ? s.values : null;
    const wasFitMap = s.fitMapOn;
    const wasBed = s.bedPose;
    if (old && mesh && colors) {
      dropView(s, old);
      s.recolor = { from: old.build, colors };
      for (const v of derivedViews(s)) {
        if (v.build !== old.build) continue;
        repaint(s, v, colors);
        v.build = mesh.build;
      }
    } else {
      if (!heldValues) setPose(s, null, true);
      dropViews(s);
      if (heldValues) s.values = heldValues;
      ++printBedSeq;
      s.bedPose = false;
      s.derived++;
      s.recolor = null;
      deps.onEpoch(epochOf(mesh?.build ?? null, s.hardware));
    }
    clearMeasure();
    s.motion = mesh?.motion ?? null;
    s.build = mesh?.build ?? null;
    if (!mesh) {
      // Return the floor grid to z = 0 when a document clears back to unbuilt so Grid sketching matches the visible grid.
      s.grid.position.set(0, 0, 0);
      s.redraw();
      return;
    }
    s.main = buildView(s, mesh.geometry, mesh.groups, mesh.edges, mesh.build, mesh.looks);
    showCurrent(s);
    placeGrid(s, mesh.geometry);
    paintSelection(mesh.geometry, mesh.groups, selectedFaceIds);
    mesh.geometry.computeBoundingSphere();
    if (s.framed !== sessionId) {
      s.framed = sessionId;
      frame(s, s.main.mesh, STANDARD.iso);
    } else if (s.fitted && untouched(s) && (unexploded || cutOff(s, s.main.mesh) || dwarfed(s, s.main.mesh.geometry.boundingSphere!))) {
      frame(s, s.main.mesh, s.fitted.dir);
    }
    s.controls.update();
    if (s.hardware) void loadHardware();
    if (wasFitMap && !colors) void setFitMap(true);
    if (wasBed && !colors) void setPrintBed(true);
    if (heldValues) repose();
    namesForInk();
  };

  const applyHardware = (hardware: boolean) => {
    const s = deps.getState();
    if (!s || s.hardware === hardware) return;
    s.hardware = hardware;
    const unexploded = !!s.explode && s.explode.value !== s.explode.map.rest;
    const heldValues = s.values;
    if (!heldValues) setPose(s, null);
    const keepDir = shouldFrameHardware() && !s.onStage && !s.physics?.active && !s.clip && s.fitted && untouched(s) ? s.fitted.dir : null;
    s.explode = null;
    s.poses = null;
    s.derived++;
    showCurrent(s);
    if (keepDir && s.shown && ((!hardware && s.fitted?.hardware) || unexploded || cutOff(s, s.shown.mesh) || dwarfed(s, s.shown.mesh.geometry.boundingSphere!))) {
      frame(s, s.shown.mesh, keepDir);
    }
    if (s.main) deps.onEpoch(epochOf(s.build, hardware));
    if (hardware) void loadHardware();
    else deps.onHardware(null);
    if (heldValues) repose();
    namesForInk();
  };

  return { applyMesh, applyHardware, loadExplode, setExplode, loadMotions, showMotions, motionValues, showRest, putBack, setPrintBed, setFitMap, namesForInk };
}

export type DerivedController = ReturnType<typeof createDerivedController>;

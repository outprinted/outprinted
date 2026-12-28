import type { RefObject } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { moved } from "../../cad/moves";
import type { Drawing, Eye } from "../../cad/drawings";
import { DEFAULT_SECTION } from "../../cad/section";
import type { Spot } from "../../shared/types";
import type { Place } from "./Handles";
import { InkLayer, onInk } from "./ink";
import { outside } from "./inside";
import type { V3 } from "./measure";
import type { StageScene } from "./onStage";
import { bodyIndicesFor, matchesPart, type PartRef } from "./partFocus";
import { disposePhysicsScene, tickPhysics } from "./physics/physicsView";
import { disposeSimRender } from "./sim/simView";
import { dropHover } from "./viewportDraw";
import { placeInk } from "./viewportPose";
import { cutOff, disposeMaterial, disposeObject, dress, floorGrid, frame, frameBox, land, lookedFrom, refit, studioBackdrop, syncEditorHost, syncOrthoCamera, tickInside, untouched } from "./viewportScene";
import { activeCamera, aimSectionPlane, CAMERA_FOV, drawn, FLIGHT_MS, GLIDE_REST, GRID_MIN, labelPill, LAMPS_UNDER_FINISHES, RING_PX, ringObject, SPOT_PX, STANDARD, token, worldPerPixel, type PartDisplay, type State } from "./viewportState";
import { warm } from "./warm";

export interface ViewportDom {
  host: HTMLDivElement;
  label: RefObject<HTMLDivElement | null>;
  spotLabel: RefObject<HTMLDivElement | null>;
  inkLabels: RefObject<HTMLDivElement | null>;
  inkNumbers: RefObject<HTMLDivElement | null>;
  pillsById: RefObject<Map<string, HTMLElement>>;
  erasing: RefObject<Set<string>>;
  numberedRef: RefObject<boolean | undefined>;
}

/**
 * Mount the Three.js WebGLRenderer, scene, lighting, OrbitControls, ResizeObserver,
 * and demand-driven render loop into `dom.host`. Returns the mutable `State` and a
 * teardown callback that disposes all GPU resources and forces WebGL context loss.
 */
export function mountViewport(dom: ViewportDom, initialHardware: boolean, allowZoom = true): { state: State; dispose: () => void } {
  const el = dom.host;
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.localClippingEnabled = true;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(el.clientWidth, el.clientHeight);
  el.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = studioBackdrop();

  const camera = new THREE.PerspectiveCamera(CAMERA_FOV, el.clientWidth / el.clientHeight, 0.1, 10000);
  camera.up.set(0, 0, 1); // CAD convention: Z up.
  camera.position.set(120, -140, 100);
  const orthoCamera = new THREE.OrthographicCamera(-100, 100, 100, -100, -2000, 10000);
  orthoCamera.up.set(0, 0, 1);
  orthoCamera.position.copy(camera.position);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  if (!allowZoom) {
    // Embedded showcase mode: keep wheel scrolling and mobile vertical swipes free for the page.
    controls.enableZoom = false;
    controls.enablePan = false;
    renderer.domElement.style.touchAction = "pan-y";
  }

  const hemi = new THREE.HemisphereLight(0xf4f6fa, 0x32363e, 1.25);
  hemi.position.set(0, 0, 1); // CAD is Z-up, so the studio ceiling sits overhead on +Z.
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xfff9f2, 2.15);
  key.position.set(1.1, -1.3, 2.0);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xdbe8ff, 1.0);
  rim.position.set(-1.3, 1.4, 0.9);
  scene.add(rim);
  const under = new THREE.DirectionalLight(0xe8ecf2, 0.42);
  under.position.set(0.3, -0.5, -1.2);
  scene.add(under);

  const grid = floorGrid(GRID_MIN);
  scene.add(grid);

  const marks = new THREE.Group();
  marks.renderOrder = 10;
  scene.add(marks);
  const layer = new InkLayer();
  layer.resize(el.clientWidth, el.clientHeight);
  scene.add(layer.group);
  const depthRing = ringObject();
  scene.add(depthRing);
  const spotRing = ringObject(token("--warning", "#f2c14e").getHex());
  spotRing.userData.facing = true;
  scene.add(spotRing);

  let raf = 0;
  let gone = false;
  const redraw = () => {
    if (!raf && !gone) raf = requestAnimationFrame(renderFrame);
  };

  const st: State = {
    renderer,
    scene,
    camera,
    orthoCamera,
    ortho: false,
    onOrientation: null,
    onFrame: new Set(),
    controls,
    shown: null,
    marks,
    hover: null,
    picks: [],
    span: null,
    labelText: "",
    drag: null,
    inked: 0,
    section: { on: false, plane: { ...DEFAULT_SECTION }, clip: aimSectionPlane(new THREE.Plane(), DEFAULT_SECTION) },
    views: new Set(),
    main: null,
    hardware: initialHardware,
    withHardware: null,
    editorHost: null,
    fitMapOn: false,
    fitMap: null,
    bedPose: false,
    printedPose: null,
    build: null,
    explode: null,
    poses: null,
    derived: 0,
    values: null,
    clip: null,
    motion: null,
    recolor: null,
    framed: null,
    fitted: null,
    covered: [0, 0],
    grid,
    finishes: false,
    room: null,
    lamps: scene.children.flatMap((o) => (o instanceof THREE.Light ? [{ light: o, intensity: o.intensity }] : [])),
    redraw,
    onStage: null,
    ink: layer,
    anchor: null,
    depthRing,
    spotRing,
    flight: null,
    physics: null,
    inside: outside(),
    sim: null,
    simActive: false,
  };
  if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__viewport = st;

  const renderFrame = () => {
    raf = 0;
    if (st.physics?.coming) return;
    if (unsized) return fit();
    const cam = activeCamera(st);
    const from = cam.position.clone();
    const aim = controls.target.clone();
    const now = performance.now();
    if (st.flight) {
      const t = Math.min(1, (now - st.flight.start) / st.flight.ms);
      const k = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
      controls.target.lerpVectors(st.flight.from.target, st.flight.to.target, k);
      // Round what it looks at, not straight across: a chord comes nearer half way, and the part swells and shrinks again.
      const [a, b] = [st.flight.from.at.clone().sub(st.flight.from.target), st.flight.to.at.clone().sub(st.flight.to.target)];
      const off = THREE.MathUtils.lerp(a.length(), b.length(), k);
      cam.position.copy(controls.target).addScaledVector(a.normalize().lerp(b.normalize(), k).normalize(), off);
      if (st.ortho && st.flight.whole) {
        orthoCamera.zoom = st.flight.whole / cam.position.distanceTo(controls.target);
        orthoCamera.updateProjectionMatrix();
      }
      if (t >= 1) st.flight = null;
      else redraw();
    }
    controls.update();
    const step = cam.position.distanceTo(from) + controls.target.distanceTo(aim);
    if (step > GLIDE_REST * Math.max(1, cam.position.distanceTo(controls.target))) redraw();
    else land(controls);
    cam.updateMatrixWorld();
    st.onOrientation?.([cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w]);
    if (st.ink.frame((at) => worldPerPixel(st, at, el.clientHeight), now)) redraw();
    for (const [ring, px] of [[st.depthRing, RING_PX], [st.spotRing, SPOT_PX]] as const) {
      if (!ring.visible) continue;
      ring.scale.setScalar(px * worldPerPixel(st, ring.position, el.clientHeight));
      if (ring.userData.facing) ring.quaternion.copy(cam.quaternion);
    }
    if (tickPhysics(st, el.clientHeight, now)) redraw();
    if (st.onStage?.tick?.(now)) redraw();
    if (tickInside(st, now)) redraw();
    renderer.render(drawn(st), cam);
    projectOverlays(st, el, dom);
    if (st.onFrame.size) {
      const place = placeIn(st, el);
      for (const cb of st.onFrame) cb(place);
    }
  };
  redraw();

  controls.addEventListener("change", redraw);
  controls.addEventListener("start", () => {
    st.flight = null;
    st.onStage?.turned?.();
  });
  renderer.domElement.addEventListener("webglcontextrestored", redraw);
  const onVisible = () => {
    if (!document.hidden) redraw();
  };
  document.addEventListener("visibilitychange", onVisible);

  /** The stage has another size than what is drawn in it. */
  let unsized = false;
  const fit = () => {
    const { clientWidth: w, clientHeight: h } = el;
    if (!w || !h) return;
    // A new size empties the canvas, and nothing can be drawn in it till the scene that is coming is ready.
    unsized = !!st.physics?.coming;
    if (unsized) return;
    const aspect = w / h;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    const halfH = orthoCamera.top;
    orthoCamera.left = -halfH * aspect;
    orthoCamera.right = halfH * aspect;
    orthoCamera.updateProjectionMatrix();
    renderer.setSize(w, h);
    layer.resize(w, h);
    refit(st);
    // Setting the size empties the canvas, after this frame's drawing is done: left to the next one it would blink.
    cancelAnimationFrame(raf);
    renderFrame();
  };
  const ro = new ResizeObserver(fit);
  ro.observe(el);

  const dispose = () => {
    gone = true;
    cancelAnimationFrame(raf);
    controls.removeEventListener("change", redraw);
    // Detach before teardown: Three.js WebGLBackground can keep an old renderer reachable via ShaderMaterial's V8 shape, which would otherwise retain dom.host and the unmounted page.
    renderer.domElement.removeEventListener("webglcontextrestored", redraw);
    document.removeEventListener("visibilitychange", onVisible);
    ro.disconnect();
    disposePhysicsScene(st);
    disposeSimRender(st);
    if (st.editorHost) {
      st.scene.remove(st.editorHost.visual.group);
      st.editorHost.visual.dispose();
      st.editorHost = null;
    }
    for (const v of st.views) {
      if (v !== st.main) v.mesh.geometry.dispose();
      disposeMaterial(v.mesh.material);
      if (v.mesh.customDepthMaterial) v.mesh.customDepthMaterial.dispose();
      disposeObject(v.edges);
      v.xform.texture.dispose();
    }
    st.views.clear();
    for (const o of st.marks.children) disposeObject(o);
    for (const o of [...st.depthRing.children, ...st.spotRing.children]) disposeObject(o);
    disposeObject(st.grid);
    if (st.scene.background instanceof THREE.Texture) {
      st.scene.background.dispose();
      st.scene.background = null;
    }
    st.room?.dispose();
    controls.dispose();
    layer.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    el.removeChild(renderer.domElement);
  };

  return { state: st, dispose };
}

/** Where a point of one of the part's solids is on the canvas, as that solid is posed now; null behind the camera. */
const placeIn = (st: State, el: HTMLDivElement): Place => {
  const cam = activeCamera(st);
  const v = new THREE.Vector3();
  return (at, body) => {
    const m = st.shown?.xform.active ? st.shown.xform.matrices[body] : null;
    v.set(...(m ? moved(m, at) : at)).project(cam);
    return v.z > 1 ? null : { x: ((v.x + 1) / 2) * el.clientWidth, y: ((1 - v.y) / 2) * el.clientHeight };
  };
};

function projectOverlays(st: State, el: HTMLDivElement, dom: ViewportDom) {
  const camera = activeCamera(st);
  const pills = dom.inkLabels.current;
  if (pills) {
    pills.hidden = !!st.onStage;
    const v = new THREE.Vector3();
    for (const l of st.ink.labels) {
      const pill = dom.pillsById.current.get(l.id);
      if (!pill) continue;
      v.set(...l.now).project(camera);
      pill.hidden = v.z > 1 || dom.erasing.current.has(l.id);
      pill.style.transform = `translate(${((v.x + 1) / 2) * el.clientWidth}px, ${((1 - v.y) / 2) * el.clientHeight}px)`;
    }
  }

  const spotEl = dom.spotLabel.current;
  if (spotEl) {
    const at = st.spotRing.position.clone().project(camera);
    spotEl.hidden = !st.spotRing.visible || !!st.onStage || at.z > 1;
    spotEl.textContent = st.spotRing.userData.name ?? "";
    spotEl.style.transform = `translate(${((at.x + 1) / 2) * el.clientWidth}px, ${((1 - at.y) / 2) * el.clientHeight}px) translate(-50%, ${SPOT_PX + 6}px)`;
  }

  const labelEl = dom.label.current;
  if (labelEl) {
    if (st.span && !st.onStage) {
      const mid = new THREE.Vector3(...st.span[0]).add(new THREE.Vector3(...st.span[1])).multiplyScalar(0.5).project(camera);
      labelEl.textContent = st.labelText;
      labelEl.hidden = mid.z > 1;
      const w = el.clientWidth;
      const h = el.clientHeight;
      const lw = labelEl.offsetWidth / 2 + 8;
      const lh = labelEl.offsetHeight + 12;
      const x = Math.min(w - lw, Math.max(lw, ((mid.x + 1) / 2) * w));
      const y = Math.min(h - 8, Math.max(lh, ((1 - mid.y) / 2) * h));
      labelEl.style.transform = `translate(${x}px, ${y}px) translate(-50%, -140%)`;
    } else labelEl.hidden = true;
  }

  const numbers = dom.inkNumbers.current;
  if (numbers) {
    const shown = !st.onStage && !!dom.numberedRef.current;
    numbers.hidden = !shown;
    const at = shown ? st.ink.numberTags(camera) : [];
    while (numbers.children.length > at.length) numbers.lastElementChild!.remove();
    at.forEach((t, i) => {
      let tag = numbers.children[i] as HTMLDivElement | undefined;
      if (!tag) {
        tag = document.createElement("div");
        tag.className = "pointer-events-none absolute left-0 top-0 min-w-5 rounded-full px-1.5 text-center font-mono text-meta font-semibold shadow ring-1 ring-black/50";
        numbers.appendChild(tag);
      }
      Object.assign(tag.style, {
        background: t.color,
        color: onInk(t.color),
        transform: `translate(${((t.at.x + 1) / 2) * el.clientWidth}px, ${((1 - t.at.y) / 2) * el.clientHeight}px) translate(-50%, -160%)`,
      });
      tag.textContent = t.text;
    });
  }
}

export function syncDrawings(
  s: State,
  drawings: readonly Drawing[],
  dom: { inkLabels: HTMLDivElement | null; pillsById: Map<string, HTMLElement>; erasing: Set<string> },
  onNamesNeeded: () => void,
) {
  const size = s.main?.mesh.geometry.boundingSphere?.radius ?? 50;
  const fresh = s.ink.show(drawings, size, performance.now());
  placeInk(s);
  onNamesNeeded();
  if (!s.drag && dom.erasing.size) {
    dom.erasing.clear();
    s.ink.preview(dom.erasing);
  }
  const box = dom.inkLabels;
  if (box) {
    const byId = dom.pillsById;
    const keys = new Map(s.ink.labels.map((l) => [l.id, `${l.by}|${l.color}|${l.text}`]));
    for (const [id, el] of byId) {
      if (keys.get(id) === el.dataset.key) continue;
      el.remove();
      byId.delete(id);
    }
    for (const l of s.ink.labels) {
      if (byId.has(l.id)) continue;
      const el = labelPill(l, keys.get(l.id)!);
      box.appendChild(el);
      byId.set(l.id, el);
      if (fresh.includes(l.id)) el.lastElementChild?.animate([{ boxShadow: `0 0 0 0 ${l.color}` }, { boxShadow: `0 0 0 10px transparent` }], { duration: 800, iterations: 2, easing: "ease-out" });
    }
  }
  s.redraw();
}

/** The room the view's shiny materials reflect, made the first time one asks. */
function roomOf(s: State): THREE.Texture {
  if (!s.room) {
    const pmrem = new THREE.PMREMGenerator(s.renderer);
    const env = new RoomEnvironment();
    s.room = pmrem.fromScene(env, 0.04).texture;
    env.dispose();
    pmrem.dispose();
  }
  return s.room;
}

export function applyFinishes(s: State, finishes: boolean) {
  if (s.finishes === finishes) return;
  s.finishes = finishes;
  const around = finishes ? roomOf(s) : null;
  // A place has its own light round it; this one waits for the way out of it.
  if (s.physics) s.physics.was.environment = around;
  if (!s.physics?.setting) s.scene.environment = around;
  s.lamps.forEach(({ light, intensity }, i) => ((s.physics?.was.lamps[i] ?? light).intensity = finishes ? intensity * LAMPS_UNDER_FINISHES : intensity));
  for (const v of s.views) dress(s, v);
  s.redraw();
}

/** Update per-part visibility, highlight, readiness color tint, ghosting, and X-ray across every loaded view. */
export function applyDisplay(s: State, display: PartDisplay | null) {
  s.display = display;
  s.inside.to = display?.xray ? 1 : 0;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) s.inside.uniform.value = s.inside.to;
  for (const v of s.views) dress(s, v);
  syncEditorHost(s);
  s.redraw();
}

/** Compute the active mesh bounding center for `ref` in O(bodies) and focus/ring it in the viewport. */
export function focusPartInView(s: State, ref: PartRef) {
  const v = s.shown;
  const d = s.display;
  if (!v || !d) return;
  const bodies = bodyIndicesFor(d.parts.filter((p) => matchesPart(p, ref)));
  if (!bodies.size) return;
  let x0 = Infinity;
  let y0 = Infinity;
  let z0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let z1 = -Infinity;
  let found = false;
  for (const b of bodies) {
    const wb = v.xform.worldBoxes[b];
    if (!wb) continue;
    if (wb[0] < x0) x0 = wb[0];
    if (wb[1] < y0) y0 = wb[1];
    if (wb[2] < z0) z0 = wb[2];
    if (wb[3] > x1) x1 = wb[3];
    if (wb[4] > y1) y1 = wb[4];
    if (wb[5] > z1) z1 = wb[5];
    found = true;
  }
  if (!found) return;
  showSpotAt(s, { at: [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], name: ref.name });
}

export function attachOnStage(s: State, onStage: StageScene): () => void {
  const was = { at: activeCamera(s).position.clone(), target: s.controls.target.clone(), near: s.camera.near, far: s.camera.far, fitted: s.fitted, ortho: s.ortho };
  land(s.controls);
  if (onStage.flat) applyOrtho(s, true);
  onStage.scene.background = s.scene.background;
  s.onStage = onStage;
  syncEditorHost(s);
  dropHover(s);
  frameBox(s, onStage.box, onStage.from ? [...onStage.from] : STANDARD.iso);
  onStage.attach({
    redraw: s.redraw,
    frame: (box, from) => frameBox(s, box, from ?? lookedFrom(s)),
    fly: (to, ms, start) => flyToEye(s, { ...to, up: [0, 0, 1] }, ms, start),
    look: (to, fov) => lookAtOnce(s, to, fov),
    eye: () => {
      const { from, to } = eyeOf(s);
      return { from, to };
    },
    before: () => ({ from: was.at.toArray(), to: was.target.toArray() }),
    project: (at) => {
      const v = new THREE.Vector3(...at).project(activeCamera(s));
      const el = s.renderer.domElement;
      return v.z > 1 ? null : { x: ((v.x + 1) / 2) * el.clientWidth, y: ((1 - v.y) / 2) * el.clientHeight };
    },
    size: () => ({ width: s.renderer.domElement.clientWidth, height: s.renderer.domElement.clientHeight }),
    warm: (object, signal) => warm(s.renderer, object, activeCamera(s), onStage.scene, signal),
    room: () => roomOf(s),
  });
  return () => {
    onStage.attach(null);
    s.onStage = null;
    syncEditorHost(s);
    if (!!s.ortho !== !!was.ortho) applyOrtho(s, !!was.ortho);
    s.camera.fov = CAMERA_FOV;
    s.camera.position.copy(was.at);
    s.controls.target.copy(was.target);
    s.camera.near = was.near;
    s.camera.far = was.far;
    s.camera.updateProjectionMatrix();
    syncOrthoCamera(s);
    s.controls.update();
    s.fitted = was.fitted;
    if (s.bedPose && s.shown && s.fitted && untouched(s) && cutOff(s, s.shown.mesh)) {
      frame(s, s.shown.mesh, s.fitted.dir);
    } else {
      refit(s);
    }
    s.redraw();
  };
}

/** Switch between perspective and orthographic projection, keeping the part the same size on screen. */
export function applyOrtho(s: State, ortho: boolean) {
  if (!s.orthoCamera || !!s.ortho === ortho) return;
  land(s.controls);
  if (ortho) {
    syncOrthoCamera(s);
    s.ortho = true;
    s.controls.object = s.orthoCamera;
    s.controls.update();
  } else {
    const halfH = s.orthoCamera.top / Math.max(0.01, s.orthoCamera.zoom);
    const dist = halfH / Math.tan((s.camera.fov * Math.PI) / 360);
    const dir = s.orthoCamera.position.clone().sub(s.controls.target);
    if (dir.lengthSq() < 1e-6) dir.set(...STANDARD.iso);
    dir.normalize();
    s.camera.position.copy(s.controls.target).addScaledVector(dir, dist);
    s.camera.near = Math.max(0.01, dist / 1000);
    s.camera.far = dist * 100;
    s.camera.updateProjectionMatrix();
    s.ortho = false;
    s.controls.object = s.camera;
    s.controls.update();
  }
  s.redraw();
}

export function eyeOf(s: State | null): Eye {
  const v3 = (v: THREE.Vector3): V3 => [v.x, v.y, v.z];
  const cam = s ? activeCamera(s) : null;
  return s && cam ? { from: v3(cam.position), to: v3(s.controls.target), up: v3(cam.up) } : { from: [0, 0, 1], to: [0, 0, 0], up: [0, 0, 1] };
}

/** The camera at `from`, looking at `to`, with no glide: a scene's own, moved frame by frame. */
function lookAtOnce(s: State, { from, to }: Pick<Eye, "from" | "to">, fov: number) {
  s.flight = null;
  if (s.ortho) applyOrtho(s, false);
  const cam = activeCamera(s);
  cam.position.set(...from);
  s.controls.target.set(...to);
  const distance = cam.position.distanceTo(s.controls.target);
  s.camera.fov = fov;
  s.camera.near = Math.max(0.01, distance / 200);
  s.camera.far = distance * 100;
  s.camera.updateProjectionMatrix();
  land(s.controls);
  cam.updateMatrixWorld();
}

export function flyToEye(s: State, to: Eye, ms: number = FLIGHT_MS, start?: { from: V3; to: V3 }) {
  land(s.controls);
  const cam = activeCamera(s);
  s.flight = { from: start ? { at: new THREE.Vector3(...start.from), target: new THREE.Vector3(...start.to) } : { at: cam.position.clone(), target: s.controls.target.clone() }, to: { at: new THREE.Vector3(...to.from), target: new THREE.Vector3(...to.to) }, start: performance.now(), ms };
  const distance = s.flight.to.at.distanceTo(s.flight.to.target);
  if (start) s.flight.whole = distance;
  if (!s.ortho) {
    s.camera.near = Math.max(0.01, Math.min(s.camera.near, distance / 1000));
    s.camera.far = Math.max(s.camera.far, distance * 100);
    s.camera.updateProjectionMatrix();
  }
  s.redraw();
}

/**
 * Ring a spot on the part and glide the camera to it, from the side it is
 * seen from now leaned toward the side the spot faces out of the part's
 * middle, near enough that half the part across fills the view's height;
 * null takes the ring away. The ring is drawn over the part,
 * so a spot on its far side still shows.
 */
export function showSpotAt(s: State, spot: Spot | null) {
  s.spotRing.visible = !!spot && !!s.shown;
  s.redraw();
  if (!spot || !s.shown) return;
  const at = new THREE.Vector3(...spot.at);
  s.spotRing.position.copy(at);
  s.spotRing.userData.name = spot.name;
  const geometry = s.shown.mesh.geometry;
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const sphere = geometry.boundingSphere!;
  const seen = s.camera.position.clone().sub(s.controls.target).normalize();
  const out = at.clone().sub(sphere.center);
  const look = out.lengthSq() > 1e-6 ? seen.clone().add(out.normalize()) : seen.clone();
  const from = look.lengthSq() > 1e-6 ? look.normalize() : seen;
  const distance = Math.max(8, sphere.radius / 2) / Math.tan((s.camera.fov * Math.PI) / 360);
  flyToEye(s, { from: [at.x + from.x * distance, at.y + from.y * distance, at.z + from.z * distance], to: [at.x, at.y, at.z], up: [0, 0, 1] });
}

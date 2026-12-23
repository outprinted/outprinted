import * as THREE from "three";
import type { On, Stroke } from "../../cad/drawings";
import { IDENTITY, inverse, moved } from "../../cad/moves";
import { fitted, loopOf, micro, smoothInk, SurfaceUnder, type Pen } from "./ink";
import { reading, type Edge, type Pick, type Reading, type V3 } from "./measure";
import { faceForTriangle, type FaceGroup } from "./mesh";
import { regionOf, trianglesUnderLasso } from "./stroke";
import { cpuGeometryOf, drawnAt, edgeAt, faceAtRest, inSight, laidOn, onFaces, pieceNames, seen } from "./viewportPose";
import { disposeObject, land } from "./viewportScene";
import { activeCamera, CLICK_SLOP_PX, EDGES_TRIED, ERASER_PX, HOVER, INK_HANDOVER_MS, LASSO_PX, LIFT_PX, LINE_PICK_PX, NEAR_INK_PX, PICKED, SNAP_PX, worldPerPixel, YOUNG_STROKE_PX, type Depth, type DrawTool, type LaidOn, type State } from "./viewportState";

export function rayAt(s: State, e: { clientX: number; clientY: number }) {
  const rect = s.renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, activeCamera(s));
  const perPixel = worldPerPixel(s, s.controls.target, rect.height);
  ray.params.Line.threshold = perPixel * LINE_PICK_PX;
  return { ray, perPixel, rect };
}

function markSize(s: State) {
  return (s.shown?.mesh.geometry.boundingSphere?.radius ?? 50) * 0.012;
}

function edgeLine(edge: Edge, color: number) {
  const pts = edge.points.map((p) => new THREE.Vector3(...p));
  if (edge.closed) pts.push(pts[0].clone());
  const g = new THREE.BufferGeometry().setFromPoints(pts);
  const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95, toneMapped: false }));
  line.renderOrder = 11;
  return line;
}

function pointMark(s: State, at: V3, color: number) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(markSize(s), 12, 8), new THREE.MeshBasicMaterial({ color, depthTest: false, toneMapped: false }));
  m.position.set(...at);
  m.renderOrder = 12;
  return m;
}

export function clearMarks(s: State) {
  for (const o of [...s.marks.children]) {
    s.marks.remove(o);
    disposeObject(o);
  }
  s.hover = null;
  s.picks = [];
  s.span = null;
  s.labelText = "";
  s.redraw();
}

function drawMarks(s: State, onMeasure: (picks: Pick[], reading: Reading | null) => void) {
  for (const o of [...s.marks.children]) {
    if (o !== s.hover) {
      s.marks.remove(o);
      disposeObject(o);
    }
  }
  for (const p of s.picks) s.marks.add(p.kind === "point" ? pointMark(s, p.at, PICKED) : edgeLine(p.edge, PICKED));
  const r = reading(s.picks);
  s.span = r?.span ?? null;
  s.labelText = r?.title ?? "";
  if (r?.span && s.picks.length === 2) {
    const g = new THREE.BufferGeometry().setFromPoints(r.span.map((p) => new THREE.Vector3(...p)));
    const line = new THREE.Line(g, new THREE.LineDashedMaterial({ color: 0xe2e8f0, dashSize: markSize(s) * 1.5, gapSize: markSize(s), depthTest: false, toneMapped: false }));
    line.computeLineDistances();
    line.renderOrder = 11;
    s.marks.add(line);
    for (const p of r.span) s.marks.add(pointMark(s, p, 0xe2e8f0));
  }
  s.redraw();
  onMeasure(s.picks, r);
}

export function dropHover(s: State) {
  if (!s.hover) return;
  s.marks.remove(s.hover);
  disposeObject(s.hover);
  s.hover = null;
  s.redraw();
}

function edgeUnder(s: State, e: { clientX: number; clientY: number }): number {
  const v = s.shown;
  if (!v) return -1;
  const { ray, perPixel } = rayAt(s, e);
  const near = seen(s, ray, v.edges).filter((h) => h.index !== undefined).slice(0, EDGES_TRIED);
  for (const hit of near) {
    const edge = v.edgeInfo.segmentEdge[Math.floor(hit.index! / 2)] ?? -1;
    if (edge >= 0 && inSight(s, v, hit.point, perPixel)) return edge;
  }
  return -1;
}

export function hoverMeasureEdge(s: State, e: { clientX: number; clientY: number }) {
  const idx = edgeUnder(s, e);
  const current = s.hover?.userData.edge ?? -1;
  if (idx === current) return;
  dropHover(s);
  if (idx >= 0 && !s.picks.some((p) => p.kind === "edge" && p.index === idx)) {
    const line = edgeLine(edgeAt(s.shown!, idx), HOVER);
    line.userData.edge = idx;
    s.marks.add(line);
    s.hover = line;
    s.redraw();
  }
}

export function pickMeasure(s: State, e: { clientX: number; clientY: number }, onMeasure: (picks: Pick[], reading: Reading | null) => void) {
  if (!s.shown) return;
  let pick: Pick | null = null;
  const idx = edgeUnder(s, e);
  if (idx >= 0) {
    pick = { kind: "edge", edge: edgeAt(s.shown, idx), index: idx };
  } else {
    const { ray, perPixel } = rayAt(s, e);
    const hit = seen(s, ray, s.shown.mesh)[0];
    if (!hit || hit.faceIndex === undefined || hit.faceIndex === null) return;
    const geom = s.shown.mesh.geometry;
    const pos = geom.getAttribute("position");
    const index = geom.getIndex()!;
    const face = faceForTriangle(s.shown.groups, hit.faceIndex);
    const M = face && s.shown.xform.active ? s.shown.xform.matrices[face.body] : null;
    let at: V3 = [hit.point.x, hit.point.y, hit.point.z];
    let best = perPixel * SNAP_PX;
    for (let k = 0; k < 3; k++) {
      const v = index.getX(hit.faceIndex * 3 + k);
      const raw: V3 = [pos.getX(v), pos.getY(v), pos.getZ(v)];
      const c: V3 = M ? moved(M, raw) : raw;
      const d = hit.point.distanceTo(new THREE.Vector3(...c));
      if (d < best) {
        best = d;
        at = c;
      }
    }
    const surface = face?.surface;
    pick = { kind: "point", at, ...(surface ? { surface } : {}) };
  }
  dropHover(s);
  s.picks = s.picks.length >= 2 ? [pick] : [...s.picks, pick];
  drawMarks(s, onMeasure);
}

const FLOOR_NORMAL = new THREE.Vector3(0, 0, 1);
const FLOOR_PLANE = new THREE.Plane(FLOOR_NORMAL, 0);
/** Minimum |direction.z| (~8.6°) for floor-plane hits so elevation views (Front/Back/Left/Right) and grazing horizon rays fall back to the camera-facing plane instead of hitting near the lens or infinity. */
const FLOOR_MIN_SIN = 0.15;

function floorAt(s: State, ray: THREE.Raycaster): THREE.Vector3 | null {
  if (Math.abs(ray.ray.direction.z) < FLOOR_MIN_SIN) return null;
  const hit = ray.ray.intersectPlane(FLOOR_PLANE, new THREE.Vector3());
  if (!hit) return null;
  const cam = activeCamera(s);
  const targetDist = Math.max(1, cam.position.distanceTo(s.controls.target));
  const hitDist = hit.distanceTo(ray.ray.origin);
  if (cam.type === "PerspectiveCamera" && hitDist < Math.max(cam.near, targetDist * 0.05)) return null;
  if (hit.distanceTo(s.controls.target) > Math.max(2000, targetDist * 10)) return null;
  return hit;
}

function planeAt(s: State, ray: THREE.Raycaster): THREE.Vector3 | null {
  const facing = activeCamera(s).getWorldDirection(new THREE.Vector3());
  const through = s.anchor ?? s.controls.target;
  return ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(facing, through), new THREE.Vector3());
}

function depthAt(s: State, e: { clientX: number; clientY: number }, on: LaidOn | null, pen?: Pen): Depth | null {
  const { ray, rect } = rayAt(s, e);
  const view = on?.view ?? s.shown;
  const hit = view ? seen(s, ray, view.mesh)[0] : undefined;
  const near = s.ink.nearest(activeCamera(s), [rect.width, rect.height], e.clientX - rect.left, e.clientY - rect.top, NEAR_INK_PX);
  if (near && (!hit || near.distance < hit.distance)) {
    const item = s.ink.strokes.get(near.id);
    return { at: near.at, rest: item?.move ? inverse(item.move) : IDENTITY, ...(item?.stroke.pieces ? { pieces: item.stroke.pieces } : {}) };
  }
  if (!view) {
    if (pen?.depth === "surface") {
      const ground = floorAt(s, ray);
      if (ground) return { at: ground, normal: FLOOR_NORMAL.clone(), rest: IDENTITY };
    }
    const at = planeAt(s, ray);
    return at ? { at, rest: IDENTITY } : null;
  }
  if (!hit) return null;
  const face = hit.faceIndex === undefined || hit.faceIndex === null ? null : faceForTriangle(view.groups, hit.faceIndex);
  const normal = hit.face!.normal.clone().transformDirection(view.mesh.matrixWorld);
  if (normal.dot(ray.ray.direction) > 0) normal.negate();
  const pieces = face && on?.names ? pieceNames([face.body], on.names) : [];
  return { at: hit.point.clone(), normal, rest: face && on ? on.rest(face.body) : IDENTITY, ...(face ? { body: face.body } : {}), ...(pieces.length ? { pieces } : {}) };
}

export function showDepth(s: State, pen: Pen | undefined, e: { clientX: number; clientY: number } | null) {
  const depth = e && pen && pen.tool !== "eraser" && !s.onStage ? depthAt(s, e, null, pen) : null;
  const ring = s.depthRing;
  if (!depth) {
    if (ring.visible) s.redraw();
    ring.visible = false;
    return;
  }
  ring.visible = true;
  ring.position.copy(depth.at);
  ((ring.userData.inked as THREE.Mesh).material as THREE.MeshBasicMaterial).color.set(pen!.color);
  const flat = pen!.depth === "surface" && depth.normal;
  ring.userData.facing = !flat;
  if (flat) ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), depth.normal!);
  s.redraw();
}

function inkOn(s: State, points: Array<[number, number]>, closed: boolean, on: LaidOn, rect: DOMRect): { on: On; bodies: number[] } | null {
  const cpu = cpuGeometryOf(on.view);
  try {
    const triangles = trianglesUnderLasso(cpu.geometry, activeCamera(s), [rect.width, rect.height], points, LASSO_PX, closed);
    if (!triangles.length) return null;
    const placed = regionOf(cpu.geometry, on.view.groups, triangles, (f) => on.rest(f.body));
    const faces = placed.region.faces.map((f) => faceAtRest(on, f));
    const region = closed ? { region: { area: Math.round(placed.region.area * 100) / 100, triangles: triangles.length, bounds: [micro(placed.region.bounds[0]), micro(placed.region.bounds[1])] as [V3, V3] } } : {};
    return { on: { ...onFaces(faces), ...region }, bodies: placed.bodies };
  } finally {
    cpu.dispose();
  }
}

function dotAt(s: State, e: { clientX: number; clientY: number }, pen: Pen, on: LaidOn, rect: DOMRect): Omit<Stroke, "id"> | null {
  const { ray } = rayAt(s, e);
  const hit = seen(s, ray, on.view.mesh)[0];
  if (!hit?.face) return null;
  const face = hit.faceIndex === undefined || hit.faceIndex === null ? null : faceForTriangle(on.view.groups, hit.faceIndex);
  const normal = hit.face.normal.clone().transformDirection(on.view.mesh.matrixWorld);
  if (normal.dot(ray.ray.direction) > 0) normal.negate();
  const at = hit.point.clone().addScaledVector(normal, LIFT_PX * worldPerPixel(s, hit.point, rect.height));
  s.anchor = hit.point.clone();
  const pieces = face && on.names ? pieceNames([face.body], on.names) : [];
  return {
    points: [micro(moved(face ? on.rest(face.body) : IDENTITY, [at.x, at.y, at.z]))],
    color: pen.color,
    width: pen.width,
    surface: true,
    ...(pieces.length ? { pieces: pieces.slice(0, 8).map((p) => p.slice(0, 80)) } : {}),
    ...(face ? { on: onFaces([faceAtRest(on, face)]) } : {}),
    ...drawnAt(on),
  };
}

function dotInSpace(s: State, pen: Pen, depth: Depth | null): Omit<Stroke, "id"> | null {
  if (!depth) return null;
  s.anchor = depth.at.clone();
  return {
    points: [micro([depth.at.x, depth.at.y, depth.at.z])],
    color: pen.color,
    width: pen.width,
  };
}

function layStroke(s: State, points: Array<[number, number]>, pen: Pen, depth: Depth | null, on: LaidOn | null, rect: DOMRect): Omit<Stroke, "id"> | null {
  const camera = activeCamera(s);
  const loop = pen.tool !== "arrow" ? loopOf(points) : undefined;
  const closed = !!loop;
  const smooth = smoothInk(loop ?? points, closed);
  const facing = camera.getWorldDirection(new THREE.Vector3());
  const through = depth?.at ?? s.anchor ?? s.controls.target.clone();
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(facing, through);
  const cpu = pen.depth === "surface" && on ? cpuGeometryOf(on.view) : null;
  const surface = cpu ? new SurfaceUnder(cpu.geometry, camera, [rect.width, rect.height], (p) => !s.section.on || s.section.clip.distanceToPoint(p) >= 0) : null;
  const floor = pen.depth === "surface" && !on;
  const ray = new THREE.Raycaster();
  const laid: V3[] = [];
  const bodies: number[] = [];
  try {
    for (const [x, y] of smooth) {
      const hit = surface?.at(x, y);
      if (hit) {
        hit.point.addScaledVector(hit.normal, LIFT_PX * worldPerPixel(s, hit.point, rect.height));
        plane.setFromNormalAndCoplanarPoint(facing, hit.point);
        laid.push([hit.point.x, hit.point.y, hit.point.z]);
        const face = faceForTriangle(on!.view.groups, hit.triangle);
        if (face) bodies.push(face.body);
        continue;
      }
      ray.setFromCamera(new THREE.Vector2((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1), camera);
      if (floor) {
        const ground = floorAt(s, ray);
        if (ground) {
          plane.setFromNormalAndCoplanarPoint(facing, ground);
          laid.push([ground.x, ground.y, ground.z]);
          continue;
        }
      }
      const p = ray.ray.intersectPlane(plane, new THREE.Vector3());
      if (p) laid.push([p.x, p.y, p.z]);
    }
  } finally {
    cpu?.dispose();
  }
  if (depth) s.anchor = depth.at.clone();
  const under = on ? inkOn(s, smooth, closed, on, rect) : null;
  // Only ink projected onto actual part geometry carries `surface: true`; floor-grid ink has no part surface.
  const onSurface = bodies.length > 0;
  if (!onSurface && !depth?.pieces) bodies.push(...(under?.bodies ?? []));
  const first = depth?.body ?? bodies[0];
  const rest = depth?.rest ?? (first !== undefined && on ? on.rest(first) : IDENTITY);
  const kept = fitted(
    laid.map((p) => moved(rest, p)),
    0.3 * worldPerPixel(s, through, rect.height),
  );
  if (kept.length < 2) return null;
  const pieces = bodies.length && on?.names ? pieceNames([...new Set([...(depth?.body !== undefined ? [depth.body] : []), ...bodies])], on.names) : depth?.pieces;
  return {
    points: kept,
    color: pen.color,
    width: pen.width,
    ...(closed ? { closed: true } : {}),
    ...(pen.tool === "arrow" ? { arrow: true } : {}),
    ...(onSurface ? { surface: true } : {}),
    ...(pieces?.length ? { pieces: pieces.slice(0, 8).map((p) => p.slice(0, 80)) } : {}),
    ...(under ? { on: under.on } : {}),
    ...(on ? drawnAt(on) : {}),
  };
}

function labelsUnder(pillsById: Map<string, HTMLElement>, x: number, y: number, within: number, rect: DOMRect): string[] {
  return [...pillsById].flatMap(([id, el]) => {
    if (el.hidden) return [];
    const near = [el.getBoundingClientRect(), (el.lastElementChild as HTMLElement | null)?.getBoundingClientRect()].some(
      (r) => r && x + rect.left >= r.left - within && x + rect.left <= r.right + within && y + rect.top >= r.top - within && y + rect.top <= r.bottom + within,
    );
    return near ? [id] : [];
  });
}

export function pickFace(s: State, e: { clientX: number; clientY: number }): FaceGroup | null {
  if (!s.shown) return null;
  const { ray } = rayAt(s, e);
  const hit = seen(s, ray, s.shown.mesh)[0];
  const tri = hit?.faceIndex;
  const face = tri === undefined || tri === null ? null : faceForTriangle(s.shown.groups, tri);
  if (!face) return null;
  const idx = s.shown.groups.indexOf(face);
  const rest = idx >= 0 ? s.shown.restCenters[idx] : undefined;
  const M = s.shown.xform.active ? s.shown.xform.matrices[face.body] : null;
  const center = M && rest ? moved(M, rest) : face.center;
  if (!s.values && !M) return face;
  return { ...face, center, ...(rest ? { rest } : {}), ...(s.values ? { motions: { ...s.values } } : {}) };
}

/** Fast body-index pick under pointer for 3D hover badge and right-click context menu. */
export function pickBody(s: State, e: { clientX: number; clientY: number }): number | null {
  if (!s.shown) return null;
  const { ray } = rayAt(s, e);
  const hit = seen(s, ray, s.shown.mesh)[0];
  const tri = hit?.faceIndex;
  if (tri === undefined || tri === null) return null;
  const face = faceForTriangle(s.shown.groups, tri);
  return face ? face.body : null;
}

/** Run a single-pointer Draw/Erase/Label gesture from pointerdown until pointerup/cancel. */
export function startDrawGesture(
  s: State,
  e: PointerEvent,
  fingers: number,
  tool: DrawTool,
  dom: { host: HTMLDivElement; drawInk: SVGPolylineElement; pillsById: Map<string, HTMLElement>; erasing: Set<string> },
) {
  if (s.onStage || e.button !== 0) return;
  const touch = e.pointerType === "touch";
  if (touch && fingers > 1) {
    if (s.drag && s.inked < YOUNG_STROKE_PX) s.drag.abort();
    else if (s.drag) e.stopPropagation();
    return;
  }
  if (s.drag) return;
  if (!touch) e.stopPropagation();
  const { pen } = tool;
  const erase = pen.tool === "eraser";
  land(s.controls);
  showDepth(s, pen, null);

  const el = dom.host;
  if (!touch) el.setPointerCapture(e.pointerId);
  const { rect } = rayAt(s, e);
  const local = (ev: { clientX: number; clientY: number }): [number, number] => [ev.clientX - rect.left, ev.clientY - rect.top];
  const points: Array<[number, number]> = [local(e)];
  const line = dom.drawInk;
  line.setAttribute("points", points.map((q) => q.join(",")).join(" "));
  line.setAttribute("stroke", erase ? "rgba(255, 255, 255, 0.22)" : pen.color);
  line.setAttribute("stroke-width", String(erase ? ERASER_PX * 2 : pen.width));
  line.style.visibility = erase || pen.tool !== "label" ? "visible" : "hidden";
  const on = erase ? null : laidOn(s);
  const depth = erase ? null : depthAt(s, e, on, pen);
  const gone = dom.erasing;
  gone.clear();
  const cross = ([x, y]: [number, number]) => {
    const before = gone.size;
    for (const id of [...s.ink.touched(activeCamera(s), [rect.width, rect.height], x, y, ERASER_PX), ...labelsUnder(dom.pillsById, x, y, ERASER_PX / 2, rect)]) gone.add(id);
    if (gone.size === before) return;
    s.ink.preview(gone);
    s.redraw();
  };
  if (erase) cross(points[0]);
  let drawing = false;
  let handed = false;

  const ctl = new AbortController();
  const { signal } = ctl;
  s.drag = ctl;
  s.inked = 0;
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    if (!drawing && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < CLICK_SLOP_PX) return;
    drawing = true;
    const p = local(ev);
    const last = points[points.length - 1];
    const step = Math.hypot(p[0] - last[0], p[1] - last[1]);
    if (step < 1) return;
    s.inked += step;
    if (erase) for (let k = 1, n = Math.ceil(step / 4); k <= n; k++) cross([last[0] + ((p[0] - last[0]) * k) / n, last[1] + ((p[1] - last[1]) * k) / n]);
    points.push(p);
    if (pen.tool !== "label") line.setAttribute("points", points.map((q) => q.join(",")).join(" "));
  };
  const up = (ev: PointerEvent) => {
    if (ev.button !== 0 || ev.pointerId !== e.pointerId) return;
    if (erase && gone.size) {
      handed = true;
      tool.onErase([...gone]);
    } else if (pen.tool === "label" && !drawing) {
      const at =
        depth?.at.clone() ??
        rayAt(s, e).ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(activeCamera(s).getWorldDirection(new THREE.Vector3()), s.anchor ?? s.controls.target), new THREE.Vector3());
      if (at) {
        if (depth?.normal) at.addScaledVector(depth.normal, LIFT_PX * worldPerPixel(s, at, rect.height));
        if (depth) s.anchor = depth.at.clone();
        const [x, y] = points[0];
        tool.onLabel(micro(moved(depth?.rest ?? IDENTITY, [at.x, at.y, at.z])), { x, y }, { ...(depth?.pieces ? { pieces: depth.pieces } : {}), ...(on ? drawnAt(on) : {}) });
      }
    } else if (!erase && pen.tool !== "label" && (drawing || pen.tool === "pen")) {
      const now = laidOn(s) ?? on;
      const stroke = drawing ? layStroke(s, points, pen, depth, now, rect) : now ? dotAt(s, e, pen, now, rect) : dotInSpace(s, pen, depth);
      if (stroke) {
        handed = true;
        tool.onInk(stroke);
      }
    }
    ctl.abort();
  };
  signal.addEventListener("abort", () => {
    s.drag = null;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    if (handed && !erase)
      setTimeout(() => {
        if (!s.drag) line.style.visibility = "hidden";
      }, INK_HANDOVER_MS);
    else line.style.visibility = "hidden";
    if (!handed) {
      gone.clear();
      s.ink.preview(gone);
      s.redraw();
    }
  });
  el.addEventListener("pointermove", move, { signal });
  el.addEventListener("pointerup", up, { signal });
  el.addEventListener("pointercancel", (ev) => ev.pointerId === e.pointerId && ctl.abort(), { signal });
  if (!touch) el.addEventListener("lostpointercapture", () => ctl.abort(), { signal });
  window.addEventListener("blur", () => ctl.abort(), { signal });
}

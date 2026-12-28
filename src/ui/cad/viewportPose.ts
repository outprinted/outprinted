import * as THREE from "three";
import { DRAWING_LIMITS, type On } from "../../cad/drawings";
import { compose, IDENTITY, inverse, moved, posedBy, slid } from "../../cad/moves";
import type { ExplodeMap } from "../../cad/pieces";
import { faceNote, type FaceNote } from "../../cad/pointed";
import { apart, type Length, lengthsOf } from "./apart";
import { micro, type Placed } from "./ink";
import type { Edge, V3 } from "./measure";
import { faceForTriangle, type FaceGroup } from "./mesh";
import { resolveVisuals, showView, vertexBodiesOf } from "./viewportScene";
import { activeCamera, type LaidOn, type State, type View } from "./viewportState";

const STILL: V3 = [0, 0, 0];

/** Apply per-body rigid transforms (motions/bed pose, and how far apart they are) to `view`'s GPU texture and bounds in O(bodies). */
function applyBodyTransforms(
  view: View,
  moves: ReadonlyArray<readonly number[] | null | undefined> | null,
  shifts: readonly V3[] | null = null,
) {
  const xf = view.xform;
  const { bodyCount, localBoxes, worldBoxes, data, matrices } = xf;
  let anyMoved = false;
  let gx0 = Infinity;
  let gy0 = Infinity;
  let gz0 = Infinity;
  let gx1 = -Infinity;
  let gy1 = -Infinity;
  let gz1 = -Infinity;

  for (let b = 0; b < bodyCount; b++) {
    const M = moves ? (moves[b] ?? null) : null;
    const [dx, dy, dz] = shifts?.[b] ?? STILL;
    const o = b * 12;
    const lb = localBoxes[b];

    if (!M && dx === 0 && dy === 0 && dz === 0) {
      data[o] = 1;
      data[o + 1] = 0;
      data[o + 2] = 0;
      data[o + 3] = 0;
      data[o + 4] = 0;
      data[o + 5] = 1;
      data[o + 6] = 0;
      data[o + 7] = 0;
      data[o + 8] = 0;
      data[o + 9] = 0;
      data[o + 10] = 1;
      data[o + 11] = 0;
      matrices[b] = null;
      if (lb) {
        let wb = worldBoxes[b];
        if (!wb) wb = worldBoxes[b] = [0, 0, 0, 0, 0, 0];
        wb[0] = lb[0];
        wb[1] = lb[1];
        wb[2] = lb[2];
        wb[3] = lb[3];
        wb[4] = lb[4];
        wb[5] = lb[5];
        if (lb[0] < gx0) gx0 = lb[0];
        if (lb[1] < gy0) gy0 = lb[1];
        if (lb[2] < gz0) gz0 = lb[2];
        if (lb[3] > gx1) gx1 = lb[3];
        if (lb[4] > gy1) gy1 = lb[4];
        if (lb[5] > gz1) gz1 = lb[5];
      }
      continue;
    }

    anyMoved = true;
    const c0 = M ? M[0]! : 1;
    const c1 = M ? M[1]! : 0;
    const c2 = M ? M[2]! : 0;
    const c3 = (M ? M[3]! : 0) + dx;
    const c4 = M ? M[4]! : 0;
    const c5 = M ? M[5]! : 1;
    const c6 = M ? M[6]! : 0;
    const c7 = (M ? M[7]! : 0) + dy;
    const c8 = M ? M[8]! : 0;
    const c9 = M ? M[9]! : 0;
    const c10 = M ? M[10]! : 1;
    const c11 = (M ? M[11]! : 0) + dz;

    data[o] = c0;
    data[o + 1] = c1;
    data[o + 2] = c2;
    data[o + 3] = c3;
    data[o + 4] = c4;
    data[o + 5] = c5;
    data[o + 6] = c6;
    data[o + 7] = c7;
    data[o + 8] = c8;
    data[o + 9] = c9;
    data[o + 10] = c10;
    data[o + 11] = c11;
    matrices[b] = [c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11];

    if (lb) {
      let wb = worldBoxes[b];
      if (!wb) wb = worldBoxes[b] = [0, 0, 0, 0, 0, 0];
      if (!M) {
        wb[0] = lb[0] + dx;
        wb[1] = lb[1] + dy;
        wb[2] = lb[2] + dz;
        wb[3] = lb[3] + dx;
        wb[4] = lb[4] + dy;
        wb[5] = lb[5] + dz;
      } else {
        let x0 = Infinity;
        let y0 = Infinity;
        let z0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        let z1 = -Infinity;
        for (let ix = 0; ix < 2; ix++) {
          const px = ix ? lb[3] : lb[0];
          for (let iy = 0; iy < 2; iy++) {
            const py = iy ? lb[4] : lb[1];
            for (let iz = 0; iz < 2; iz++) {
              const pz = iz ? lb[5] : lb[2];
              const wx = c0 * px + c1 * py + c2 * pz + c3;
              const wy = c4 * px + c5 * py + c6 * pz + c7;
              const wz = c8 * px + c9 * py + c10 * pz + c11;
              if (wx < x0) x0 = wx;
              if (wy < y0) y0 = wy;
              if (wz < z0) z0 = wz;
              if (wx > x1) x1 = wx;
              if (wy > y1) y1 = wy;
              if (wz > z1) z1 = wz;
            }
          }
        }
        wb[0] = x0;
        wb[1] = y0;
        wb[2] = z0;
        wb[3] = x1;
        wb[4] = y1;
        wb[5] = z1;
      }
      if (wb[0] < gx0) gx0 = wb[0];
      if (wb[1] < gy0) gy0 = wb[1];
      if (wb[2] < gz0) gz0 = wb[2];
      if (wb[3] > gx1) gx1 = wb[3];
      if (wb[4] > gy1) gy1 = wb[4];
      if (wb[5] > gz1) gz1 = wb[5];
    }
  }

  xf.active = anyMoved;
  xf.uniforms.uBodyXformOn.value = anyMoved ? 1 : 0;
  xf.texture.needsUpdate = true;

  const g = view.mesh.geometry;
  if (gx0 <= gx1) {
    if (!g.boundingBox) g.boundingBox = new THREE.Box3();
    g.boundingBox.min.set(gx0, gy0, gz0);
    g.boundingBox.max.set(gx1, gy1, gz1);
    if (!g.boundingSphere) g.boundingSphere = new THREE.Sphere();
    g.boundingBox.getBoundingSphere(g.boundingSphere);
    if (!view.edges.geometry.boundingSphere) view.edges.geometry.boundingSphere = new THREE.Sphere();
    view.edges.geometry.boundingSphere.copy(g.boundingSphere);
  }
}

/** Update the active part view (posed, exploded, print bed, fit map, hardware, or main) and reposition drawings to match. */
export function showCurrent(s: State) {
  showPart(s);
  placeInk(s);
}

/** Move drawings with their pieces for the current pose and explode state. */
export function placeInk(s: State) {
  if (s.ink.strokes.size === 0 && s.ink.labels.length === 0) return;
  const values = s.clip ? s.clip.values : s.values;
  const moves = s.bedPose && s.printedPose ? s.printedPose : values && s.poses ? posedBy(s.poses.motions, values) : null;
  s.ink.place((item) => inkMove(s, item, moves));
}

function seatGrid(s: State) {
  const g = s.shown?.mesh.geometry;
  if (!g) return;
  if (!g.boundingBox) g.computeBoundingBox();
  // Keep the floor grid beneath the lowest piece so symmetric auto-explode never slices through the bottom body.
  s.grid.position.z = g.boundingBox!.min.z;
}

function activeBaseView(s: State): View | null {
  if (s.physics?.active) return (s.hardware && s.withHardware) || s.main;
  if (s.bedPose) return s.main;
  if (s.fitMapOn && s.fitMap) return s.fitMap.view;
  return (s.hardware && s.withHardware) || s.main;
}

/** How long each piece of `view` is, and which way, worked out the first time it comes apart. */
function lengthsIn(view: View): ReadonlyArray<Length | null> {
  const g = view.mesh.geometry;
  return ((g.userData as { lengths?: ReadonlyArray<Length | null> }).lengths ??= lengthsOf(g.getAttribute("position").array, g.getIndex()!.array, view.xform.bodyGroups, view.xform.bodyCount));
}

/** How far apart the pieces of `view` are, by its bodies: null where they are together. */
function shiftsOf(s: State, view: View | null, posed: boolean): V3[] | null {
  const e = s.explode;
  return e && view ? apart(e.map, posed ? e.map.statements : e.map.vectors, () => lengthsIn(view), e.value) : null;
}

export function showPart(s: State) {
  const base = activeBaseView(s);
  if (!base) return;
  if (s.physics?.active) {
    applyBodyTransforms(base, s.physics.moves);
    showView(s, base);
    // Physics floor stays pinned in world space (never chasing the lowest falling body via seatGrid).
    s.grid.position.z = s.physics.floorZ;
    return;
  }
  const values = s.clip ? s.clip.values : s.values;
  if (s.bedPose && s.printedPose) {
    applyBodyTransforms(base, s.printedPose);
    showView(s, base);
    seatGrid(s);
    return;
  }
  if (s.fitMapOn && s.fitMap && base === s.fitMap.view) {
    applyBodyTransforms(base, null);
    showView(s, base);
    seatGrid(s);
    return;
  }
  const moves = values && s.poses ? posedBy(s.poses.motions, values) : null;
  applyBodyTransforms(base, moves, shiftsOf(s, base, !!moves));
  showView(s, base);
  seatGrid(s);
}

const SHARED_NAME = / \((?:all \d+|\d+ of \d+)\)$/;
const bodiesAtRest = new WeakMap<ExplodeMap, { centers: V3[]; of: Map<string, number> }>();

function inkMove(s: State, item: Placed, moves: ReadonlyArray<readonly number[] | null | undefined> | null): readonly number[] | null {
  const e = s.explode;
  const first = item.pieces?.[0];
  if (!e || !first || (!moves && !s.bedPose && e.value === e.map.rest)) return null;
  const body = bodyOf(s, e.map, first, item);
  if (body < 0) return null;
  const shift = s.bedPose ? STILL : (shiftsOf(s, activeBaseView(s), !!moves)?.[body] ?? STILL);
  return compose(slid(shift), moves?.[body] ?? IDENTITY);
}

function bodyOf(s: State, map: ExplodeMap, first: string, item: Placed): number {
  let known = bodiesAtRest.get(map);
  if (!known) {
    const view = (s.hardware && s.withHardware) || s.main;
    const boxes = view?.xform.localBoxes ?? [];
    const centers = map.names.map((_, b): V3 => {
      const box = boxes[b];
      return box ? [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, (box[2] + box[5]) / 2] : [Infinity, Infinity, Infinity];
    });
    known = { centers, of: new Map() };
    bodiesAtRest.set(map, known);
  }
  let body = known.of.get(item.id);
  if (body === undefined) {
    const name = first.replace(SHARED_NAME, "");
    const mid = item.points.reduce<V3>((m, p) => [m[0] + p[0] / item.points.length, m[1] + p[1] / item.points.length, m[2] + p[2] / item.points.length], [0, 0, 0]);
    const far = (b: number) => Math.hypot(...minus(known!.centers[b]!, mid));
    body = map.names.reduce((best, n, b) => (n === name && (best < 0 || far(b) < far(best)) ? b : best), -1);
    known.of.set(item.id, body);
  }
  return body;
}

export function laidOn(s: State): LaidOn | null {
  const view = s.shown;
  if (!view) return null;
  const e = s.explode;
  const values = !s.clip ? s.values : null;
  const matrices = view.xform.matrices;
  const restOf = (body: number): readonly number[] => {
    const m = matrices[body];
    return m ? inverse(m) : IDENTITY;
  };
  return {
    view,
    ...(e ? { names: e.map.names } : {}),
    rest: restOf,
    restCenter: (f: FaceGroup) => {
      const idx = view.groups.indexOf(f);
      return idx >= 0 ? view.restCenters[idx]! : f.center;
    },
    ...(values ? { motions: { ...values } } : {}),
  };
}

const minus = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

export function onFaces(faces: FaceNote[]): On {
  const L = DRAWING_LIMITS;
  const kept = faces.slice(0, L.faces).map((f) => ({ kind: f.kind.slice(0, L.kind), area: Math.round(f.area * 100) / 100, center: micro(f.center) }));
  return { faces: kept, ...(faces.length > L.faces ? { count: faces.length } : {}) };
}

/** Transform a 3D point by a 3×4 row-major rigid matrix. */
function xformVec(m: readonly number[], v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  const x = v.x;
  const y = v.y;
  const z = v.z;
  return out.set(m[0]! * x + m[1]! * y + m[2]! * z + m[3]!, m[4]! * x + m[5]! * y + m[6]! * z + m[7]!, m[8]! * x + m[9]! * y + m[10]! * z + m[11]!);
}

/** Transform a direction vector by the 3×3 rotation block of a 3×4 rigid matrix. */
function xformDir(m: readonly number[], v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  const x = v.x;
  const y = v.y;
  const z = v.z;
  return out.set(m[0]! * x + m[1]! * y + m[2]! * z, m[4]! * x + m[5]! * y + m[6]! * z, m[8]! * x + m[9]! * y + m[10]! * z);
}

const _box = new THREE.Box3();
const _localRay = new THREE.Ray();
const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();
const _vc = new THREE.Vector3();
const _hitLocal = new THREE.Vector3();
const _hitWorld = new THREE.Vector3();
const _ab = new THREE.Vector3();
const _ac = new THREE.Vector3();
const _norm = new THREE.Vector3();

function raycastTransformedMesh(s: State, ray: THREE.Raycaster, view: View, hidden: ReadonlySet<number> | undefined): THREE.Intersection[] {
  const xf = view.xform;
  const pos = (view.mesh.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
  const idx = view.mesh.geometry.getIndex()!.array;
  const hits: THREE.Intersection[] = [];

  for (let b = 0; b < xf.bodyCount; b++) {
    if (hidden?.has(b)) continue;
    const wb = xf.worldBoxes[b];
    if (!wb) continue;
    _box.min.set(wb[0], wb[1], wb[2]);
    _box.max.set(wb[3], wb[4], wb[5]);
    if (!ray.ray.intersectsBox(_box)) continue;

    const groups = xf.bodyGroups.get(b);
    if (!groups?.length) continue;
    const M = xf.matrices[b];
    if (M) {
      const inv = inverse(M);
      xformVec(inv, ray.ray.origin, _localRay.origin);
      xformDir(inv, ray.ray.direction, _localRay.direction).normalize();
    } else {
      _localRay.copy(ray.ray);
    }

    for (const grp of groups) {
      for (let i = grp.start, end = grp.start + grp.count; i < end; i += 3) {
        const ia = idx[i]!;
        const ib = idx[i + 1]!;
        const ic = idx[i + 2]!;
        _va.set(pos[ia * 3]!, pos[ia * 3 + 1]!, pos[ia * 3 + 2]!);
        _vb.set(pos[ib * 3]!, pos[ib * 3 + 1]!, pos[ib * 3 + 2]!);
        _vc.set(pos[ic * 3]!, pos[ic * 3 + 1]!, pos[ic * 3 + 2]!);
        if (!_localRay.intersectTriangle(_va, _vb, _vc, false, _hitLocal)) continue;
        if (M) xformVec(M, _hitLocal, _hitWorld);
        else _hitWorld.copy(_hitLocal);
        const distance = ray.ray.origin.distanceTo(_hitWorld);
        if (distance < ray.near || distance > ray.far) continue;
        if (s.section.on && s.section.clip.distanceToPoint(_hitWorld) < 0) continue;
        _ab.subVectors(_vb, _va);
        _ac.subVectors(_vc, _va);
        _norm.crossVectors(_ab, _ac).normalize();
        if (M) xformDir(M, _norm, _norm).normalize();
        hits.push({
          distance,
          point: _hitWorld.clone(),
          face: { a: ia, b: ib, c: ic, normal: _norm.clone(), materialIndex: 0 },
          faceIndex: i / 3,
          object: view.mesh,
        });
      }
    }
  }
  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}

const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _interRay = new THREE.Vector3();
const _interSeg = new THREE.Vector3();

function raycastTransformedEdges(s: State, ray: THREE.Raycaster, view: View, hidden: ReadonlySet<number> | undefined): THREE.Intersection[] {
  const xf = view.xform;
  const threshold = ray.params.Line.threshold;
  const thresholdSq = threshold * threshold;
  const pos = (view.mesh.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
  const vb = vertexBodiesOf(view);
  const segIdx = view.edges.geometry.getIndex()?.array ?? view.chains.lines;
  const hitBodies = new Set<number>();
  for (let b = 0; b < xf.bodyCount; b++) {
    if (hidden?.has(b)) continue;
    const wb = xf.worldBoxes[b];
    if (!wb) continue;
    _box.min.set(wb[0] - threshold, wb[1] - threshold, wb[2] - threshold);
    _box.max.set(wb[3] + threshold, wb[4] + threshold, wb[5] + threshold);
    if (ray.ray.intersectsBox(_box)) hitBodies.add(b);
  }
  if (!hitBodies.size) return [];

  const hits: THREE.Intersection[] = [];
  for (let i = 0; i < segIdx.length; i += 2) {
    const a = segIdx[i]!;
    const b = segIdx[i + 1]!;
    const body = vb[a]!;
    if (!hitBodies.has(body)) continue;
    _p0.set(pos[a * 3]!, pos[a * 3 + 1]!, pos[a * 3 + 2]!);
    _p1.set(pos[b * 3]!, pos[b * 3 + 1]!, pos[b * 3 + 2]!);
    const M = xf.matrices[body];
    if (M) {
      xformVec(M, _p0, _p0);
      xformVec(M, _p1, _p1);
    }
    const distSq = ray.ray.distanceSqToSegment(_p0, _p1, _interRay, _interSeg);
    if (distSq > thresholdSq) continue;
    const distance = ray.ray.origin.distanceTo(_interRay);
    if (distance < ray.near || distance > ray.far) continue;
    if (s.section.on && s.section.clip.distanceToPoint(_interSeg) < 0) continue;
    hits.push({
      distance,
      point: _interSeg.clone(),
      index: i,
      object: view.edges,
    });
  }
  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}

/** Raycast intersections filtered by the active section clipping plane, hidden Parts Tree bodies, opaque Editor mounting host, and GPU rigid transforms. */
export function seen(s: State, ray: THREE.Raycaster, object: THREE.Object3D): THREE.Intersection[] {
  const hidden = s.shown ? resolveVisuals(s, s.shown)?.hidden : undefined;
  let hits: THREE.Intersection[];
  if (s.shown?.xform.active && (object === s.shown.mesh || object === s.shown.edges)) {
    hits = object === s.shown.mesh ? raycastTransformedMesh(s, ray, s.shown, hidden) : raycastTransformedEdges(s, ray, s.shown, hidden);
  } else {
    hits = ray.intersectObject(object);
    if (s.section.on) hits = hits.filter((h) => s.section.clip.distanceToPoint(h.point) >= 0);
    if (s.shown && object === s.shown.mesh && hidden?.size) {
      hits = hits.filter((h) => {
        const f = h.faceIndex === undefined || h.faceIndex === null ? null : faceForTriangle(s.shown!.groups, h.faceIndex);
        return !f || !hidden.has(f.body);
      });
    }
  }
  // When Editor's solid extended desk is visible, occlude clicks/hovers on faces hidden behind the wood.
  if (hits.length > 0 && s.editorHost?.visual.group.visible && s.shown && s.shown === s.withHardware && (object === s.shown.mesh || object === s.shown.edges)) {
    const slab = s.editorHost.visual.slabMesh;
    const mat = slab.material as THREE.MeshStandardMaterial;
    if (!(mat.transparent && mat.opacity < 0.5)) {
      let hostHits = ray.intersectObject(slab, false);
      if (s.section.on) hostHits = hostHits.filter((h) => s.section.clip.distanceToPoint(h.point) >= 0);
      if (hostHits.length > 0) {
        const hostDist = hostHits[0]!.distance;
        hits = hits.filter((h) => h.distance < hostDist - 0.1);
      }
    }
  }
  return hits;
}

/** Return feature edge `idx` in world coordinates, accounting for any active GPU rigid body transform. */
export function edgeAt(view: View, idx: number): Edge {
  const base = view.edgeInfo.edge(idx);
  if (!view.xform.active) return base;
  const from = view.chains.starts[idx]!;
  const v0 = view.chains.lines[from * 2]!;
  const body = vertexBodiesOf(view)[v0] ?? -1;
  const M = body >= 0 ? view.xform.matrices[body] : null;
  if (!M) return base;
  const xdir = (d: V3): V3 => [M[0]! * d[0] + M[1]! * d[1] + M[2]! * d[2], M[4]! * d[0] + M[5]! * d[1] + M[6]! * d[2], M[8]! * d[0] + M[9]! * d[1] + M[10]! * d[2]];
  return {
    ...base,
    points: base.points.map((p) => moved(M, p)),
    ...(base.center ? { center: moved(M, base.center) } : {}),
    ...(base.dir ? { dir: xdir(base.dir) } : {}),
  };
}

/** Build a temporary CPU-transformed geometry for Draw-mode lasso/surface projection only when GPU transforms are active. */
export function cpuGeometryOf(view: View): { geometry: THREE.BufferGeometry; dispose: () => void } {
  const src = view.mesh.geometry;
  if (!view.xform.active) return { geometry: src, dispose: () => undefined };
  const basePos = (src.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
  const out = new Float32Array(basePos.length);
  const vb = vertexBodiesOf(view);
  const { matrices } = view.xform;
  for (let i = 0, n = basePos.length / 3; i < n; i++) {
    const o = i * 3;
    const b = vb[i]!;
    const M = b >= 0 ? matrices[b] : null;
    const x = basePos[o]!;
    const y = basePos[o + 1]!;
    const z = basePos[o + 2]!;
    if (M) {
      out[o] = M[0]! * x + M[1]! * y + M[2]! * z + M[3]!;
      out[o + 1] = M[4]! * x + M[5]! * y + M[6]! * z + M[7]!;
      out[o + 2] = M[8]! * x + M[9]! * y + M[10]! * z + M[11]!;
    } else {
      out[o] = x;
      out[o + 1] = y;
      out[o + 2] = z;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(out, 3));
  g.setIndex(src.getIndex());
  return { geometry: g, dispose: () => g.dispose() };
}

/** Check whether a feature-line point is unoccluded by opaque faces from the camera. */
export function inSight(s: State, v: View, at: THREE.Vector3, slack: number): boolean {
  const cam = activeCamera(s);
  // An orthographic camera sees every point straight along its own direction, from its near plane; a perspective one from its eye.
  const ortho = cam.type === "OrthographicCamera";
  const dir = ortho ? cam.getWorldDirection(new THREE.Vector3()) : at.clone().sub(cam.position).normalize();
  const far = ortho ? at.clone().sub(cam.position).dot(dir) - cam.near : at.distanceTo(cam.position);
  const ray = new THREE.Raycaster(at.clone().addScaledVector(dir, -far), dir, 0, far - slack);
  return !seen(s, ray, v.mesh).some((h) => {
    const face = h.faceIndex === undefined || h.faceIndex === null ? null : faceForTriangle(v.groups, h.faceIndex);
    return !face || (v.looks?.[face.body]?.alpha ?? 1) >= 1;
  });
}

export function faceAtRest(on: LaidOn, f: FaceGroup): FaceNote {
  return { ...faceNote(f), center: on.restCenter(f) };
}

export const drawnAt = (on: LaidOn) =>
  on.motions ? { motions: Object.fromEntries(Object.entries(on.motions).slice(0, DRAWING_LIMITS.motions).map(([name, v]) => [name.slice(0, 80), Math.round(v * 1000) / 1000])) } : {};

export function pieceNames(bodies: number[], names: string[]): string[] {
  const hit = new Map<string, number>();
  for (const b of bodies) if (names[b] !== undefined) hit.set(names[b]!, (hit.get(names[b]!) ?? 0) + 1);
  return [...hit].map(([name, n]) => {
    const of = names.filter((x) => x === name).length;
    return of === 1 ? name : `${name} (${n === of ? `all ${of}` : `${n} of ${of}`})`;
  });
}

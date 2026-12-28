import * as THREE from "three";
import type { MountedHost } from "../../cad/host";
import { readMesh } from "../../cad/mesh/meshbin";
import { colorLight, type Look } from "../../cad/mesh/triangles";
import type { Moments } from "../../cad/moves";
import type { ExplodeMap } from "../../cad/pieces";
import { faceNote, type FaceNote } from "../../cad/pointed";
import type { FitMapStats, MeshIdentity, MeshPayload, MotionRange } from "../../cad/shared";

/** Face group metadata, optionally augmented with posed motion values and rest center. */
export type FaceGroup = MeshPayload["groups"][number] & { motions?: Record<string, number>; rest?: [number, number, number] };

/** A face selected as it is named, on its chip and to the model alike: by the surface it lies on where the build knows it (pointed.ts faceNote), and with the pose it was selected on. */
export const selectedNote = (f: FaceGroup): FaceNote => ({ ...faceNote(f), body: f.body, ...(f.motions ? { motions: f.motions } : {}), ...(f.rest ? { rest: f.rest } : {}) });

/**
 * A face picked on a build's own mesh, as the next build has it: the face of
 * its number, where the part has as many as it had and that one lies on the
 * same kind of surface of the same solid, as it has when only a size was
 * turned. Any other stays as it was picked.
 */
export function carried(f: FaceGroup, was: readonly FaceGroup[], now: readonly FaceGroup[]): FaceGroup {
  const next = was.length === now.length ? now[was.findIndex((g) => g.faceId === f.faceId)] : undefined;
  return next && !f.motions && !f.rest && next.body === f.body && next.kind === f.kind && next.surface?.kind === f.surface?.kind ? next : f;
}

/** Feature edge chains extracted by the native engine (`engine/cad/viewport.cpp`). */
export type Lines = MeshPayload["edges"];

/** A build's mesh, as the page draws it. */
export interface BuildMesh {
  geometry: THREE.BufferGeometry;
  groups: FaceGroup[];
  edges: Lines;
  /** How each body looks, by its number, where any has a look (an exact build's solids: see-through, a finish). */
  looks?: Array<Look | null>;
}

/** The geometry on screen, and the build it is of (CAD's stage, ui/cad/stage.tsx `fetchMesh`). A new object only when the part changed. */
export interface ShownMesh extends BuildMesh {
  build: string;
  /** What can move it (CadView.motion): kept by a build that only changed colors. */
  motion: string;
}

/** A derived binary mesh view (?hardware, ?fit_map): geometry, server identity, hardware flag, and optional Fit Map stats or mounted host. */
export interface DerivedMesh extends MeshIdentity, BuildMesh {
  hardware: boolean;
  fitMap?: FitMapStats;
  host?: MountedHost;
}

/** Lightweight JSON explode layout response (`/api/session/$id/mesh?explode=1`). */
export interface DerivedExplode extends MeshIdentity {
  hardware: boolean;
  explode: ExplodeMap;
}

/** Motion keyframes and/or `printed()` bed pose transforms (`/api/session/$id/mesh?poses=1`). */
export interface DerivedPoses extends MeshIdentity {
  hardware: boolean;
  motions: Array<MotionRange & { moments: Moments }>;
  printed?: Array<number[] | null>;
}

/**
 * The mesh of a build by the name the view gives it (CadView.mesh),
 * from /api/session/$id/mesh/<name>: the browser keeps it for good
 * (cad/routes.ts `BUILD_MESH`), so a build seen before is not downloaded again. Throws
 * where it is no build the document shows, which a read of the document
 * again sets right.
 */
export async function fetchBuildMesh(sessionId: string, name: string): Promise<BuildMesh> {
  const res = await fetch(`/api/session/${sessionId}/mesh/${encodeURIComponent(name)}`);
  if (!res.ok) throw new Error(`the build's mesh answered ${res.status}`);
  return buildMeshOf(await res.arrayBuffer());
}

/** A build's mesh as the server keeps it (mesh/meshbin.ts), as the page draws it: what /mesh/<name> sends, and a chat's view is handed (mcpapp/view.tsx). */
export function buildMeshOf(bytes: ArrayBuffer): BuildMesh {
  const { geometry, groups, edges, header } = parseMeshBuffer(bytes);
  return { geometry, groups, edges, ...(header.looks ? { looks: header.looks } : {}) };
}

/** The plates as the stage shows them side by side (`GET …/print/plates`): the mesh of their pieces where they print, each piece a body by its place in `pieces`, on its plate, from 0; and where each plate's corner stands, with the corner and the width of the prime tower on it, mm, where it prints one. */
export interface PlatesMesh extends BuildMesh {
  plates: Array<{ origin: [number, number]; tower?: [number, number, number] }>;
  pieces: Array<{ name: string; key: string; plate: number }>;
}

export async function fetchPlates(sessionId: string): Promise<PlatesMesh> {
  const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}/print/plates`);
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `the plates answered ${res.status}`);
  const { geometry, groups, edges, header } = parseMeshBuffer(await res.arrayBuffer());
  return { geometry, groups, edges, plates: header.plates, pieces: header.pieces };
}

async function fetchMakingMesh(sessionId: string, build: string): Promise<BuildMesh> {
  const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}/making/mesh/${encodeURIComponent(build)}`);
  if (!res.ok) throw new Error(`the build's mesh answered ${res.status}`);
  return buildMeshOf(await res.arrayBuffer());
}

/**
 * The build's mesh with its bought parts drawn (`GET …/making/mesh/<build>`), each solid a body by its place in the build, as a study and
 * the steps name them: the query Build it and every study read it by. A build's never changes, so the tabs are gone between on one
 * download, and large, so it is not kept long after the last of them.
 */
export const makingMesh = (sessionId: string, build: string) => ({ queryKey: ["making-mesh", sessionId, build], queryFn: () => fetchMakingMesh(sessionId, build), staleTime: Infinity, gcTime: 60_000, structuralSharing: false });

/** Optional client-side source override for derived viewport views (used by the web viewer on static published files). */
export interface MeshSource {
  fetchDerived?: (sessionId: string, query: string) => Promise<DerivedMesh | null>;
  fetchExplode?: (sessionId: string, query: string) => Promise<DerivedExplode | null>;
  fetchPoses?: (sessionId: string, query: string) => Promise<DerivedPoses | null>;
}

/** A derived binary mesh view (?hardware=1 or ?fit_map=1); null where the server says there is none. */
export async function fetchDerived(sessionId: string, query: string): Promise<DerivedMesh | null> {
  const res = await fetch(`/api/session/${sessionId}/mesh${query}`);
  if (!res.ok) throw new Error(`the view answered ${res.status}`);
  if ((res.headers.get("content-type") ?? "").includes("application/json")) return null;
  const { geometry, groups, edges, header } = parseMeshBuffer(await res.arrayBuffer());
  return {
    geometry,
    groups,
    edges,
    build: header.build,
    motion: header.motion,
    hardware: !!header.hardware,
    ...(header.looks ? { looks: header.looks } : {}),
    ...(header.fitMap ? { fitMap: header.fitMap as FitMapStats } : {}),
    ...(header.host ? { host: header.host as MountedHost } : {}),
  };
}

/** Fetch lightweight explode vectors and piece names (`/api/session/$id/mesh?explode=1`), or null if single-piece. */
export async function fetchExplode(sessionId: string, query: string): Promise<DerivedExplode | null> {
  const res = await fetch(`/api/session/${sessionId}/mesh${query}`);
  if (!res.ok) throw new Error(`the explode map answered ${res.status}`);
  const j = (await res.json()) as Partial<MeshIdentity> & { hardware?: boolean; explode?: ExplodeMap };
  return j.explode && j.build && j.motion ? { build: j.build, motion: j.motion, hardware: !!j.hardware, explode: j.explode } : null;
}

/** Fetch motion pose keyframes and/or `printed()` bed transforms (`/api/session/$id/mesh?poses=1`), or null if none. */
export async function fetchPoses(sessionId: string, query: string): Promise<DerivedPoses | null> {
  const res = await fetch(`/api/session/${sessionId}/mesh${query}`);
  if (!res.ok) throw new Error(`the moves answered ${res.status}`);
  const j = (await res.json()) as Partial<MeshIdentity> & { hardware?: boolean; motions?: Array<MotionRange & { moments: Moments }>; printed?: Array<number[] | null> };
  const hasMotions = !!j.motions?.length;
  const hasPrinted = !!j.printed?.length;
  if ((!hasMotions && !hasPrinted) || !j.build || !j.motion) return null;
  return {
    build: j.build,
    motion: j.motion,
    hardware: !!j.hardware,
    motions: j.motions ?? [],
    ...(hasPrinted ? { printed: j.printed } : {}),
  };
}

/** Decode binary mesh bytes (`src/cad/mesh/meshbin.ts`) into a Three.js BufferGeometry with face groups and edges. */
function parseMeshBuffer(buf: ArrayBuffer): { geometry: THREE.BufferGeometry; groups: FaceGroup[]; edges: Lines; header: Record<string, any> } {
  const { mesh, header } = readMesh(new Uint8Array(buf));
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(mesh.normals, 3));
  geometry.setIndex(new THREE.BufferAttribute(mesh.index, 1));

  // Per-vertex color is how a picked face gets highlighted without splitting
  // the geometry into one draw call per face — and how a program's colors
  // reach the screen. The base coat is kept aside so a
  // selection can be painted over it and wiped off again.
  const base = mesh.colors ?? null;
  geometry.userData.baseColors = base;
  geometry.setAttribute("color", new THREE.BufferAttribute(base ? base.slice() : new Float32Array(mesh.positions.length).fill(1), 3));
  return { geometry, groups: mesh.groups, edges: mesh.edges, header };
}

/** Which face group does this triangle belong to? */
export function faceForTriangle(groups: FaceGroup[], triangleIndex: number): FaceGroup | null {
  const i = triangleIndex * 3;
  return groups.find((g) => i >= g.start && i < g.start + g.count) ?? null;
}

/** The selection color is the stylesheet's, so a picked face never matches the accent or the part. */
const HIGHLIGHT = new THREE.Color(0.25, 0.65, 1.0);
let highlightRead = false;
function highlight(): THREE.Color {
  if (!highlightRead && typeof document !== "undefined") {
    highlightRead = true;
    const token = getComputedStyle(document.documentElement).getPropertyValue("--select").trim();
    if (token) HIGHLIGHT.set(token);
  }
  return HIGHLIGHT;
}

export function paintSelection(geometry: THREE.BufferGeometry, groups: FaceGroup[], selectedIds: string[]) {
  const color = geometry.getAttribute("color") as THREE.BufferAttribute;
  const index = geometry.getIndex()!;
  const base = geometry.userData.baseColors as Float32Array | null | undefined;
  if (base) (color.array as Float32Array).set(base);
  else {
    const [r, g, b] = colorLight(null);
    for (let i = 0; i < color.count; i++) color.setXYZ(i, r, g, b);
  }

  const on = highlight();
  for (const g of groups) {
    if (!selectedIds.includes(g.faceId)) continue;
    for (let i = g.start; i < g.start + g.count; i++) {
      const v = index.getX(i);
      color.setXYZ(v, on.r, on.g, on.b);
    }
  }
  color.needsUpdate = true;
}

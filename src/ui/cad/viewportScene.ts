import * as THREE from "three";
import type { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { colorLight, FINISHES, type Look } from "../../cad/mesh/triangles";
import { DEFAULT_SECTION, type SectionPlane } from "../../cad/section";
import { type Hides, hidesOf } from "./hides";
import { onInk, paintLabels } from "./ink";
import { fadeInside, glassTable, holding, markGlass, nearestOnly, shadeGlass, shadeGlassShadow } from "./inside";
import { featureLines, type V3 } from "./measure";
import type { DerivedMesh, FaceGroup, Lines } from "./mesh";
import { bodyIndicesFor, matchesPart } from "./partFocus";
import { disposePhysicsScene } from "./physics/physicsView";
import { disposeSimRender, syncSimSection } from "./sim/simView";
import { spread, whole } from "./spread";
import { activeCamera, aimSectionPlane, GLIDE_REST, GRID_CELL, GRID_MIN, STANDARD, token, type Aabb, type BodyXform, type PartDisplay, type Recolor, type State, type View } from "./viewportState";

const PLASTIC = { metalness: 0.05, roughness: 0.54 };
const DARK = 0.12;
const DARK_FLOOR = 0.06;
const FRESNEL_STRENGTH = 0.1;
const FRESNEL_POWER = 3.2;

const XFORM_DECLS = `
attribute float aBody;
uniform sampler2D uBodyXform;
uniform float uBodyXformOn;
`;

const XFORM_NORMAL = `
#include <beginnormal_vertex>
if (uBodyXformOn > 0.5 && aBody >= 0.0) {
  int cadBody = int(aBody + 0.5);
  vec4 cadR0 = texelFetch(uBodyXform, ivec2(0, cadBody), 0);
  vec4 cadR1 = texelFetch(uBodyXform, ivec2(1, cadBody), 0);
  vec4 cadR2 = texelFetch(uBodyXform, ivec2(2, cadBody), 0);
  objectNormal = vec3(dot(cadR0.xyz, objectNormal), dot(cadR1.xyz, objectNormal), dot(cadR2.xyz, objectNormal));
}
`;

const XFORM_POS = `
#include <begin_vertex>
if (uBodyXformOn > 0.5 && aBody >= 0.0) {
  int cadBody = int(aBody + 0.5);
  vec4 cadR0 = texelFetch(uBodyXform, ivec2(0, cadBody), 0);
  vec4 cadR1 = texelFetch(uBodyXform, ivec2(1, cadBody), 0);
  vec4 cadR2 = texelFetch(uBodyXform, ivec2(2, cadBody), 0);
  transformed = vec3(dot(cadR0.xyz, transformed) + cadR0.w, dot(cadR1.xyz, transformed) + cadR1.w, dot(cadR2.xyz, transformed) + cadR2.w);
}
`;

/** Inject GPU per-body rigid-transform vertex displacement sampled from `xform.uniforms`. */
export function injectBodyXform(shader: THREE.WebGLProgramParametersWithUniforms, xform: BodyXform, withNormal: boolean) {
  shader.uniforms.uBodyXform = xform.uniforms.uBodyXform;
  shader.uniforms.uBodyXformOn = xform.uniforms.uBodyXformOn;
  shader.vertexShader = shader.vertexShader
    .replace("#include <common>", `#include <common>${XFORM_DECLS}`)
    .replace("#include <begin_vertex>", XFORM_POS);
  if (withNormal) shader.vertexShader = shader.vertexShader.replace("#include <beginnormal_vertex>", XFORM_NORMAL);
}

const shadeDefault = (shader: THREE.WebGLProgramParametersWithUniforms) => {
  shader.fragmentShader = shader.fragmentShader
    .replace(
      "#include <color_fragment>",
      `#include <color_fragment>\n\tdiffuseColor.rgb += ${DARK_FLOOR.toFixed(3)} * max(0.0, 1.0 - max(max(vColor.r, vColor.g), vColor.b) / ${DARK.toFixed(3)});`,
    )
    .replace(
      "#include <opaque_fragment>",
      `\tfloat cadFresnel = pow(1.0 - saturate(dot(geometryNormal, geometryViewDir)), ${FRESNEL_POWER.toFixed(1)});\n\toutgoingLight += vec3(${FRESNEL_STRENGTH.toFixed(3)}) * cadFresnel;\n#include <opaque_fragment>`,
    );
};

const shadeFinishCrease = (shader: THREE.WebGLProgramParametersWithUniforms) => {
  shader.fragmentShader = shader.fragmentShader.replace(
    "#include <opaque_fragment>",
    `\tfloat cadCrease = smoothstep(0.20, 0.65, length(fwidth(geometryNormal)));\n\toutgoingLight += (diffuseColor.rgb * 0.12 + vec3(0.035)) * cadCrease;\n#include <opaque_fragment>`,
  );
};

interface BodyStyle {
  look: Look | null;
  tint?: string;
  ghost?: boolean;
  glass?: boolean;
  highlight?: boolean;
  dimmed?: boolean;
}

interface ResolvedVisuals {
  hidden: Set<number>;
  highlight: Set<number>;
  colors: Map<number, string> | null;
  ghosts: Set<number>;
  /** The bodies that go to glass, so what they hide is seen (inside.ts). */
  glass: Set<number>;
}

/** What the pieces of a view hide of each other, kept with its geometry once it is known. */
const hidesKept = (v: View) => v.mesh.geometry.userData as { hides?: Hides; hiding?: true };

/**
 * What the pieces of a view hide of each other; null while it is worked out,
 * between frames, after which the view is dressed anew. A part that takes the
 * place of one seen into has it at once, or it would flash solid.
 */
function hidesIn(s: State, v: View): Hides | null {
  const kept = hidesKept(v);
  if (kept.hides) return kept.hides;
  const g = v.mesh.geometry;
  const work = () => hidesOf(g.getAttribute("position").array, g.getIndex()!.array, v.xform.bodyGroups, v.xform.bodyCount);
  if (s.inside.uniform.value > 0) return (kept.hides = whole(work()));
  if (!kept.hiding) {
    kept.hiding = true;
    const gone = new AbortController();
    g.addEventListener("dispose", () => gone.abort());
    void spread(work(), () => s.inside.to === 1, gone.signal).then((hides) => {
      kept.hides = hides;
      dress(s, v);
      s.redraw();
    });
  }
  return null;
}

/** One frame of what hides the rest going to glass, or back; true while the picture changes. */
export function tickInside(s: State, now: number): boolean {
  if (s.inside.to && s.shown && s.shown !== s.fitMap?.view && !hidesKept(s.shown).hides) return false;
  if (!fadeInside(s.inside, now)) return false;
  // Gone back to nothing it is no glass at all.
  for (const v of s.views) s.inside.uniform.value ? inkEdges(s, v) : dress(s, v);
  return true;
}

const NONE: ReadonlySet<number> = new Set();

/** True when Editor's extended mounting surface replaces the compact cutaway solids on `v`. */
export function editorHostReplaces(s: State, v: View): boolean {
  return (
    !!s.editorHost &&
    (v === s.withHardware || (s.fitMapOn && v === s.fitMap?.view)) &&
    !s.physics?.active &&
    !s.simActive &&
    !s.sim &&
    !s.bedPose
  );
}

/** Dispose any Editor extended mounting host visual attached to `s.scene`. */
export function disposeEditorHost(s: State) {
  if (!s.editorHost) return;
  s.scene.remove(s.editorHost.visual.group);
  s.editorHost.visual.dispose();
  s.editorHost = null;
}

/** Sync visibility, section clipping, explode offset, cutaway hiding, and PartDisplay/Fit-map styles of Editor's extended mounting surface. */
export function syncEditorHost(s: State) {
  if (!s.editorHost) return;
  // Keep underlying CAD cutaways hidden in exact lockstep with `editorHostReplaces` across Stress test, Print bed, Fit map, Explode, and X-ray transitions.
  const wantHardware = !!s.withHardware && editorHostReplaces(s, s.withHardware);
  if (s.editorHost.replaces !== wantHardware) {
    s.editorHost.replaces = wantHardware;
    if (s.withHardware) dress(s, s.withHardware);
  }
  const wantFit = !!s.fitMap && editorHostReplaces(s, s.fitMap.view);
  if (s.editorHost.replacesFit !== wantFit) {
    s.editorHost.replacesFit = wantFit;
    if (s.fitMap) dress(s, s.fitMap.view);
  }
  const showingHardware = wantHardware && s.hardware && s.shown === s.withHardware;
  const showingFit = wantFit && s.fitMapOn && s.shown === s.fitMap?.view;
  let active = (showingHardware || showingFit) && !s.onStage;
  const d = s.display;
  const hostSolids = [...s.editorHost.solids];
  if (active && d?.hiddenIds.size) {
    const userHidden = bodyIndicesFor(d.parts.filter((p) => d.hiddenIds.has(p.id)));
    if (hostSolids.every((idx) => userHidden.has(idx))) active = false;
  }
  s.editorHost.visual.group.visible = active;

  // Follow the host solid's active GPU rigid translation (e.g. Explode or motion pose) so the extended tabletop never detaches from the assembly.
  const firstHost = hostSolids[0];
  const hostMove = firstHost !== undefined && s.shown ? s.shown.xform.matrices[firstHost] : null;
  if (hostMove) {
    s.editorHost.visual.group.position.set(hostMove[3] ?? 0, hostMove[7] ?? 0, hostMove[11] ?? 0);
  } else {
    s.editorHost.visual.group.position.set(0, 0, 0);
  }

  const mat = s.editorHost.visual.slabMesh.material as THREE.MeshStandardMaterial;
  const baseMap = (mat.userData.baseMap as THREE.Texture | undefined) ?? null;
  let highlight = false;
  let ghost = showingFit;
  let tint: string | undefined;
  let dimmed = false;
  if (d) {
    const hiBodies = d.highlight ? bodyIndicesFor(d.parts.filter((p) => matchesPart(p, d.highlight))) : null;
    highlight = !!hiBodies && hostSolids.some((idx) => hiBodies.has(idx));
    if (!showingFit) {
      const ghostBodies = d.ghostIds?.size ? bodyIndicesFor(d.parts.filter((p) => d.ghostIds!.has(p.id))) : null;
      ghost = !highlight && !!ghostBodies && hostSolids.some((idx) => ghostBodies.has(idx));
      if (!ghost && d.readinessColors?.size) {
        for (const p of d.parts) {
          const hex = d.readinessColors.get(p.id);
          if (!hex) continue;
          const pBodies = bodyIndicesFor([p]);
          if (hostSolids.some((idx) => pBodies.has(idx))) {
            tint = hex;
            break;
          }
        }
      }
    }
    dimmed = !showingFit && !!hiBodies && hiBodies.size > 0 && !highlight && !ghost;
  }

  const nextMap = ghost || tint ? null : baseMap;
  const nextTransparent = ghost;
  const nextSide = s.section.on ? THREE.DoubleSide : THREE.FrontSide;
  let recompile = false;
  if (mat.map !== nextMap) {
    mat.map = nextMap;
    recompile = true;
  }
  if (mat.transparent !== nextTransparent) {
    mat.transparent = nextTransparent;
    recompile = true;
  }
  if (mat.side !== nextSide) {
    mat.side = nextSide;
    recompile = true;
  }
  mat.opacity = ghost ? (showingFit ? 0.22 : 0.14) : 1;
  mat.depthWrite = !ghost;
  mat.color.set(ghost ? 0x6b7280 : tint ? tint : dimmed ? 0x6f7480 : 0xffffff);
  if (highlight) {
    mat.emissive.copy(token("--select", "#b08cff"));
    mat.emissiveIntensity = 0.38;
  } else {
    mat.emissive.setHex(0x000000);
    mat.emissiveIntensity = 0;
  }
  mat.clippingPlanes = s.section.on ? [s.section.clip] : [];
  if (recompile) mat.needsUpdate = true;
}

/** Resolve `State.display` (plus Try it's or Editor's replaced host/flex solids) into per-body sets for `v`. */
export function resolveVisuals(s: State, v: View): ResolvedVisuals | null {
  const physHidden = s.physics?.active && s.physics.replacedSolids?.size ? s.physics.replacedSolids : null;
  const hostHidden = editorHostReplaces(s, v) ? s.editorHost!.solids : null;
  const d: PartDisplay | null | undefined = s.display;
  if (!d && !physHidden && !hostHidden) return null;
  const isFitMap = s.fitMap?.view === v;
  // On its way back it is glass still, until none of it is left.
  const hides = d && !isFitMap && (d.xray || s.inside.uniform.value > 0) ? hidesIn(s, v) : null;
  const hasAny =
    !!physHidden ||
    !!hostHidden ||
    (!!d && (d.hiddenIds.size > 0 || !!d.highlight || (!isFitMap && (!!d.readinessColors?.size || !!d.ghostIds?.size)) || !!hides));
  if (!hasAny) return null;
  const hidden = d?.hiddenIds.size ? bodyIndicesFor(d.parts.filter((p) => d.hiddenIds.has(p.id))) : new Set<number>();
  if (physHidden) for (const idx of physHidden) hidden.add(idx);
  if (hostHidden) for (const idx of hostHidden) hidden.add(idx);
  const highlight = d?.highlight ? bodyIndicesFor(d.parts.filter((p) => matchesPart(p, d.highlight))) : new Set<number>();
  const ghosts = d && !isFitMap && d.ghostIds?.size ? bodyIndicesFor(d.parts.filter((p) => d.ghostIds!.has(p.id))) : new Set<number>();
  const glass = d && hides ? holding(hides, bodyIndicesFor(d.parts.filter((p) => p.kind !== "bought"))) : new Set<number>();
  let colors: Map<number, string> | null = null;
  if (d && !isFitMap && d.readinessColors?.size) {
    colors = new Map();
    for (const p of d.parts) {
      const hex = d.readinessColors.get(p.id);
      if (!hex) continue;
      for (const b of bodyIndicesFor([p])) colors.set(b, hex);
    }
  }
  return { hidden, highlight, colors, ghosts, glass };
}

function materialOf(s: State, style: BodyStyle, xform: BodyXform): THREE.Material {
  const { look, tint, ghost, glass, highlight, dimmed } = style;
  const alpha = ghost ? 0.14 : (look?.alpha ?? 1);
  const translucent = alpha < 1;
  const useTint = ghost || !!tint;
  const params = {
    vertexColors: !useTint,
    // Cull back faces on uncut translucent shells to avoid double-alpha interior banding; restore both sides under section cuts so cut walls remain visible.
    side: translucent && !s.section.on ? THREE.FrontSide : THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
    clippingPlanes: s.section.on ? [s.section.clip] : [],
    ...(translucent ? { transparent: true, opacity: alpha, depthWrite: false } : glass ? { transparent: true, depthWrite: false } : {}),
    ...(ghost ? { color: new THREE.Color(0x6b7280) } : tint ? { color: new THREE.Color(tint) } : dimmed ? { color: new THREE.Color(0x6f7480) } : {}),
    ...(highlight ? { emissive: token("--select", "#b08cff"), emissiveIntensity: 0.38 } : {}),
  };
  const clear = (shader: THREE.WebGLProgramParametersWithUniforms) => glass && shadeGlass(shader, s.inside);
  const kind = (name: string) => () => (glass ? `${name}-glass` : name);
  if (s.finishes && !ghost && !tint) {
    const phys = new THREE.MeshPhysicalMaterial({ ...params, ...FINISHES[look?.finish ?? "satin"] });
    if (!translucent) {
      phys.onBeforeCompile = (shader) => {
        injectBodyXform(shader, xform, true);
        shadeFinishCrease(shader);
        clear(shader);
      };
      phys.customProgramCacheKey = kind("cad-finish-crease");
    } else {
      phys.onBeforeCompile = (shader) => injectBodyXform(shader, xform, true);
      phys.customProgramCacheKey = () => "cad-finish-clear";
    }
    return phys;
  }
  const flat = new THREE.MeshStandardMaterial({ ...params, ...PLASTIC });
  if (!useTint) {
    flat.onBeforeCompile = (shader) => {
      injectBodyXform(shader, xform, true);
      shadeDefault(shader);
      clear(shader);
    };
    flat.customProgramCacheKey = kind("cad-default");
  } else {
    flat.onBeforeCompile = (shader) => {
      injectBodyXform(shader, xform, true);
      clear(shader);
    };
    flat.customProgramCacheKey = kind("cad-tint");
  }
  return flat;
}

/** The pass ahead of the glass, which leaves its nearest surface alone to be drawn. */
function nearestOf(s: State, xform: BodyXform): THREE.Material {
  const m = nearestOnly({ side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, clippingPlanes: s.section.on ? [s.section.clip] : [] });
  m.onBeforeCompile = (shader) => injectBodyXform(shader, xform, false);
  m.customProgramCacheKey = () => "cad-nearest";
  return m;
}

/** The body each vertex of a view's mesh is of, -1 for none: kept with its geometry. */
export function vertexBodiesOf(v: View): Int32Array {
  const g = v.mesh.geometry;
  let cached = g.userData.vertexBody as Int32Array | undefined;
  if (cached) return cached;
  const pos = g.getAttribute("position") as THREE.BufferAttribute;
  const index = g.getIndex()!.array;
  cached = new Int32Array(pos.count).fill(-1);
  for (const grp of v.groups) for (let i = grp.start; i < grp.start + grp.count; i++) cached[index[i]!] = grp.body;
  g.userData.vertexBody = cached;
  return cached;
}

/** The edges drawn: of what is not hidden, and in a place, where a part has none, of its glass alone. */
function syncEdges(s: State, v: View, visuals: ResolvedVisuals | null) {
  const hidden = visuals?.hidden ?? NONE;
  const glass = visuals?.glass ?? NONE;
  const raw = v.chains.lines;
  const curIdx = v.edges.geometry.getIndex();
  const all = edged(s);
  const drawn = (body: number) => !hidden.has(body) && (all || glass.has(body));
  if ((hidden.size > 0 || !all) && raw.length > 0) {
    const vb = vertexBodiesOf(v);
    const kept = new Uint32Array(raw.length);
    let out = 0;
    for (let i = 0; i < raw.length; i += 2) {
      const a = raw[i]!;
      const b = raw[i + 1]!;
      if (drawn(vb[a]!) && drawn(vb[b]!)) {
        kept[out++] = a;
        kept[out++] = b;
      }
    }
    v.edges.geometry.setIndex(new THREE.BufferAttribute(out === kept.length ? kept : kept.slice(0, out), 1));
  } else if (curIdx?.array !== raw) {
    v.edges.geometry.setIndex(new THREE.BufferAttribute(raw, 1));
  }
  if (v === s.shown) v.edges.visible = all || glass.size > 0;
  inkEdges(s, v);
}

const INK = 0x08090b;
/** The edges of glass on the dark page, where dark glass in dark ink would be nothing at all. */
const LIGHT_INK = new THREE.Color(0xa9b3c2);

/** The ink of the edges as the glass comes and goes: where they are the glass's alone they do so with it. */
function inkEdges(s: State, v: View) {
  const m = v.edges.material as THREE.LineBasicMaterial;
  const there = s.inside.uniform.value;
  m.opacity = edged(s) ? 0.6 : 0.6 * there;
  m.color.set(INK).lerp(LIGHT_INK, s.physics?.setting ? 0 : there);
}

export function disposeMaterial(material: THREE.Material | THREE.Material[] | undefined) {
  if (!material) return;
  if (Array.isArray(material)) {
    for (const m of material) m.dispose();
  } else {
    material.dispose();
  }
}

export function disposeObject(o: THREE.Object3D) {
  const item = o as { geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[] };
  item.geometry?.dispose();
  disposeMaterial(item.material);
}

/** Assign materials per look and active part display overrides, disposing previous materials. */
export function dress(s: State, v: View) {
  const geometry = v.mesh.geometry;
  const visuals = resolveVisuals(s, v);
  const hasHighlight = !!visuals && visuals.highlight.size > 0;
  const hasOverrides = !!visuals && (visuals.hidden.size > 0 || hasHighlight || !!visuals.colors?.size || visuals.ghosts.size > 0 || visuals.glass.size > 0);
  const styleOf = (body: number): BodyStyle => {
    const look = v.looks?.[body] ?? null;
    if (!visuals) return { look };
    const highlight = visuals.highlight.has(body);
    // Let active hover/focus highlight override availability-filter ghosting so hovered parts stay clearly visible in 3D.
    const ghost = visuals.ghosts.has(body) && !highlight;
    const tint = !ghost ? visuals.colors?.get(body) : undefined;
    const glass = visuals.glass.has(body) && !ghost;
    const dimmed = hasHighlight && !highlight && !ghost;
    return { look, ...(tint ? { tint } : {}), ...(ghost ? { ghost } : {}), ...(glass ? { glass } : {}), ...(highlight ? { highlight } : {}), ...(dimmed ? { dimmed } : {}) };
  };
  const keyOf = (st: BodyStyle) =>
    `${(st.look?.alpha ?? 1) < 1 ? st.look!.alpha : ""}/${s.finishes && !st.ghost && !st.tint ? (st.look?.finish ?? "") : ""}/${st.tint ?? ""}/${st.ghost ? 1 : 0}/${st.glass ? 1 : 0}/${st.highlight ? 1 : 0}/${st.dimmed ? 1 : 0}`;

  geometry.clearGroups();
  const glass = visuals?.glass ?? NONE;
  syncEdges(s, v, visuals);
  markGlass(v.xform.glass, glass);
  // Over what lies on the floor and the contact darkness there, which its depth would hide; and its edges after it, so those on its far side are hidden.
  v.mesh.renderOrder = glass.size ? 2 : 0;
  v.edges.renderOrder = glass.size ? 3 : 0;

  if (!v.looks && !hasOverrides) {
    geometry.setDrawRange(0, Infinity);
    disposeMaterial(v.mesh.material);
    v.mesh.material = materialOf(s, { look: null }, v.xform);
    return;
  }

  const keyToIndex = new Map<string, number>();
  const bodyToIndex = new Map<number, number>();
  const styles: BodyStyle[] = [];
  let lastBody = Number.NaN;
  let lastMat = -1;
  const matIndex = (body: number) => {
    if (body === lastBody) return lastMat;
    let idx = bodyToIndex.get(body);
    if (idx === undefined) {
      const st = styleOf(body);
      const k = keyOf(st);
      idx = keyToIndex.get(k);
      if (idx === undefined) {
        idx = styles.push(st) - 1;
        keyToIndex.set(k, idx);
      }
      bodyToIndex.set(body, idx);
    }
    lastBody = body;
    lastMat = idx;
    return idx;
  };

  let runStart = -1;
  let runCount = 0;
  let current = -1;
  /** The glass is drawn after the rest, its depth first and then its color: groups of one mesh are drawn as they come. */
  const clear: Array<[start: number, count: number, style: number]> = [];
  const flush = () => {
    if (current >= 0 && runCount > 0) styles[current]!.glass ? clear.push([runStart, runCount, current]) : geometry.addGroup(runStart, runCount, current);
    runStart = -1;
    runCount = 0;
    current = -1;
  };
  for (const g of v.groups) {
    if (visuals?.hidden.has(g.body)) {
      flush();
      continue;
    }
    const m = matIndex(g.body);
    if (m === current && runStart + runCount === g.start) {
      runCount += g.count;
    } else {
      flush();
      runStart = g.start;
      runCount = g.count;
      current = m;
    }
  }
  flush();
  for (const [start, count] of clear) geometry.addGroup(start, count, styles.length);
  for (const run of clear) geometry.addGroup(...run);

  disposeMaterial(v.mesh.material);
  if (geometry.groups.length === 0) {
    geometry.setDrawRange(0, 0);
    v.mesh.material = materialOf(s, { look: null }, v.xform);
    return;
  }
  geometry.setDrawRange(0, Infinity);
  if (styles.length === 1 && !visuals?.hidden.size && !clear.length) {
    geometry.clearGroups();
    v.mesh.material = materialOf(s, styles[0]!, v.xform);
  } else {
    v.mesh.material = [...styles.map((st) => materialOf(s, st, v.xform)), ...(clear.length ? [nearestOf(s, v.xform)] : [])];
  }
}

/** Build the per-body GPU rigid-transform table and local bounding boxes once per loaded View. */
function createBodyXform(geometry: THREE.BufferGeometry, edgesGeometry: THREE.BufferGeometry, groups: FaceGroup[]): BodyXform {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const arr = pos.array as Float32Array;
  const index = geometry.getIndex()!.array;
  let vb = geometry.userData.vertexBody as Int32Array | undefined;
  if (!vb) {
    vb = new Int32Array(pos.count).fill(-1);
    for (const grp of groups) for (let i = grp.start; i < grp.start + grp.count; i++) vb[index[i]!] = grp.body;
    geometry.userData.vertexBody = vb;
  }
  const bodyAttr = new THREE.BufferAttribute(Float32Array.from(vb), 1);
  geometry.setAttribute("aBody", bodyAttr);
  edgesGeometry.setAttribute("aBody", bodyAttr);

  let maxBody = -1;
  const bodyGroups = new Map<number, FaceGroup[]>();
  for (const g of groups) {
    if (g.body > maxBody) maxBody = g.body;
    const list = bodyGroups.get(g.body);
    if (list) list.push(g);
    else bodyGroups.set(g.body, [g]);
  }
  const bodyCount = Math.max(1, maxBody + 1);
  const localBoxes: Array<Aabb | null> = Array.from({ length: bodyCount }, () => null);
  for (let i = 0; i < pos.count; i++) {
    const b = vb[i]!;
    if (b < 0 || b >= bodyCount) continue;
    const x = arr[i * 3]!;
    const y = arr[i * 3 + 1]!;
    const z = arr[i * 3 + 2]!;
    const box = localBoxes[b];
    if (!box) {
      localBoxes[b] = [x, y, z, x, y, z];
    } else {
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (z < box[2]) box[2] = z;
      if (x > box[3]) box[3] = x;
      if (y > box[4]) box[4] = y;
      if (z > box[5]) box[5] = z;
    }
  }
  const worldBoxes: Array<Aabb | null> = localBoxes.map((b) => (b ? [b[0], b[1], b[2], b[3], b[4], b[5]] : null));
  const data = new Float32Array(bodyCount * 12);
  for (let b = 0; b < bodyCount; b++) {
    const o = b * 12;
    data[o] = 1;
    data[o + 5] = 1;
    data[o + 10] = 1;
  }
  const texture = new THREE.DataTexture(data, 3, bodyCount, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  const uniforms = { uBodyXform: { value: texture }, uBodyXformOn: { value: 0 } };
  const matrices = Array.from({ length: bodyCount }, () => null as readonly number[] | null);
  const syncBox = (geom: THREE.BufferGeometry) => {
    if (!geom.boundingBox) geom.boundingBox = new THREE.Box3();
    geom.boundingBox.makeEmpty();
    for (const wb of worldBoxes) {
      if (!wb) continue;
      if (wb[0] < geom.boundingBox.min.x) geom.boundingBox.min.x = wb[0];
      if (wb[1] < geom.boundingBox.min.y) geom.boundingBox.min.y = wb[1];
      if (wb[2] < geom.boundingBox.min.z) geom.boundingBox.min.z = wb[2];
      if (wb[3] > geom.boundingBox.max.x) geom.boundingBox.max.x = wb[3];
      if (wb[4] > geom.boundingBox.max.y) geom.boundingBox.max.y = wb[4];
      if (wb[5] > geom.boundingBox.max.z) geom.boundingBox.max.z = wb[5];
    }
  };
  const syncSphere = (geom: THREE.BufferGeometry) => {
    syncBox(geom);
    if (!geom.boundingSphere) geom.boundingSphere = new THREE.Sphere();
    if (geom.boundingBox!.isEmpty()) geom.boundingSphere.makeEmpty();
    else geom.boundingBox!.getBoundingSphere(geom.boundingSphere);
  };
  // Compute transformed bounds in O(bodies) so Box3.setFromObject and callers calling computeBoundingBox see GPU-posed bounds.
  for (const geom of [geometry, edgesGeometry]) {
    geom.computeBoundingBox = () => syncBox(geom);
    geom.computeBoundingSphere = () => syncSphere(geom);
    syncSphere(geom);
  }
  return { bodyCount, matrices, localBoxes, worldBoxes, bodyGroups, data, texture, uniforms, glass: glassTable(bodyCount), active: false };
}

/** Add a mesh and its feature lines to the scene, hidden until showView selects it. */
export function buildView(s: State, geometry: THREE.BufferGeometry, groups: FaceGroup[], chains: Lines, build: string, looks?: Array<Look | null>): View {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
  s.scene.add(mesh);
  const lines = featureLines(geometry, chains);
  const xform = createBodyXform(geometry, lines.lines, groups);
  // Shadow-map depth material uses the exact same GPU body transform so moving MuJoCo solids cast accurate real-time shadows.
  const depthMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depthMat.onBeforeCompile = (shader) => {
    shadeGlassShadow(shader, xform.glass, s.inside);
    injectBodyXform(shader, xform, false);
  };
  depthMat.customProgramCacheKey = () => "cad-depth-xform";
  mesh.customDepthMaterial = depthMat;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  const edgeMat = new THREE.LineBasicMaterial({ transparent: true, clippingPlanes: s.section.on ? [s.section.clip] : [] });
  edgeMat.onBeforeCompile = (shader) => injectBodyXform(shader, xform, false);
  edgeMat.customProgramCacheKey = () => "cad-edge-xform";
  const edges = new THREE.LineSegments(lines.lines, edgeMat);
  s.scene.add(edges);
  mesh.visible = edges.visible = false;
  const restCenters = groups.map((g): V3 => [g.center[0], g.center[1], g.center[2]]);
  const view: View = { mesh, edges, groups, restCenters, edgeInfo: { segmentEdge: lines.segmentEdge, edge: lines.edge }, build, chains, xform, ...(looks?.some(Boolean) ? { looks } : {}) };
  dress(s, view);
  s.views.add(view);
  return view;
}

/** Remove all views except optional `keep` from the scene and reset view pointers. */
export function dropViews(s: State, keep?: View) {
  disposePhysicsScene(s);
  disposeSimRender(s);
  disposeEditorHost(s);
  for (const v of s.views) if (v !== keep) dropView(s, v);
  s.shown = null;
  s.main = null;
  s.withHardware = null;
  s.fitMap = null;
  s.printedPose = null;
  s.explode = null;
  s.poses = null;
  s.values = null;
}

/** Remove one view from the scene and dispose its resources. */
export function dropView(s: State, v: View) {
  if (s.editorHost && v === s.fitMap?.view) s.editorHost.replacesFit = false;
  if (v.mesh.customDepthMaterial) v.mesh.customDepthMaterial.dispose();
  for (const o of [v.mesh, v.edges]) {
    s.scene.remove(o);
    disposeObject(o);
  }
  v.xform.texture.dispose();
  v.xform.glass.dispose();
  s.views.delete(v);
  s.redraw();
}

export function derivedViews(s: State): View[] {
  return [s.withHardware].filter((v): v is View => !!v);
}

/** Register a fetched derived view, repainting it if it predates the latest recolor. */
export function adopt(s: State, d: DerivedMesh): View {
  const v = buildView(s, d.geometry, d.groups, d.edges, d.build, d.looks);
  if (s.recolor && d.build === s.recolor.from && s.build) {
    repaint(s, v, s.recolor.colors);
    v.build = s.build;
  }
  return v;
}

/** Map colors between two identically structured face-group lists, or null if structure/mapping diverged. */
export function recoloring(before: FaceGroup[], after: FaceGroup[]): Recolor | null {
  if (before.length !== after.length) return null;
  const moved: Recolor = new Map();
  for (let i = 0; i < before.length; i++) {
    const [a, b] = [before[i], after[i]];
    if (a.faceId !== b.faceId || (moved.has(a.color) && moved.get(a.color) !== b.color)) return null;
    moved.set(a.color, b.color);
  }
  return moved;
}

export function repaint(s: State, v: View, colors: Recolor) {
  repaintMesh(v.mesh.geometry, v.groups, colors);
  s.redraw();
}

function repaintMesh(geometry: THREE.BufferGeometry, groups: FaceGroup[], colors: Recolor) {
  const index = geometry.getIndex()!.array;
  const attr = geometry.getAttribute("color") as THREE.BufferAttribute;
  let base = geometry.userData.baseColors as Float32Array | null;
  if (!base) {
    base = new Float32Array(attr.count * 3);
    for (let i = 0; i < attr.count; i++) base.set(colorLight(null), i * 3);
  }
  for (const g of groups) {
    const to = colors.has(g.color) ? colors.get(g.color) : g.color;
    if (to === g.color) continue;
    g.color = to;
    const rgb = colorLight(to ?? null);
    for (let i = g.start; i < g.start + g.count; i++) base.set(rgb, index[i] * 3);
  }
  geometry.userData.baseColors = base;
  (attr.array as Float32Array).set(base);
  attr.needsUpdate = true;
}

/** Whether the part's edges are drawn in ink: not on what is shown as the thing itself, by its finish or in a place. */
const edged = (s: State) => !s.finishes && !s.physics?.setting;

/** Show only `v` among the scene's views and make it the active picking target. */
export function showView(s: State, v: View) {
  for (const other of s.views) {
    if (other !== v) {
      other.mesh.visible = false;
      other.edges.visible = false;
    }
  }
  v.mesh.visible = true;
  s.shown = v;
  syncEdges(s, v, resolveVisuals(s, v));
  syncEditorHost(s);
  s.redraw();
}

/** Snap damped OrbitControls immediately to rest. */
export function land(controls: OrbitControls) {
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = true;
}

const GRID_VERT = `
varying vec2 vLocal;
void main() {
  vLocal = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const GRID_FRAG = `
uniform float uSize;
uniform float uStep;
uniform vec3 uMinor;
uniform vec3 uMajor;
varying vec2 vLocal;

float gridLine(vec2 p, float stepSize) {
  vec2 coord = p / stepSize;
  vec2 fw = max(fwidth(coord), vec2(1e-4));
  vec2 d = abs(fract(coord - 0.5) - 0.5) / fw;
  // Fade lines smoothly as their cell pitch drops below a pixel to prevent grazing-angle Moire.
  vec2 aa = (1.0 - min(d, 1.0)) * (1.0 - smoothstep(0.25, 1.5, fw));
  return max(aa.x, aa.y);
}

void main() {
  float minor = gridLine(vLocal, uStep);
  float major = gridLine(vLocal, uStep * 5.0);
  float dist = length(vLocal) / (uSize * 0.5);
  float fade = 1.0 - smoothstep(0.16, 0.98, dist);
  float alpha = max(minor * 0.18, major * 0.28) * fade;
  if (alpha < 0.002) discard;
  vec3 col = mix(uMinor, uMajor, major);
  gl_FragColor = vec4(col, alpha);
  #include <colorspace_fragment>
}
`;

export function studioBackdrop(): THREE.Texture | THREE.Color {
  const base = token("--viewport", "#15171b");
  if (typeof document === "undefined") return base;
  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return base;
  // Strictly neutral graphite radial vignette so filament colors stay free of cast.
  const grad = ctx.createRadialGradient(size * 0.5, size * 0.45, 0, size * 0.5, size * 0.5, size * 0.72);
  grad.addColorStop(0, "#1a1d24");
  grad.addColorStop(0.55, "#15171b");
  grad.addColorStop(1, "#101216");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  // SRGBColorSpace tells WebGLBackground to skip tone mapping on the backdrop gradient.
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}

export function floorGrid(size: number): THREE.Mesh {
  const minor = token("--grid-minor", "#1d2026").multiplyScalar(8);
  const major = token("--grid-major", "#2a2e36").multiplyScalar(8).lerp(token("--accent", "#57b6f5"), 0.12);
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uSize: { value: size },
      uStep: { value: GRID_CELL },
      uMinor: { value: minor },
      uMajor: { value: major },
    },
    vertexShader: GRID_VERT,
    fragmentShader: GRID_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
    // Push past mesh polygonOffset (1, 1) so bottom faces resting on z = min.z stay cleanly in front from below.
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  const grid = new THREE.Mesh(new THREE.PlaneGeometry(size, size), material);
  grid.renderOrder = -1;
  grid.userData.size = size;
  return grid;
}

export function placeGrid(s: State, geometry: THREE.BufferGeometry) {
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox!;
  const snap = (v: number) => Math.round(v / GRID_CELL) * GRID_CELL;
  const span = Math.max(max.x - min.x, max.y - min.y);
  const size = Math.max(GRID_MIN, Math.ceil((span * 2.2) / (2 * GRID_CELL)) * 2 * GRID_CELL);
  if (s.grid.userData.size !== size) {
    s.scene.remove(s.grid);
    disposeObject(s.grid);
    s.grid = floorGrid(size);
    s.scene.add(s.grid);
  }
  s.grid.position.set(snap((min.x + max.x) / 2), snap((min.y + max.y) / 2), min.z);
  s.redraw();
}

export function frame(s: State, mesh: THREE.Mesh, dir: [number, number, number]) {
  const g = mesh.geometry;
  if (!g.boundingSphere) g.computeBoundingSphere();
  if (!g.boundingBox) g.computeBoundingBox();
  const box = g.boundingBox!;
  frameSphere(s, g.boundingSphere!, dir, (box.max.z - box.min.z) / 2);
  if (s.fitted && (mesh === s.withHardware?.mesh || mesh === s.fitMap?.view.mesh)) s.fitted.hardware = true;
}

/** How much of the view what is framed by its corners takes, across and up: the rest is for what lies over the stage. */
const FILLED = 0.86;

/** Frame a box, of a scene shown in the part's place or one thing in it: by its corners, as the sphere round a row of plates, which is wide and flat, leaves half the view empty. */
export function frameBox(s: State, box: THREE.Box3, dir: V3) {
  const { up, across } = fieldOf(s);
  const toward = new THREE.Vector3(...dir).normalize();
  const eye = new THREE.Matrix4().lookAt(toward, new THREE.Vector3(), s.camera.up);
  const [right, above] = [new THREE.Vector3(), new THREE.Vector3()];
  eye.extractBasis(right, above, new THREE.Vector3());
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const corner = new THREE.Vector3();
  // What the stage has over its top and its foot is kept clear of, by standing further off and looking lower or higher.
  const [over, under] = s.covered.map((px) => Math.min(0.3, px / Math.max(1, s.renderer.domElement.clientHeight))) as [number, number];
  let distance = 0;
  for (const x of [box.min.x, box.max.x])
    for (const y of [box.min.y, box.max.y])
      for (const z of [box.min.z, box.max.z]) {
        corner.set(x, y, z).sub(sphere.center);
        // Without perspective what is near is no larger, and needs no room of its own.
        distance = Math.max(distance, (s.ortho ? 0 : corner.dot(toward)) + Math.max(Math.abs(corner.dot(right)) / Math.tan(across / 2), Math.abs(corner.dot(above)) / Math.tan(up / 2) / (1 - over - under)) / FILLED);
      }
  lookFrom(s, sphere.center.clone().addScaledVector(above, (over - under) * distance * Math.tan(up / 2)), dir, distance, { sphere, halfH: 0, box: box.clone() });
}

/** Which way the view looks from, from what it turns about. */
export function lookedFrom(s: State): V3 {
  const dir = activeCamera(s).position.clone().sub(s.controls.target);
  return dir.lengthSq() > 1e-6 ? [dir.x, dir.y, dir.z] : STANDARD.iso;
}

/** Frame the drawings in view when no part is built, or a default 100 mm area around the origin when blank. */
export function frameInk(s: State, dir: [number, number, number]) {
  const box = new THREE.Box3();
  const pt = new THREE.Vector3();
  for (const d of s.ink.strokes.values()) {
    for (const p of d.stroke.points) box.expandByPoint(pt.set(...p).applyMatrix4(d.object.matrix));
  }
  for (const l of s.ink.labels) box.expandByPoint(pt.set(...l.now));
  if (box.isEmpty()) {
    frameSphere(s, new THREE.Sphere(new THREE.Vector3(0, 0, 0), 50), dir, 25);
    return;
  }
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  sphere.radius = Math.max(25, sphere.radius);
  frameSphere(s, sphere, dir, (box.max.z - box.min.z) / 2);
}

/** Sync `s.orthoCamera` frustum and position from `s.camera` so switching projection preserves framing. */
export function syncOrthoCamera(s: State, distance?: number) {
  const o = s.orthoCamera;
  if (!o) return;
  const dist = Math.max(0.1, distance ?? s.camera.position.distanceTo(s.controls.target));
  const aspect = Number.isFinite(s.camera.aspect) && s.camera.aspect > 0 ? s.camera.aspect : 1.5;
  const halfH = dist * Math.tan((s.camera.fov * Math.PI) / 360);
  o.left = -halfH * aspect;
  o.right = halfH * aspect;
  o.top = halfH;
  o.bottom = -halfH;
  o.near = -dist * 20;
  o.far = dist * 100;
  o.zoom = 1;
  o.position.copy(s.camera.position);
  o.up.copy(s.camera.up);
  o.updateProjectionMatrix();
}

/** How wide the view opens, up and across, in radians. */
function fieldOf(s: State): { up: number; across: number; aspect: number } {
  const up = (s.camera.fov * Math.PI) / 180;
  const aspect = Number.isFinite(s.camera.aspect) && s.camera.aspect > 0 ? s.camera.aspect : 1.5;
  return { up, across: 2 * Math.atan(Math.tan(up / 2) * aspect), aspect };
}

function frameSphere(s: State, bs: THREE.Sphere, dir: [number, number, number], halfH = 0) {
  const { up, across, aspect } = fieldOf(s);
  const fitSphere = (bs.radius * (aspect < 1 ? 1.18 : 1.3)) / Math.sin(Math.min(up, across) / 2);
  const fitTall = halfH > 0 ? (halfH / Math.tan(up / 2)) * 1.48 + bs.radius * 0.55 : 0;
  lookFrom(s, bs.center, dir, Math.max(fitSphere, fitTall), { sphere: bs.clone(), halfH });
}

/** Stand `distance` off `target` on its `dir` side, and keep what was fitted there for a view of another size (`refit`). */
function lookFrom(s: State, target: THREE.Vector3, dir: V3, distance: number, fitted: Pick<NonNullable<State["fitted"]>, "sphere" | "halfH" | "box">) {
  const d = new THREE.Vector3(...dir).normalize();
  s.flight = null;
  // What is left of a glide ends where the view was, not where it goes.
  land(s.controls);
  s.controls.target.copy(target);
  s.camera.position.copy(target).addScaledVector(d, distance);
  s.camera.near = Math.max(0.01, distance / 1000);
  s.camera.far = distance * 100;
  s.camera.updateProjectionMatrix();
  syncOrthoCamera(s, distance);
  land(s.controls);
  const cam = activeCamera(s);
  s.fitted = { ...fitted, dir, at: cam.position.clone(), target: s.controls.target.clone() };
  s.redraw();
}

export function cutOff(s: State, mesh: THREE.Mesh) {
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
  const { min, max } = mesh.geometry.boundingBox!;
  mesh.updateMatrixWorld();
  const cam = activeCamera(s);
  cam.updateMatrixWorld();
  const corner = new THREE.Vector3();
  for (const x of [min.x, max.x])
    for (const y of [min.y, max.y])
      for (const z of [min.z, max.z]) {
        corner.set(x, y, z).applyMatrix4(mesh.matrixWorld).project(cam);
        if (Math.abs(corner.x) > 1 || Math.abs(corner.y) > 1 || Math.abs(corner.z) > 1) return true;
      }
  return false;
}

/** Whether a part is a third or less across of what the view was fitted to: a typo's 5000 mm put back to 50 is a speck in it. */
export const dwarfed = (s: State, bs: THREE.Sphere) => !!s.fitted && bs.radius * 3 <= s.fitted.sphere.radius;

export function untouched(s: State) {
  const f = s.fitted;
  const cam = activeCamera(s);
  return !!f && cam.position.distanceTo(f.at) + s.controls.target.distanceTo(f.target) <= GLIDE_REST * f.at.distanceTo(f.target);
}

export function refit(s: State) {
  const f = s.fitted;
  if (!f || !untouched(s)) return;
  if (f.box) frameBox(s, f.box, f.dir);
  else frameSphere(s, f.sphere, f.dir, f.halfH);
  if (s.fitted && f.hardware) s.fitted.hardware = true;
}

/** Paint drawing labels onto a canvas copy as shown on screen. */
export function labeled(s: State, source: HTMLCanvasElement, into = Object.assign(document.createElement("canvas"), { width: source.width, height: source.height })): HTMLCanvasElement {
  const ctx = into.getContext("2d");
  if (!ctx) return source;
  ctx.drawImage(source, 0, 0);
  paintLabels(ctx, s.ink.labels, activeCamera(s), source.width / Math.max(1, source.clientWidth || source.width));
  return into;
}

/** Downscale the rendered canvas to a PNG data URL with drawing labels and stroke numbers baked in. */
export function downscale(source: HTMLCanvasElement, maxWidth: number, tags: Array<{ at: THREE.Vector3; text: string; color?: string }>, s: State): string {
  const scale = Math.min(1, maxWidth / source.width);
  const c = document.createElement("canvas");
  c.width = Math.round(source.width * scale);
  c.height = Math.round(source.height * scale);
  const ctx = c.getContext("2d");
  if (!ctx) return source.toDataURL("image/png");
  ctx.drawImage(source, 0, 0, c.width, c.height);
  paintLabels(ctx, s.ink.labels, activeCamera(s), c.width / Math.max(1, source.clientWidth || source.width));
  ctx.font = "600 13px ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const { at, text, color } of tags) {
    if (at.z > 1) continue;
    const x = ((at.x + 1) / 2) * c.width;
    const y = ((1 - at.y) / 2) * c.height - 16;
    ctx.fillStyle = color ?? "#ef4444";
    ctx.beginPath();
    ctx.arc(x, y, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(0, 0, 0, 0.6)";
    ctx.lineWidth = 1.5;
    if (color) ctx.stroke();
    ctx.fillStyle = color ? onInk(color) : "#fff";
    ctx.fillText(text, x, y + 1);
  }
  return c.toDataURL("image/png");
}

export function applySection(s: State, on: boolean) {
  s.section.on = on;
  const clip = on ? [s.section.clip] : [];
  const translucentSide = on ? THREE.DoubleSide : THREE.FrontSide;
  for (const v of s.views) {
    for (const m of [v.mesh.material].flat()) {
      m.clippingPlanes = clip;
      if (m.transparent && m.side !== translucentSide) {
        m.side = translucentSide;
        m.needsUpdate = true;
      }
    }
    for (const m of [v.edges.material].flat()) m.clippingPlanes = clip;
  }
  syncSimSection(s);
  syncEditorHost(s);
  s.redraw();
}

export function applySectionPlane(s: State, plane: SectionPlane) {
  s.section.plane = { axis: plane.axis, offset: plane.offset };
  aimSectionPlane(s.section.clip, s.section.plane);
  s.redraw();
}

export function readSectionState(s: State | null) {
  const plane = s ? s.section.plane : DEFAULT_SECTION;
  const on = s?.section.on ?? false;
  const geometry = s?.shown?.mesh.geometry;
  if (!geometry) return { on, plane, bounds: null };
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox!;
  return { on, plane, bounds: { min: [min.x, min.y, min.z] as V3, max: [max.x, max.y, max.z] as V3 } };
}

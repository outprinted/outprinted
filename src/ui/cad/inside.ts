import * as THREE from "three";
import type { Hides } from "./hides";

/**
 * Seeing what is inside a part: the pieces that hide others (hides.ts) go to glass, and
 * what they hide stays as solid as it is, or an arm behind a wall would be one
 * more film over the wall. Of the glass only the surface nearest the eye is
 * drawn, clear where it faces the eye and its own color round its edges, with
 * its edges in thin lines, so it reads as one thing however much is folded
 * behind it. It comes and goes over a moment, and lets most of the light
 * through to what it stands on.
 */

/** How much of a piece may show, from all round, for it to be inside. */
const SHOWS = 0.2;

/** How much of it one piece has to hide to be what it is in: more than anything beside it, over it or under it can. */
const HOLDS = 0.5;

/** How much of it several have to be round between them, where none holds it alone, for it to be in them: a rod through four blocks. */
const SHUT = 0.8;

/** How much of it another has to hide from where it is looked at, or to be round, to be in the way too. */
const COVERS = 0.3;
const ROUND = 0.2;

/** How much of it is there, looked at square and at its edges. */
const GLASS = { face: 0.13, rim: 0.62, power: 1.7 };

/** Of its shadow, how much goes as it is all glass. */
const LET_THROUGH = 0.75;

/** How long it takes to come or go, ms. */
const FADE_MS = 320;

/** Which of `made`, the pieces that can go to glass, are round another piece, by what they hide of it; all of them where none is, as asked for it is what they hide that is wanted. */
export function holding({ count, seen, by, over, round }: Hides, made: ReadonlySet<number>): Set<number> {
  const out = new Set<number>();
  for (let b = 0; b < count; b++) {
    if (seen[b]! > SHOWS) continue;
    const others = [...made].filter((a) => a !== b).map((a) => ({ a, by: by[a * count + b]!, over: over[a * count + b]!, round: round[a * count + b]! }));
    if (!others.some((o) => o.by > HOLDS) && others.reduce((sum, o) => sum + o.round, 0) < SHUT) continue;
    for (const o of others) if (o.by > HOLDS || o.over >= COVERS || o.round >= ROUND) out.add(o.a);
  }
  return out.size ? out : new Set(made);
}

/** How far it has come, 0 to 1, as its shaders read it, and where it is going. */
export interface Inside {
  uniform: { value: number };
  to: 0 | 1;
  at: number | null;
}

export const outside = (): Inside => ({ uniform: { value: 0 }, to: 0, at: null });

/** One frame of it coming or going; false where it is there already. */
export function fadeInside(i: Inside, now: number): boolean {
  if (i.uniform.value === i.to) return false;
  const step = i.at === null ? 0 : (now - i.at) / FADE_MS;
  i.uniform.value = i.to ? Math.min(1, i.uniform.value + step) : Math.max(0, i.uniform.value - step);
  i.at = i.uniform.value === i.to ? null : now;
  return true;
}

/** A piece's own material as glass, which at nothing of the way is that material. */
export function shadeGlass(shader: THREE.WebGLProgramParametersWithUniforms, inside: Inside): void {
  shader.uniforms.uInside = inside.uniform;
  shader.fragmentShader = shader.fragmentShader
    .replace("#include <common>", "#include <common>\nuniform float uInside;")
    .replace(
      "#include <opaque_fragment>",
      `\tfloat cadRim = pow(1.0 - saturate(abs(dot(geometryNormal, geometryViewDir))), ${GLASS.power.toFixed(2)});
	diffuseColor.a *= mix(1.0, mix(${GLASS.face.toFixed(2)}, ${GLASS.rim.toFixed(2)}, cadRim), smoothstep(0.0, 1.0, uInside));
#include <opaque_fragment>`,
    );
}

/** What lets only the nearest surface be drawn: its depth alone, ahead of its color. */
export const nearestOnly = (params: THREE.MeshBasicMaterialParameters): THREE.MeshBasicMaterial => new THREE.MeshBasicMaterial({ ...params, colorWrite: false, depthWrite: true, transparent: true });

/** Which bodies are glass, a texel each, for the shadow to read. */
export const glassTable = (bodies: number): THREE.DataTexture => new THREE.DataTexture(new Uint8Array(bodies), bodies, 1, THREE.RedFormat, THREE.UnsignedByteType);

export function markGlass(table: THREE.DataTexture, glass: ReadonlySet<number>): void {
  const data = table.image.data as Uint8Array;
  data.forEach((_, b) => (data[b] = glass.has(b) ? 255 : 0));
  table.needsUpdate = true;
}

/** The shadow of glass: a sieve, three places in four let through, which the shadow's own softness makes a faint one. The shader has `aBody` (viewportScene.ts `injectBodyXform`). */
export function shadeGlassShadow(shader: THREE.WebGLProgramParametersWithUniforms, table: THREE.DataTexture, inside: Inside): void {
  shader.uniforms.uInside = inside.uniform;
  shader.uniforms.uGlass = { value: table };
  shader.vertexShader = shader.vertexShader
    .replace("#include <common>", "#include <common>\nuniform sampler2D uGlass;\nvarying float vGlass;")
    .replace("#include <begin_vertex>", "#include <begin_vertex>\nvGlass = aBody < 0.0 ? 0.0 : texelFetch(uGlass, ivec2(int(aBody + 0.5), 0), 0).r;");
  shader.fragmentShader = shader.fragmentShader.replace("#include <common>", "#include <common>\nuniform float uInside;\nvarying float vGlass;").replace(
    "#include <clipping_planes_fragment>",
    `#include <clipping_planes_fragment>
	if (vGlass > 0.5) {
		vec2 cadSieve = mod(floor(gl_FragCoord.xy), 2.0);
		if ((cadSieve.x + 2.0 * cadSieve.y + 0.5) / 4.0 < ${LET_THROUGH.toFixed(2)} * uInside) discard;
	}`,
  );
}

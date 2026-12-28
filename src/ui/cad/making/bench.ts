import * as THREE from "three";
import { block, dice, Kit, pulled, rounded, tile } from "./kit";
import type { Bench } from "./workshop";

/** How wide a strip of the wood is, and how much of the bench one picture of it covers, mm. */
const STRIP = 32;
const WOOD_MM = 512;

/** Strips of oak glued side by side, their grain along x. */
function oak(pen: CanvasRenderingContext2D, side: number): void {
  const roll = dice(23);
  const px = side / WOOD_MM;
  const strip = STRIP * px;
  for (let row = 0; row * strip < side; row++) {
    const y = row * strip;
    // Each strip is glued up of shorter lengths, their ends nowhere in line; the last one runs on past the picture's edge to its start.
    const joints: number[] = [];
    for (let x = roll() * 0.5 * side; x < side - 40 * px; x += (110 + 190 * roll()) * px) joints.push(x);
    const pieces = joints.map((x, i) => [x, i + 1 < joints.length ? joints[i + 1]! : joints[0]! + side] as const);
    for (const [from, to] of pieces) {
      const tone = roll() - 0.5;
      const [r, g, b] = [205 + 34 * tone, 166 + 38 * tone, 116 + 40 * tone].map(Math.round);
      for (const shift of [0, -side]) {
        const [x0, w] = [from + shift, to - from];
        if (x0 > side || x0 + w < 0) continue;
        pen.save();
        pen.beginPath();
        pen.rect(x0, y, w, strip);
        pen.clip();
        pen.fillStyle = `rgb(${r},${g},${b})`;
        pen.fillRect(x0, y, w, strip);
        const grain = dice(Math.round(from * 97 + row * 7919));
        const [sway, slow] = [strip * (0.1 + 0.25 * grain()), 90 + 130 * grain()];
        for (let i = 0; i < 46; i++) {
          const at = y + strip * (grain() * 1.4 - 0.2);
          const dark = grain() < 0.62;
          pen.strokeStyle = dark ? `rgba(124,78,34,${0.05 + 0.13 * grain()})` : `rgba(255,232,190,${0.05 + 0.12 * grain()})`;
          pen.lineWidth = 0.5 + 1.5 * grain();
          pen.beginPath();
          for (let x = 0; x <= w + 12; x += 12) pen.lineTo(x0 + x, at + sway * Math.sin((x + 40 * i * 0.02) / slow));
          pen.stroke();
        }
        for (let i = 0; i < w / 5; i++) {
          pen.fillStyle = `rgba(96,58,24,${0.1 + 0.2 * grain()})`;
          pen.fillRect(x0 + grain() * w, y + grain() * strip, 3 + 9 * grain(), 0.7);
        }
        pen.restore();
        pen.fillStyle = "rgba(92,56,24,0.22)";
        pen.fillRect(x0, y, 0.8, strip);
      }
    }
    pen.fillStyle = "rgba(92,56,24,0.2)";
    pen.fillRect(0, y, side, 0.8);
  }
}

/** Cutting-mat green, its lines drawn where they are looked at from, so they are as fine near as far: every 10 mm, stronger every 50, inside a line round the edge. */
function matCloth(w: number, d: number): THREE.MeshStandardMaterial {
  const cloth = new THREE.MeshStandardMaterial({ color: "#627d75", roughness: 0.82 });
  const inset = Math.min(7, w / 12);
  cloth.onBeforeCompile = (shader) => {
    shader.uniforms.uHalf = { value: new THREE.Vector2(w / 2 - inset, d / 2 - inset) };
    shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\nvarying vec2 vMat;").replace("#include <begin_vertex>", "#include <begin_vertex>\nvMat = position.xy;");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec2 vMat;
uniform vec2 uHalf;
float matHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
float matNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(matHash(i), matHash(i + vec2(1, 0)), f.x), mix(matHash(i + vec2(0, 1)), matHash(i + vec2(1, 1)), f.x), f.y);
}
// How much of the pixel a line of that width covers, a line every 'step'; none where they would run together.
float matLines(vec2 p, float step, float wide) {
  // Along the mat's own side one of them does not change at all.
  vec2 px = max(fwidth(p), vec2(1e-4));
  vec2 off = abs(fract(p / step - 0.5) - 0.5) * step;
  vec2 on = clamp((wide * 0.5 + px * 0.5 - off) / px, 0.0, 1.0) * min(vec2(1.0), wide / px) * (1.0 - smoothstep(0.18, 0.45, px / step));
  return max(on.x, on.y);
}`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
{
  vec2 px = max(fwidth(vMat), vec2(1e-4));
  float mottled = matNoise(vMat * 0.09) * 0.6 + matNoise(vMat * 0.6) * 0.25 + matNoise(vMat * 3.1) * 0.15;
  diffuseColor.rgb *= 0.93 + 0.14 * mottled;
  vec2 past = abs(vMat) - uHalf;
  float inside = step(max(past.x, past.y), 0.0);
  float edge = abs(max(past.x, past.y));
  float width = max(px.x, px.y);
  float rim = clamp((0.45 + width * 0.5 - edge) / width, 0.0, 1.0) * min(1.0, 0.9 / width);
  float ink = max(rim * 0.62, inside * max(matLines(vMat, 50.0, 0.7) * 0.42, matLines(vMat, 10.0, 0.4) * 0.17));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.78, 0.86, 0.82), ink);
}`,
      );
  };
  return cloth;
}

/** The table it all stands on, dark and going off into the dark of the room: without it a machine stands on nothing. */
function tableTop(kit: Kit, reach: number): THREE.Mesh {
  const [rings, sides] = [[0, 0.4, 0.6, 0.78, 0.9, 1], 64] as const;
  const at: number[] = [], colors: number[] = [], index: number[] = [];
  rings.forEach((r, j) => {
    for (let i = 0; i <= sides; i++) {
      const a = (2 * Math.PI * i) / sides;
      at.push(reach * r * Math.cos(a), reach * r * Math.sin(a), 0);
      colors.push(1, 1, 1, 1 - THREE.MathUtils.smoothstep(r, 0.35, 1));
      if (i && j) index.push((j - 1) * (sides + 1) + i - 1, j * (sides + 1) + i - 1, j * (sides + 1) + i, (j - 1) * (sides + 1) + i - 1, j * (sides + 1) + i, (j - 1) * (sides + 1) + i);
    }
  });
  const shape = kit.own(new THREE.BufferGeometry());
  shape.setAttribute("position", new THREE.Float32BufferAttribute(at, 3));
  shape.setAttribute("color", new THREE.Float32BufferAttribute(colors, 4));
  shape.setIndex(index);
  shape.computeVertexNormals();
  const top = new THREE.Mesh(shape, kit.own(new THREE.MeshStandardMaterial({ color: "#25282d", roughness: 0.9, envMapIntensity: 0.4, vertexColors: true, transparent: true, depthWrite: false })));
  top.receiveShadow = true;
  // Under whatever else is seen through, a housing on its way out.
  top.renderOrder = -2;
  return top;
}

/** The bench the part is made on: a slab of oak with a cutting mat let into it, `half` the mat's half-width and half-depth, mm, on a table with room for a machine at its left. */
export function makeBench(half: readonly [number, number] = [225, 150]): Bench {
  const kit = new Kit();
  const object = new THREE.Group();
  const [w, d] = [2 * half[0], 2 * half[1]];
  const small = Math.min(w, d);
  // A small part gets a small bench, not a corner of a large one.
  const [rim, thick] = [THREE.MathUtils.clamp(small * 0.1, 10, 34), THREE.MathUtils.clamp(small * 0.085, 8, 28)];
  const wood = kit.own(new THREE.MeshStandardMaterial({ map: tile(oak, WOOD_MM), roughness: 0.58 }));
  kit.put(object, wood, block(w + 2 * rim, d + 2 * rim, thick, Math.min(1.6, thick / 6)).translate(0, 0, -thick - MAT));
  kit.put(object, kit.own(matCloth(w, d)), pulled(rounded(w, d, Math.min(12, small / 14)), MAT, 0.5).translate(0, 0, -MAT));
  kit.join();
  for (const mesh of object.children as THREE.Mesh[]) mesh.castShadow = false;
  endGrain(object.children[0] as THREE.Mesh, w / 2 + rim);
  const floor = -thick - MAT;
  const table = tableTop(kit, Math.max(1500, 5 * half[0]));
  table.position.z = floor;
  object.add(table);
  kit.shade(object, w + 2 * rim, d + 2 * rim, 40, 0, 0, floor + 0.2, 0.7);
  return { object, mat: [half[0], half[1]], machine: new THREE.Vector3(-half[0] - rim - Math.max(60, 0.2 * w), 0, floor), dispose: () => kit.dispose() };
}

/** The mat's own height over the wood, mm: its top is the bench's z = 0. */
const MAT = 2;

/** The strips' ends show at the bench's sides: each side point takes the wood at the edge above it, drawn down. */
function endGrain(slab: THREE.Mesh, edge: number): void {
  const [p, uv] = [slab.geometry.getAttribute("position"), slab.geometry.getAttribute("uv")];
  for (let i = 0; i < p.count; i++) {
    const side = Math.abs(p.getX(i)) > edge - 0.5;
    if (side) uv.setXY(i, p.getX(i) + p.getZ(i) * 0.4, p.getY(i));
    else if (Math.abs(slab.geometry.getAttribute("normal").getZ(i)) < 0.5) uv.setXY(i, p.getX(i), p.getY(i) + p.getZ(i));
  }
  uv.needsUpdate = true;
}

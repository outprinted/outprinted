import * as THREE from "three";
import type { MountedHost } from "../../cad/host";

/**
 * Shared Three.js geometry builder for an extended stationary mounting host
 * (exact CAD beveled cross-section extruded seamlessly across a full tabletop,
 * plus clean matte steel support legs). Used across Editor (`viewportDerived.ts`),
 * Try it (`places.ts`), and Build it (`play.ts`) so the real desk matches everywhere.
 */

export interface HostVisual {
  group: THREE.Group;
  /** Primary extended tabletop mesh (used for shadows and drop-plumb raycasting). */
  slabMesh: THREE.Mesh;
  dispose: () => void;
}

/** Subtle procedural wood/bamboo grain canvas texture tinted seamlessly around `baseHex`. */
function hostWoodTexture(baseHex: string): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const base = new THREE.Color(baseHex);
  const dark = base.clone().multiplyScalar(0.84);
  const light = base.clone().lerp(new THREE.Color("#f5e8d0"), 0.16);

  ctx.fillStyle = `#${base.getHexString()}`;
  ctx.fillRect(0, 0, size, size);

  // Subtle laminated bamboo / oak planks running along the tabletop span.
  let seed = 4217;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const strips = 16;
  const stripH = size / strips;
  for (let r = 0; r < strips; r++) {
    const y = r * stripH;
    const tone = (rand() - 0.5) * 0.14;
    const col = base.clone();
    if (tone > 0) col.lerp(light, tone * 2);
    else col.lerp(dark, -tone * 2);
    ctx.fillStyle = `#${col.getHexString()}`;
    ctx.fillRect(0, y, size, stripH);

    // Fine grain fibers
    for (let k = 0; k < 18; k++) {
      const fy = y + rand() * stripH;
      ctx.strokeStyle = rand() > 0.5 ? `rgba(80,48,16,${0.04 + rand() * 0.06})` : `rgba(255,240,210,${0.03 + rand() * 0.05})`;
      ctx.lineWidth = 0.6 + rand() * 1.1;
      ctx.beginPath();
      ctx.moveTo(0, fy);
      ctx.bezierCurveTo(size * 0.33, fy + (rand() - 0.5) * 3, size * 0.66, fy + (rand() - 0.5) * 3, size, fy);
      ctx.stroke();
    }
    ctx.fillStyle = "rgba(70,42,16,0.12)";
    ctx.fillRect(0, y, size, 0.9);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Build a watertight extruded tabletop `BufferGeometry` in exact CAD world
 * coordinates (mm) from `profile`, extruded along `host.sAxis` across
 * `[sCenter - widthMm/2, sCenter + widthMm/2]` with clean planar wood UVs.
 */
function buildSlabGeometry(host: MountedHost, profile: ReadonlyArray<[number, number]>, widthMm: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  profile.forEach(([d, z], idx) => {
    if (idx === 0) shape.moveTo(d, z);
    else shape.lineTo(d, z);
  });
  shape.closePath();

  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: widthMm,
    bevelEnabled: false,
    steps: 1,
    curveSegments: 1,
  });

  // ExtrudeGeometry puts 2D shape in (X=d, Y=z) and extrudes along +Z in [0, widthMm].
  // Map each vertex cleanly into exact CAD world coordinates `(x, y, z)`:
  const sStart = 0.5 * (host.sMin + host.sMax) - widthMm / 2;
  const pos = geom.getAttribute("position") as THREE.BufferAttribute;
  const uv = geom.getAttribute("uv") as THREE.BufferAttribute;
  const UV_SCALE = 1 / 420; // 420 mm repeat for natural bamboo strip width

  for (let i = 0; i < pos.count; i++) {
    const d = pos.getX(i);
    const z = pos.getY(i);
    const s = sStart + pos.getZ(i);
    if (host.dAxis === 0) {
      pos.setXYZ(i, d, s, z);
    } else {
      pos.setXYZ(i, s, d, z);
    }
    // Grain runs along the desk edge (`s`), stepped across depth + vertical bevel (`d + z`).
    uv.setXY(i, s * UV_SCALE, (d + z * 0.7) * UV_SCALE);
  }
  // Mapping (d, z, s) -> (d, s, z) swaps Y and Z (det = -1); reverse each triangle so normals face outward.
  if (host.dAxis === 0) {
    const index = geom.getIndex();
    if (index) {
      const arr = index.array as Uint16Array | Uint32Array;
      for (let i = 0; i < arr.length; i += 3) {
        const tmp = arr[i + 1]!;
        arr[i + 1] = arr[i + 2]!;
        arr[i + 2] = tmp;
      }
      index.needsUpdate = true;
    } else {
      for (let i = 0; i < pos.count; i += 3) {
        const x1 = pos.getX(i + 1),
          y1 = pos.getY(i + 1),
          z1 = pos.getZ(i + 1);
        pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
        pos.setXYZ(i + 2, x1, y1, z1);
        const u1 = uv.getX(i + 1),
          v1 = uv.getY(i + 1);
        uv.setXY(i + 1, uv.getX(i + 2), uv.getY(i + 2));
        uv.setXY(i + 2, u1, v1);
      }
    }
  }
  pos.needsUpdate = true;
  geom.computeVertexNormals();
  // End-cap faces perpendicular to `sAxis` have constant `s`, so project their UVs onto `(d, z)` to avoid diagonal grain streaks in Front/Back views.
  const norm = geom.getAttribute("normal") as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const ns = host.dAxis === 0 ? norm.getY(i) : norm.getX(i);
    if (Math.abs(ns) > 0.7) {
      const d = host.dAxis === 0 ? pos.getX(i) : pos.getY(i);
      const z = pos.getZ(i);
      uv.setXY(i, d * UV_SCALE, z * UV_SCALE);
    }
  }
  uv.needsUpdate = true;
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Create the visual group for `host` in exact CAD world coordinates (mm):
 * full extended beveled tabletop + matte steel frame legs (or wall brackets
 * for a shelf) down to the room floor. Optional `widthMm`/`depthMm` override
 * the extended span (used by Editor so cardinal views stay outside the slab
 * while still showing a solid continuous beveled edge).
 */
export function buildHostVisual(
  host: MountedHost,
  opts?: { includeLegs?: boolean; map?: THREE.Texture; widthMm?: number; depthMm?: number; clippingPlanes?: THREE.Plane[] },
): HostVisual {
  const group = new THREE.Group();
  group.name = `mounted-host-${host.kind}`;
  const ownedGeoms: THREE.BufferGeometry[] = [];
  const ownedMats: THREE.Material[] = [];
  const ownedTex: THREE.Texture[] = [];

  const tex = opts?.map ?? hostWoodTexture(host.color);
  if (!opts?.map) ownedTex.push(tex);

  const widthMm = opts?.widthMm ?? host.widthMm;
  const depthMm = opts?.depthMm ?? host.depthMm;
  const dFar = opts?.depthMm !== undefined ? host.dFront - host.frontSign * depthMm : host.dFar;
  const profile =
    opts?.depthMm !== undefined
      ? host.profile.map(([d, z]): [number, number] => (Math.abs(d - host.dFar) <= 1.0 ? [dFar, z] : [d, z]))
      : host.profile;

  const slabGeom = buildSlabGeometry(host, profile, widthMm);
  ownedGeoms.push(slabGeom);
  const clip = opts?.clippingPlanes ?? [];
  const slabMat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.56,
    metalness: 0.02,
    clippingPlanes: clip,
    side: clip.length ? THREE.DoubleSide : THREE.FrontSide,
  });
  slabMat.userData.baseMap = tex;
  ownedMats.push(slabMat);
  const slabMesh = new THREE.Mesh(slabGeom, slabMat);
  slabMesh.name = "mounted-host-slab";
  slabMesh.castShadow = true;
  slabMesh.receiveShadow = true;
  group.add(slabMesh);

  if (opts?.includeLegs !== false && host.kind !== "shelf") {
    const legMat = new THREE.MeshStandardMaterial({ color: "#2b3038", roughness: 0.48, metalness: 0.65 });
    ownedMats.push(legMat);
    const floorZ = host.zMax - host.floorDropMm;
    const legH = Math.max(120, host.zMin - floorZ);
    const legZ = floorZ + legH * 0.5;
    const sCenter = 0.5 * (host.sMin + host.sMax);
    const sOff = Math.max(280, host.widthMm * 0.42);
    const dMid = host.dBack - host.frontSign * Math.min(280, Math.abs(host.dFar - host.dBack) * 0.45);
    const dRear = host.dFar + host.frontSign * 90;
    const dFrontLeg = host.dBack - host.frontSign * 110;
    const crossLen = Math.max(160, Math.abs(dRear - dFrontLeg));

    const postGeom = new THREE.BoxGeometry(36, 36, legH);
    const railGeom = host.dAxis === 0 ? new THREE.BoxGeometry(crossLen, 36, 32) : new THREE.BoxGeometry(36, crossLen, 32);
    const apronLen = sOff * 2;
    const apronGeom = host.dAxis === 0 ? new THREE.BoxGeometry(32, apronLen, 34) : new THREE.BoxGeometry(apronLen, 32, 34);
    ownedGeoms.push(postGeom, railGeom, apronGeom);

    for (const side of [-1, 1]) {
      const sPos = sCenter + side * sOff;
      for (const dPos of [dFrontLeg, dRear]) {
        const post = new THREE.Mesh(postGeom, legMat);
        post.position.set(host.dAxis === 0 ? dPos : sPos, host.dAxis === 0 ? sPos : dPos, legZ);
        post.castShadow = true;
        post.receiveShadow = true;
        group.add(post);
      }
      // Upper side rail tucked cleanly under the tabletop
      const rail = new THREE.Mesh(railGeom, legMat);
      rail.position.set(host.dAxis === 0 ? dMid : sPos, host.dAxis === 0 ? sPos : dMid, host.zMin - 16);
      rail.castShadow = true;
      rail.receiveShadow = true;
      group.add(rail);
    }

    // Rear recessed under-desk steel apron crossbar (well back from the mounting edge)
    const apron = new THREE.Mesh(apronGeom, legMat);
    apron.position.set(host.dAxis === 0 ? dMid : sCenter, host.dAxis === 0 ? sCenter : dMid, host.zMin - 17);
    apron.castShadow = true;
    apron.receiveShadow = true;
    group.add(apron);
  }

  return {
    group,
    slabMesh,
    dispose: () => {
      for (const g of ownedGeoms) g.dispose();
      for (const m of ownedMats) m.dispose();
      for (const t of ownedTex) t.dispose();
    },
  };
}

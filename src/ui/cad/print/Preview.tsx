import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type WheelEvent } from "react";
import * as THREE from "three";
import { cn } from "@platform/ui/utils.ts";
import { featureColor, featuresOf, lowestWithin, movesFrom, movesTo, type PlateToolpaths, readToolpaths, TRAVEL, UNDEFINED } from "./toolpaths";
import { fmt } from "@platform/shared/fmt.ts";
import type { Stage } from "../onStage";
import { webglSoftware } from "../webgl";
import { lamps, lookOf, type Outline, Slab } from "./slab";

/**
 * A sliced plate's layers, drawn on the stage in the part's place
 * (PrintStage.tsx). Draws every extrusion move as an instanced bead
 * directly from binary toolpath buffers, capped at `SOFTWARE_MOVES` on
 * software WebGL renderers.
 */

/** How much plate shows round the print as it is framed, of the print's longest side. */
const AROUND = 0.08;

/** How dim the layers under the one the slider stands at are drawn, beside it. */
const BELOW = 0.7;
/** A travel's width, mm, once shown. */
const TRAVEL_WIDTH = 0.12;

/** The moves a frame draws on a software WebGL renderer: about a tenth of a second's worth there. */
const SOFTWARE_MOVES = 100_000;

/** The shader that draws each move: its two ends and its look read per instance, the bead's diamond put round the line between them. */
const VERTEX = /* glsl */ `
uniform vec3 uOrigin;
uniform float uScale;
uniform highp sampler2D uStyles;
uniform int uWide;
uniform float uTopFrom;
uniform float uBelow;
in vec4 aFrom;
in vec4 aTo;
out vec3 vColor;
out vec3 vNormal;
out vec3 vAt;
vec4 styleTexel(int i) { return texelFetch(uStyles, ivec2(i % uWide, i / uWide), 0); }
void main() {
  int style = int(aTo.w + 0.5);
  vec4 look = styleTexel(2 * style);
  vec4 more = styleTexel(2 * style + 1);
  float width = look.a, height = more.r;
  if (width <= 0.0 || more.g < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 a = uOrigin + aFrom.xyz * uScale;
  vec3 b = uOrigin + aTo.xyz * uScale;
  vec3 d = b - a;
  float len = length(d);
  vec3 f = len > 1e-5 ? d / len : vec3(1.0, 0.0, 0.0);
  vec3 side = cross(f, vec3(0.0, 0.0, 1.0));
  side = length(side) < 1e-4 ? vec3(1.0, 0.0, 0.0) : normalize(side);
  vec3 up = cross(side, f);
  float hw = 0.5 * width, hh = 0.5 * height;
  float end = position.x * 2.0 - 1.0;
  // The bead's middle is half a layer under the nozzle, and it runs on past each end by half its width, so a corner closes.
  vec3 along = mix(a, b, position.x) + f * end * hw - vec3(0.0, 0.0, hh);
  vec3 p = along + side * position.y * hw + up * position.z * hh;
  vNormal = normalize(side * position.y + up * position.z);
  vAt = p;
  vColor = look.rgb * (float(gl_InstanceID) < uTopFrom ? uBelow : 1.0);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;

const FRAGMENT = /* glsl */ `
in vec3 vColor;
in vec3 vNormal;
in vec3 vAt;
const vec3 KEY = vec3(0.4082, -0.5715, 0.7120);
const vec3 FILL = vec3(-0.5345, 0.8018, 0.2673);
void main() {
  vec3 n = normalize(vNormal);
  vec3 toEye = normalize(cameraPosition - vAt);
  if (dot(n, toEye) < 0.0) n = -n;
  float light = 0.42 + 0.5 * max(dot(n, KEY), 0.0) + 0.22 * max(dot(n, FILL), 0.0);
  float shine = 0.18 * pow(max(dot(n, normalize(KEY + toEye)), 0.0), 28.0);
  gl_FragColor = vec4(vColor * light + shine, 1.0);
}
`;

/** The bead's cross-section, a diamond, at each end of a move: its corners as (end, side, up), and its faces wound outward. */
function beadGeometry(): THREE.InstancedBufferGeometry {
  const ring: Array<[number, number]> = [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ];
  const corners = new Float32Array([...ring.flatMap(([s, u]) => [0, s, u]), ...ring.flatMap(([s, u]) => [1, s, u])]);
  const faces: number[] = [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6];
  for (let k = 0; k < 4; k++) {
    const next = (k + 1) % 4;
    faces.push(k, 4 + next, next, k, 4 + k, 4 + next);
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(corners, 3));
  g.setIndex(faces);
  return g;
}

/** The snapshot the controls draw from. */
interface Shown {
  layer: number;
  scheme: "feature" | "filament";
  travel: boolean;
  /** The lowest layer drawn: 0, but where a frame draws only so many moves (`SOFTWARE_MOVES`). */
  lowest: number;
}

/**
 * One plate's preview: its scene, which CAD's stage draws in the part's
 * place, and what is shown of it, which the controls set and draw from.
 */
class LayersScene {
  readonly scene = new THREE.Scene();
  readonly box = new THREE.Box3();
  readonly paths: PlateToolpaths;
  readonly features: Array<{ name: string; color: string }>;
  private shown: Shown;
  private stage: Stage | null = null;
  private readonly told = new Set<() => void>();
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly points: THREE.InstancedInterleavedBuffer;
  /** The most moves a frame draws, or null for every one; and the first it draws. */
  private readonly most: number | null;
  private from = 0;
  private readonly material: THREE.ShaderMaterial;
  private readonly styles: THREE.DataTexture;
  private readonly made: Array<{ dispose(): void }> = [];

  constructor(paths: PlateToolpaths, bed: string | undefined, most: number | null) {
    this.paths = paths;
    this.features = featuresOf(paths);
    this.most = most;
    this.shown = { layer: paths.layers - 1, scheme: "feature", travel: false, lowest: 0 };

    this.scene.add(...lamps());

    // The points' extent: what the camera frames.
    const { origin, scale, at, points } = paths;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < points; i++)
      for (let k = 0; k < 3; k++) {
        const v = at[4 * i + k];
        if (v < lo[k]) lo[k] = v;
        if (v > hi[k]) hi[k] = v;
      }
    if (points) this.box.set(new THREE.Vector3(...lo.map((v, k) => origin[k] + v * scale)), new THREE.Vector3(...hi.map((v, k) => origin[k] + v * scale)));
    else this.box.set(new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 1, 1));

    const slab = new Slab(paths.bed.length >= 3 ? paths.bed : this.around(10), lookOf(bed));
    this.made.push(slab);
    this.scene.add(slab.group);
    // Framed with some of the plate round the print, as a slicer opens its preview.
    const size = this.box.getSize(new THREE.Vector3());
    this.box.expandByScalar(AROUND * Math.max(size.x, size.y, size.z));

    // Two texels a style: its color and width, then its height and whether it is shown.
    const count = paths.styles.length + 1;
    const wide = Math.min(2 * count, 4096);
    const data = new Float32Array(wide * Math.ceil((2 * count) / wide) * 4);
    this.styles = new THREE.DataTexture(data, wide, data.length / 4 / wide, THREE.RGBAFormat, THREE.FloatType);
    this.made.push(this.styles);
    this.paint();

    this.geometry = beadGeometry();
    this.points = new THREE.InstancedInterleavedBuffer(at, 4, 1);
    this.readFrom(0);
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      uniforms: {
        uOrigin: { value: new THREE.Vector3(...origin) },
        uScale: { value: scale },
        uStyles: { value: this.styles },
        uWide: { value: wide },
        uTopFrom: { value: 0 },
        uBelow: { value: 1 },
      },
    });
    this.made.push(this.geometry, this.material);
    const mesh = new THREE.Mesh(this.geometry, this.material);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    this.place();
  }

  /** A square round the print `margin` mm past it, for a plate whose settings give no outline. */
  private around(margin: number): Outline {
    const { min, max } = this.box;
    return [
      [min.x - margin, min.y - margin],
      [max.x + margin, min.y - margin],
      [max.x + margin, max.y + margin],
      [min.x - margin, max.y + margin],
    ];
  }

  /** Each style's texels as the scheme colors it: its feature's color, or its filament's. */
  private paint(): void {
    const data = this.styles.image.data as Float32Array;
    // As the slicer gives it, which the shader draws as it is: a color three.js holds is linear.
    const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255 || 0);
    const set = (style: number, color: string, width: number, height: number, shown: boolean) => {
      data.set([...rgb(color), width, height, shown ? 1 : 0, 0, 0], 8 * style);
    };
    set(0, TRAVEL, this.shown.travel ? TRAVEL_WIDTH : 0, TRAVEL_WIDTH, this.shown.travel);
    const { roles, styles, colors } = this.paths;
    styles.forEach(([role, tool, width, height], i) => {
      const color = this.shown.scheme === "filament" ? (colors[tool] ?? UNDEFINED) : featureColor(role ? roles[role - 1] : "");
      set(i + 1, color, width, height, true);
    });
    this.styles.needsUpdate = true;
  }

  /** The moves drawn from the `from`th on: each instance's ends read that many points into the same bytes, uploaded once. */
  private readFrom(from: number): void {
    this.from = from;
    this.geometry.setAttribute("aFrom", new THREE.InterleavedBufferAttribute(this.points, 4, 4 * from));
    // The same points, one on: a move runs from each point to the next.
    this.geometry.setAttribute("aTo", new THREE.InterleavedBufferAttribute(this.points, 4, 4 * from + 4));
  }

  /** The instances drawn and those dimmed, for the layer the slider stands at: those under it dimmed but at the last, where the whole print shows as it is. */
  private place(): void {
    const { layer } = this.shown;
    const lowest = this.most === null ? 0 : lowestWithin(this.paths, layer, this.most);
    const from = lowest > 0 ? movesFrom(this.paths, lowest) : 0;
    if (from !== this.from) this.readFrom(from);
    this.shown = { ...this.shown, lowest };
    this.geometry.instanceCount = movesTo(this.paths, layer) - from;
    this.material.uniforms.uTopFrom.value = movesFrom(this.paths, layer) - from;
    this.material.uniforms.uBelow.value = layer < this.paths.layers - 1 ? BELOW : 1;
  }

  private changed(next: Partial<Shown>): void {
    this.shown = { ...this.shown, ...next };
    this.told.forEach((tell) => tell());
    this.stage?.redraw();
  }

  setLayer(layer: number): void {
    const to = Math.max(0, Math.min(this.paths.layers - 1, Math.round(layer)));
    if (to === this.shown.layer) return;
    this.shown = { ...this.shown, layer: to };
    this.place();
    this.changed({});
  }

  setScheme(scheme: Shown["scheme"]): void {
    this.shown = { ...this.shown, scheme };
    this.paint();
    this.changed({});
  }

  setTravel(travel: boolean): void {
    this.shown = { ...this.shown, travel };
    this.paint();
    this.changed({});
  }

  readonly attach = (stage: Stage | null): void => {
    this.stage = stage;
  };

  readonly subscribe = (tell: () => void): (() => void) => {
    this.told.add(tell);
    return () => void this.told.delete(tell);
  };

  readonly now = (): Shown => this.shown;

  dispose(): void {
    for (const m of this.made) m.dispose();
  }
}

/** A sliced plate's layers as a scene for the stage, by what names its slice; none while they are read, with none asked for, or where `failed` says why. */
export function useLayers(sessionId: string, slice: string | undefined, bed: string | undefined): { layers: LayersScene | null; failed: string | undefined } {
  const asked = useQuery({
    queryKey: ["print-layers", sessionId, slice],
    queryFn: async () => {
      const r = await fetch(`/api/session/${encodeURIComponent(sessionId)}/print/layers?slice=${encodeURIComponent(slice ?? "")}`);
      if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `${r.status}`);
      return readToolpaths(await r.arrayBuffer());
    },
    enabled: !!slice,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    // The last plate's stay until the next one's are in, rather than the stage going back to the plates between them.
    placeholderData: keepPreviousData,
    structuralSharing: false,
  });
  const paths = slice ? asked.data : undefined;
  const scene = useMemo(() => (paths ? new LayersScene(paths, bed, webglSoftware() ? SOFTWARE_MOVES : null) : null), [paths, bed]);
  useEffect(() => () => scene?.dispose(), [scene]);
  return { layers: scene, failed: slice ? asked.error?.message : undefined };
}

/** What the layers' controls over the stage show: how they are colored and whether travel is drawn, `bar`, for the stage's own row (PrintStage.tsx); and over the stage the legend, bottom left, every name whole, in one column where there is no room for two beside the slider, and the slider, on the right. */
export function LayerControls({ preview, bar }: { preview: LayersScene; bar: (controls: ReactNode) => ReactNode }) {
  const shown = useSyncExternalStore(preview.subscribe, preview.now, preview.now);
  const { paths, features } = preview;
  const filaments = [...new Set(paths.styles.map(([, tool]) => tool))].sort((a, b) => a - b);
  const entries = (shown.scheme === "feature" ? features : filaments).length + (shown.travel ? 1 : 0);
  return (
    <>
      {bar(
        <>
          <Pills label="Color by" items={[["feature", "Line type"], ["filament", "Filament"]]} value={shown.scheme} onChange={(s) => preview.setScheme(s)} />
          <label className={cn(PILL, "cursor-pointer gap-1.5")}>
            <input type="checkbox" checked={shown.travel} onChange={(e) => preview.setTravel(e.target.checked)} className="size-3.5 accent-[var(--accent)]" />
            Travel
          </label>
        </>,
      )}

      <div className="@container pointer-events-none absolute top-20 right-36 bottom-3 left-3 flex flex-col items-start justify-end">
        <div className="pointer-events-auto thin-scrollbar max-h-full overflow-y-auto rounded-lg border border-border bg-surface/90 px-2.5 py-2 text-meta shadow-lg backdrop-blur-sm" data-testid="print-layers-legend">
          <ul className="grid gap-x-4 gap-y-0.5 @min-[16rem]:grid-flow-col @min-[16rem]:grid-rows-[repeat(var(--rows),auto)]" style={{ "--rows": Math.max(5, Math.ceil(entries / 2)) } as CSSProperties}>
            {shown.scheme === "feature"
              ? features.map((f) => <Swatch key={f.name} color={f.color} label={f.name} />)
              : filaments.map((t) => <Swatch key={t} color={paths.colors[t] ?? UNDEFINED} label={`Filament ${t + 1}`} />)}
            {shown.travel && <Swatch color={TRAVEL} label="Travel" />}
          </ul>
        </div>
      </div>

      <LayerSlider preview={preview} layer={shown.layer} lowest={shown.lowest} />
    </>
  );
}

/** A control over the stage, drawn as the kit's small buttons are over a dark picture. */
export const PILL = "pointer-events-auto inline-flex h-7 items-center rounded-md border border-border bg-surface/90 px-2 text-meta text-foreground shadow-lg backdrop-blur-sm hover:border-border-strong";

/** A few values over the stage, one of them chosen. */
export function Pills<T extends string | number>({ label, items, value, onChange, testid }: { label: string; items: ReadonlyArray<readonly [T, string, title?: string]>; value: T; onChange: (value: T) => void; testid?: string }) {
  return (
    <div className={cn(PILL, "p-0.5")} role="radiogroup" aria-label={label} data-testid={testid}>
      {items.map(([v, said, title]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} title={title} onClick={() => onChange(v)} className={cn("rounded px-2 py-0.5", value === v ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:text-foreground")}>
          {said}
        </button>
      ))}
    </div>
  );
}

function Swatch({ color, label }: { color: string; label: string }) {
  return (
    <li className="flex min-w-0 items-center gap-1.5">
      <span className="inline-block size-2.5 shrink-0 rounded-[2px]" style={{ background: color }} />
      <span className="text-muted-foreground">{label}</span>
    </li>
  );
}

/**
 * The layer slider, upright on the stage's right as a slicer's is: the top
 * layer shown at its thumb, the first at its foot; dragged, clicked, turned
 * with the wheel, or moved with the arrow keys, Page Up and Down by ten, Home
 * and End to the ends; under it the layer and how high it reaches.
 */
function LayerSlider({ preview, layer, lowest }: { preview: LayersScene; layer: number; lowest: number }) {
  const track = useRef<HTMLDivElement>(null);
  const { layers, top } = preview.paths;
  const last = Math.max(1, layers - 1);
  const at = (e: { clientY: number }) => {
    const r = track.current!.getBoundingClientRect();
    preview.setLayer(((r.bottom - e.clientY) / r.height) * last);
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    at(e);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) at(e);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const by: Record<string, number> = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 };
    if (e.key in by) preview.setLayer(layer + by[e.key]);
    else if (e.key === "Home") preview.setLayer(0);
    else if (e.key === "End") preview.setLayer(last);
    else return;
    e.preventDefault();
  };
  const wheel = (e: WheelEvent<HTMLDivElement>) => preview.setLayer(layer + (e.deltaY < 0 ? 1 : -1));
  const fill = `${(layer / last) * 100}%`;
  return (
    <div className="pointer-events-none absolute top-3 right-3 bottom-3 flex flex-col items-end gap-2">
      <div className="pointer-events-auto flex min-h-0 w-10 flex-1 justify-center rounded-xl border border-border bg-surface/90 py-3 shadow-lg backdrop-blur-sm">
        <div
          ref={track}
          role="slider"
          tabIndex={0}
          aria-label="Layer"
          aria-orientation="vertical"
          aria-valuemin={1}
          aria-valuemax={layers}
          aria-valuenow={layer + 1}
          aria-valuetext={`Layer ${layer + 1} of ${layers}, ${fmt(top[layer], 2)} mm`}
          onPointerDown={down}
          onPointerMove={move}
          onKeyDown={key}
          onWheel={wheel}
          className="relative h-full w-5 cursor-pointer touch-none rounded-full outline-none"
          data-testid="print-layers-slider"
        >
          <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 rounded-full bg-surface-3" />
          <div className="absolute bottom-0 left-1/2 w-1 -translate-x-1/2 rounded-full bg-primary" style={{ height: fill }} />
          <div className="absolute left-1/2 size-3.5 -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-primary bg-foreground shadow" style={{ bottom: fill }} />
        </div>
      </div>
      <div className="pointer-events-auto rounded-lg border border-border bg-surface/90 px-2.5 py-1.5 text-right shadow-lg backdrop-blur-sm" data-testid="print-layers-said">
        <p className="whitespace-nowrap text-body text-foreground tabular-nums">
          Layer {layer + 1} <span className="text-muted-foreground">/ {layers}</span>
        </p>
        <p className="whitespace-nowrap font-mono text-meta text-muted-foreground tabular-nums">{fmt(top[layer], 2)} mm</p>
        {lowest > 0 && (
          <p className="whitespace-nowrap text-meta text-muted-foreground" title="This computer draws without a graphics card: the layers under these are left out, so the slider moves at once" data-testid="print-layers-lowest">
            from layer {lowest + 1}
          </p>
        )}
      </div>
    </div>
  );
}

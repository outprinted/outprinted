import { ArrowUpDownIcon, MoveIcon, Trash2Icon, XIcon } from "lucide-react";
import { type PointerEvent, type RefObject, useEffect, useRef, useState } from "react";
import { cn } from "@platform/ui/utils.ts";
import type { SimClamp, SimForce, SimResult, SimScenario, Vec3 } from "../../../cad/sim/types";
import type { Place } from "../Handles";
import { describeForceFootprint, scaleVec, solvedForceMagnitude, vecLength, type LiveMetrics } from "./simMath";
import type { SimViewportHandle, SurfaceHit } from "./simView";

/**
 * 3D-projected interactive annotations over the stress-test viewport: clamp
 * anchor rings and badges, draggable force arrows (magnitude handle for live
 * Gauss-point superposition + surface anchor drag), and live peak stress pin.
 */

interface Props {
  viewport: RefObject<SimViewportHandle | null>;
  scenario: SimScenario;
  result: SimResult | null;
  live: LiveMetrics | null;
  forceScales: readonly number[];
  exaggerate: number;
  onLiveScale: (forceId: string, scale: number) => void;
  onCommitScale: (forceId: string, newVector: Vec3) => void;
  onMoveForcePreview: (forceId: string, hit: SurfaceHit) => void;
  onMoveForceCommit: (forceId: string, hit: SurfaceHit) => void;
  onUpdateForce: (forceId: string, patch: Partial<SimForce>) => void;
  onRemoveForce: (forceId: string) => void;
  onRemoveClamp: (clampId: string) => void;
}

interface ForceDom {
  shaft: SVGLineElement | null;
  head: SVGPolygonElement | null;
  tipDot: HTMLButtonElement | null;
  handle: HTMLButtonElement | null;
  pill: HTMLButtonElement | null;
}

interface ClampDom {
  ring: SVGCircleElement | null;
  hatch1: SVGLineElement | null;
  hatch2: SVGLineElement | null;
  hatch3: SVGLineElement | null;
  leader: SVGLineElement | null;
  pill: HTMLDivElement | null;
}

interface MagDrag {
  forceId: string;
  forceIdx: number;
  baseMag: number;
  sign: number;
  startScale: number;
  startX: number;
  startY: number;
  axisX: number;
  axisY: number;
  currentScale: number;
  targetMag: number;
}

interface MoveDrag {
  forceId: string;
  lastHit: SurfaceHit | null;
  lastPreviewAt: number;
}

const ARROW_MIN_PX = 56;
const ARROW_MAX_PX = 128;
const MOVE_PREVIEW_THROTTLE_MS = 90;

function clampAnchor(c: SimClamp): Vec3 | null {
  return c.point ?? c.regions?.[0]?.center ?? null;
}

function forceAnchor(f: SimForce): Vec3 | null {
  return f.point ?? f.regions?.[0]?.center ?? null;
}

const AXES: ReadonlyArray<{ label: string; dir: Vec3 }> = [
  { label: "-Z (down)", dir: [0, 0, -1] },
  { label: "+Z (up)", dir: [0, 0, 1] },
  { label: "+X", dir: [1, 0, 0] },
  { label: "-X", dir: [-1, 0, 0] },
  { label: "+Y", dir: [0, 1, 0] },
  { label: "-Y", dir: [0, -1, 0] },
];

export function SimAnnotations({
  viewport,
  scenario,
  result,
  live,
  forceScales,
  exaggerate,
  onLiveScale,
  onCommitScale,
  onMoveForcePreview,
  onMoveForceCommit,
  onUpdateForce,
  onRemoveForce,
  onRemoveClamp,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const forceDom = useRef(new Map<string, ForceDom>());
  const clampDom = useRef(new Map<string, ClampDom>());
  const peakLeader = useRef<SVGLineElement>(null);
  const peakDot = useRef<SVGCircleElement>(null);
  const peakPill = useRef<HTMLDivElement>(null);
  const arrowAxis = useRef(new Map<string, { x: number; y: number }>());

  const magDrag = useRef<MagDrag | null>(null);
  const moveDrag = useRef<MoveDrag | null>(null);
  const [draggingForceId, setDraggingForceId] = useState<string | null>(null);
  const [movingForceId, setMovingForceId] = useState<string | null>(null);
  const [editingForceId, setEditingForceId] = useState<string | null>(null);

  const scenarioRef = useRef(scenario);
  scenarioRef.current = scenario;
  const scalesRef = useRef(forceScales);
  scalesRef.current = forceScales;
  const liveRef = useRef(live);
  liveRef.current = live;
  const exagRef = useRef(exaggerate);
  exagRef.current = exaggerate;
  const resultRef = useRef(result);
  resultRef.current = result;

  const getForceDom = (id: string): ForceDom =>
    forceDom.current.get(id) ??
    forceDom.current
      .set(id, { shaft: null, head: null, tipDot: null, handle: null, pill: null })
      .get(id)!;

  const getClampDom = (id: string): ClampDom =>
    clampDom.current.get(id) ??
    clampDom.current
      .set(id, { ring: null, hatch1: null, hatch2: null, hatch3: null, leader: null, pill: null })
      .get(id)!;

  useEffect(() => {
    const view = viewport.current;
    if (!view) return;
    const projectFrame = (place: Place) => {
      const sc = scenarioRef.current;
      const body = sc.body;
      const host = hostRef.current;
      const w = host?.clientWidth ?? 800;
      const h = host?.clientHeight ?? 600;
      const cx = w * 0.5;
      const cy = h * 0.5;

      const occupied: Array<{ x: number; y: number }> = [];

      // 1. Project Clamps
      for (const cl of sc.clamps) {
        const d = clampDom.current.get(cl.id);
        if (!d) continue;
        const pt = clampAnchor(cl);
        const on = pt ? place(pt, body) : null;
        const vis = on ? "" : "hidden";
        for (const el of [d.ring, d.hatch1, d.hatch2, d.hatch3, d.leader, d.pill]) {
          if (el) el.style.visibility = vis;
        }
        if (!on) continue;
        const r = 13;
        d.ring?.setAttribute("cx", on.x.toFixed(1));
        d.ring?.setAttribute("cy", on.y.toFixed(1));
        d.ring?.setAttribute("r", String(r));
        const hOff = [
          [-7, -7, 7, 7],
          [-10, 0, 0, 10],
          [0, -10, 10, 0],
        ] as const;
        [d.hatch1, d.hatch2, d.hatch3].forEach((line, idx) => {
          const o = hOff[idx]!;
          line?.setAttribute("x1", (on.x + o[0]).toFixed(1));
          line?.setAttribute("y1", (on.y + o[1]).toFixed(1));
          line?.setAttribute("x2", (on.x + o[2]).toFixed(1));
          line?.setAttribute("y2", (on.y + o[3]).toFixed(1));
        });
        const outX = on.x - cx;
        const outY = on.y - cy;
        const outLen = Math.hypot(outX, outY) || 1;
        const lx = Math.max(76, Math.min(w - 76, on.x + (outX / outLen) * 58));
        const ly = Math.max(36, Math.min(h - 36, on.y + (outY / outLen) * 44));
        d.leader?.setAttribute("x1", on.x.toFixed(1));
        d.leader?.setAttribute("y1", on.y.toFixed(1));
        d.leader?.setAttribute("x2", lx.toFixed(1));
        d.leader?.setAttribute("y2", ly.toFixed(1));
        if (d.pill) d.pill.style.transform = `translate(${lx}px, ${ly}px) translate(-50%, -50%)`;
        occupied.push({ x: lx, y: ly });
      }

      // 2. Project Forces (arrow tip at anchor, tail handle along -forceDir)
      sc.forces.forEach((fc, idx) => {
        const d = forceDom.current.get(fc.id);
        if (!d) return;
        const pt = forceAnchor(fc);
        const tip = pt ? place(pt, body) : null;
        const mag = vecLength(fc.vector) || 1;
        const dir: Vec3 = [fc.vector[0] / mag, fc.vector[1] / mag, fc.vector[2] / mag];
        const tail3d: Vec3 | null = pt ? [pt[0] - dir[0] * 12, pt[1] - dir[1] * 12, pt[2] - dir[2] * 12] : null;
        const tailSample = tail3d ? place(tail3d, body) : null;
        const visible = !!(tip && tailSample);
        const vis = visible ? "" : "hidden";
        for (const el of [d.shaft, d.head, d.tipDot, d.handle, d.pill]) {
          if (el) el.style.visibility = vis;
        }
        if (!tip || !tailSample) return;

        let dx = tailSample.x - tip.x;
        let dy = tailSample.y - tip.y;
        const dlen = Math.hypot(dx, dy);
        if (dlen < 1.5) {
          dx = 0;
          dy = -1;
        } else {
          dx /= dlen;
          dy /= dlen;
        }
        arrowAxis.current.set(fc.id, { x: dx, y: dy });

        const liveScale = scalesRef.current[idx] ?? 1;
        const arrowLen = Math.max(ARROW_MIN_PX, Math.min(ARROW_MAX_PX, 74 * Math.pow(Math.max(0.2, Math.abs(liveScale)), 0.35)));
        const tailX = tip.x + dx * arrowLen;
        const tailY = tip.y + dy * arrowLen;
        const headLen = 13;
        const headW = 6;
        const baseX = tip.x + dx * headLen;
        const baseY = tip.y + dy * headLen;
        const px = -dy;
        const py = dx;

        d.shaft?.setAttribute("x1", tailX.toFixed(1));
        d.shaft?.setAttribute("y1", tailY.toFixed(1));
        d.shaft?.setAttribute("x2", baseX.toFixed(1));
        d.shaft?.setAttribute("y2", baseY.toFixed(1));
        d.head?.setAttribute(
          "points",
          `${tip.x.toFixed(1)},${tip.y.toFixed(1)} ${(baseX + px * headW).toFixed(1)},${(baseY + py * headW).toFixed(1)} ${(baseX - px * headW).toFixed(1)},${(baseY - py * headW).toFixed(1)}`,
        );

        if (d.tipDot) d.tipDot.style.transform = `translate(${tip.x}px, ${tip.y}px) translate(-50%, -50%)`;
        if (d.handle) d.handle.style.transform = `translate(${tailX}px, ${tailY}px) translate(-50%, -50%) rotate(${Math.atan2(dy, dx) + Math.PI / 2}rad)`;
        if (d.pill) {
          const pillW = Math.max(96, d.pill.offsetWidth || 120);
          const gap = pillW / 2 + 22;
          const placeLeft = tailX >= pillW + 32;
          const pillX = placeLeft
            ? Math.max(pillW / 2 + 10, tailX - gap)
            : Math.min(w - pillW / 2 - 10, tailX + gap);
          const pillY = Math.max(28, Math.min(h - 28, tailY));
          d.pill.style.transform = `translate(${pillX}px, ${pillY}px) translate(-50%, -50%)`;
          occupied.push({ x: pillX, y: pillY }, { x: tailX, y: tailY });
        }
      });

      // 3. Project live Peak Stress Callout using superposed live peakAt + live peakDisp (never stale peakDisp * sc0).
      const lv = liveRef.current;
      const pkRest = lv?.peakAt ?? resultRef.current?.metrics.peakAt;
      const pkDisp = lv?.peakDisp ?? resultRef.current?.metrics.peakDisp;
      const ex = exagRef.current;
      const hasStress = !!lv && lv.peakStressMpa > 1e-6;
      const pk: Vec3 | null =
        hasStress && pkRest
          ? pkDisp
            ? [pkRest[0] + pkDisp[0] * ex, pkRest[1] + pkDisp[1] * ex, pkRest[2] + pkDisp[2] * ex]
            : pkRest
          : null;
      const pkOn = pk ? place(pk, body) : null;
      const pkVis = pkOn && hasStress ? "" : "hidden";
      if (peakLeader.current) peakLeader.current.style.visibility = pkVis;
      if (peakDot.current) peakDot.current.style.visibility = pkVis;
      if (peakPill.current) peakPill.current.style.visibility = pkVis;
      if (pkOn && hasStress) {
        const candidates: ReadonlyArray<readonly [number, number]> = [
          [44, -46],
          [-56, -46],
          [56, 38],
          [-56, 38],
        ];
        let bestX = Math.max(76, Math.min(w - 92, pkOn.x + 44));
        let bestY = Math.max(32, Math.min(h - 40, pkOn.y - 46));
        let bestScore = -1;
        for (const [ox, oy] of candidates) {
          const cx0 = Math.max(76, Math.min(w - 92, pkOn.x + ox));
          const cy0 = Math.max(32, Math.min(h - 40, pkOn.y + oy));
          let minD = 9999;
          for (const occ of occupied) {
            const dd = Math.hypot(cx0 - occ.x, cy0 - occ.y);
            if (dd < minD) minD = dd;
          }
          if (minD > bestScore) {
            bestScore = minD;
            bestX = cx0;
            bestY = cy0;
          }
        }
        peakDot.current?.setAttribute("cx", pkOn.x.toFixed(1));
        peakDot.current?.setAttribute("cy", pkOn.y.toFixed(1));
        peakLeader.current?.setAttribute("x1", pkOn.x.toFixed(1));
        peakLeader.current?.setAttribute("y1", pkOn.y.toFixed(1));
        peakLeader.current?.setAttribute("x2", bestX.toFixed(1));
        peakLeader.current?.setAttribute("y2", bestY.toFixed(1));
        if (peakPill.current) peakPill.current.style.transform = `translate(${bestX}px, ${bestY}px) translate(-50%, -50%)`;
      }
    };

    view.onFrame(projectFrame);
    return () => view.onFrame(null);
  }, [viewport, scenario.clamps.length, scenario.forces.length, result?.build]);

  const startMagDrag = (fc: SimForce, idx: number) => (e: PointerEvent<HTMLButtonElement>) => {
    const axis = arrowAxis.current.get(fc.id);
    if (e.button !== 0 || !axis) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const baseMag = solvedForceMagnitude(fc, idx, resultRef.current);
    const rawCurrent = scalesRef.current[idx] ?? 1;
    const sign = rawCurrent < 0 ? -1 : 1;
    const startScale = Math.abs(rawCurrent) || 1;
    magDrag.current = {
      forceId: fc.id,
      forceIdx: idx,
      baseMag,
      sign,
      startScale,
      startX: e.clientX,
      startY: e.clientY,
      axisX: axis.x,
      axisY: axis.y,
      currentScale: sign * startScale,
      targetMag: baseMag * startScale,
    };
    setDraggingForceId(fc.id);
    setEditingForceId(null);
  };

  const moveMagDrag = (fc: SimForce) => (e: PointerEvent<HTMLButtonElement>) => {
    const d = magDrag.current;
    if (!d || d.forceId !== fc.id) return;
    e.stopPropagation();
    const proj = (e.clientX - d.startX) * d.axisX + (e.clientY - d.startY) * d.axisY;
    const rawScale = d.startScale * Math.pow(2, proj / 90);
    const targetMag = Math.max(1, d.baseMag * rawScale);
    const curSolved = solvedForceMagnitude(fc, d.forceIdx, resultRef.current);
    const nextAbs = Math.max(0.05, Math.min(20, Math.round((targetMag / Math.max(curSolved, 1e-6)) * 100) / 100));
    const nextScale = d.sign * nextAbs;
    d.targetMag = targetMag;
    if (nextScale !== d.currentScale) {
      d.currentScale = nextScale;
      onLiveScale(fc.id, nextScale);
    }
  };

  const endMagDrag = (fc: SimForce) => (e: PointerEvent<HTMLButtonElement>) => {
    const d = magDrag.current;
    if (!d || d.forceId !== fc.id) return;
    e.stopPropagation();
    magDrag.current = null;
    setDraggingForceId(null);
    const finalMag = Math.max(1, Math.round(d.targetMag));
    onCommitScale(fc.id, scaleVec(fc.vector, finalMag));
  };

  const startMoveDrag = (fc: SimForce) => (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    moveDrag.current = { forceId: fc.id, lastHit: null, lastPreviewAt: 0 };
    setMovingForceId(fc.id);
    setEditingForceId(null);
  };

  const moveAnchorDrag = (fc: SimForce) => (e: PointerEvent<HTMLButtonElement>) => {
    const d = moveDrag.current;
    if (!d || d.forceId !== fc.id) return;
    e.stopPropagation();
    const hit = viewport.current?.pickSurface?.(e.clientX, e.clientY, scenario.body) ?? null;
    if (!hit) return;
    d.lastHit = hit;
    const now = performance.now();
    if (now - d.lastPreviewAt >= MOVE_PREVIEW_THROTTLE_MS) {
      d.lastPreviewAt = now;
      onMoveForcePreview(fc.id, hit);
    }
  };

  const endMoveDrag = (fc: SimForce) => (e: PointerEvent<HTMLButtonElement>) => {
    const d = moveDrag.current;
    if (!d || d.forceId !== fc.id) return;
    e.stopPropagation();
    moveDrag.current = null;
    setMovingForceId(null);
    if (d.lastHit) onMoveForceCommit(fc.id, d.lastHit);
  };

  const editingForceIdx = editingForceId ? scenario.forces.findIndex((f) => f.id === editingForceId) : -1;
  const editingForce = editingForceIdx >= 0 ? scenario.forces[editingForceIdx]! : null;
  const editingSolvedForce = editingForce
    ? result?.forces.find((rf) => rf.id === editingForce.id) ?? result?.forces[editingForceIdx]
    : undefined;
  const editingFootprint = editingForce ? describeForceFootprint(editingForce, editingSolvedForce) : null;
  const overloaded = !!live && live.referenceRatio < 1;

  return (
    <div ref={hostRef} className={cn("pointer-events-none absolute inset-0 overflow-hidden", (draggingForceId || movingForceId) && "z-20")} data-testid="sim-annotations">
      <svg className="absolute inset-0 h-full w-full overflow-visible" aria-hidden>
        {scenario.clamps.map((cl) => (
          <g key={cl.id}>
            <line
              ref={(el) => void (getClampDom(cl.id).leader = el)}
              stroke="rgba(226, 241, 255, 0.72)"
              strokeWidth="1.25"
              style={{ visibility: "hidden" }}
            />
            <circle
              ref={(el) => void (getClampDom(cl.id).ring = el)}
              fill="rgba(18, 20, 24, 0.45)"
              stroke="rgba(236, 234, 228, 0.9)"
              strokeWidth="1.5"
              style={{ visibility: "hidden" }}
            />
            <line ref={(el) => void (getClampDom(cl.id).hatch1 = el)} stroke="rgba(236, 234, 228, 0.75)" strokeWidth="1.1" style={{ visibility: "hidden" }} />
            <line ref={(el) => void (getClampDom(cl.id).hatch2 = el)} stroke="rgba(236, 234, 228, 0.75)" strokeWidth="1.1" style={{ visibility: "hidden" }} />
            <line ref={(el) => void (getClampDom(cl.id).hatch3 = el)} stroke="rgba(236, 234, 228, 0.75)" strokeWidth="1.1" style={{ visibility: "hidden" }} />
          </g>
        ))}

        {scenario.forces.map((fc) => {
          const active = draggingForceId === fc.id || movingForceId === fc.id;
          const stroke = active ? "#38bdf8" : "#d946ef";
          return (
            <g key={fc.id}>
              <line
                ref={(el) => void (getForceDom(fc.id).shaft = el)}
                stroke={stroke}
                strokeWidth="3.5"
                strokeLinecap="round"
                style={{ visibility: "hidden", filter: "drop-shadow(0 1px 3px rgba(0,0,0,0.65))" }}
              />
              <polygon
                ref={(el) => void (getForceDom(fc.id).head = el)}
                fill={stroke}
                stroke="#ffffff"
                strokeWidth="1"
                strokeLinejoin="round"
                style={{ visibility: "hidden", filter: "drop-shadow(0 1px 3px rgba(0,0,0,0.65))" }}
              />
            </g>
          );
        })}

        <line
          ref={peakLeader}
          stroke={overloaded ? "#ff6b6b" : "rgba(236, 234, 228, 0.85)"}
          strokeWidth="1.25"
          strokeDasharray="2.5 2.5"
          style={{ visibility: "hidden" }}
        />
        <circle
          ref={peakDot}
          r="3.5"
          fill={overloaded ? "#ff6b6b" : "#f2c14e"}
          stroke="#0b0c0e"
          strokeWidth="1.5"
          style={{ visibility: "hidden" }}
        />
      </svg>

      {scenario.clamps.map((cl) => (
        <div
          key={cl.id}
          ref={(el) => void (getClampDom(cl.id).pill = el)}
          style={{ visibility: "hidden" }}
          className="pointer-events-auto group absolute top-0 left-0 inline-flex items-center gap-1 rounded-full border border-white/60 bg-surface/95 px-2.5 py-0.5 text-meta font-medium text-foreground shadow-lg shadow-black/50 backdrop-blur"
        >
          <span>{cl.label}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemoveClamp(cl.id);
            }}
            title={`Remove clamp "${cl.label}"`}
            aria-label={`Remove clamp ${cl.label}`}
            className="ml-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-dim opacity-60 transition hover:bg-surface-3 hover:text-destructive hover:opacity-100"
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ))}

      {scenario.forces.map((fc, idx) => {
        const active = draggingForceId === fc.id || movingForceId === fc.id;
        const solvedMag = solvedForceMagnitude(fc, idx, result);
        const liveScale = Math.abs(forceScales[idx] ?? 1);
        const liveMag = Math.max(1, Math.round(solvedMag * liveScale));
        return (
          <div key={fc.id}>
            <button
              type="button"
              ref={(el) => void (getForceDom(fc.id).tipDot = el)}
              style={{ visibility: "hidden" }}
              onPointerDown={startMoveDrag(fc)}
              onPointerMove={moveAnchorDrag(fc)}
              onPointerUp={endMoveDrag(fc)}
              onPointerCancel={endMoveDrag(fc)}
              title="Drag across the part to move where this force pushes"
              aria-label={`Move ${fc.label} anchor`}
              className={cn(
                "pointer-events-auto group absolute top-0 left-0 flex size-5 touch-none items-center justify-center rounded-full border border-white/80 bg-surface/90 text-foreground shadow-md",
                movingForceId === fc.id ? "cursor-grabbing border-primary bg-primary text-primary-foreground" : "cursor-move",
              )}
            >
              <MoveIcon className="size-2.5 transition-transform group-hover:scale-110" />
            </button>

            <button
              type="button"
              role="slider"
              aria-label={`${fc.label} force magnitude`}
              aria-valuenow={liveMag}
              aria-valuemin={1}
              aria-valuemax={5000}
              aria-valuetext={`${liveMag} N`}
              ref={(el) => void (getForceDom(fc.id).handle = el)}
              style={{ visibility: "hidden" }}
              onPointerDown={startMagDrag(fc, idx)}
              onPointerMove={moveMagDrag(fc)}
              onPointerUp={endMagDrag(fc)}
              onPointerCancel={endMagDrag(fc)}
              title="Drag along the arrow to scale the load live"
              className={cn(
                "pointer-events-auto group absolute top-0 left-0 z-20 flex size-7 touch-none items-center justify-center rounded-full border-2 bg-white shadow-lg shadow-black/60",
                active ? "cursor-grabbing border-sky-400 text-sky-600" : "cursor-ns-resize border-fuchsia-500 text-fuchsia-700",
              )}
            >
              <ArrowUpDownIcon className="size-3.5 transition-transform group-hover:scale-110" />
            </button>

            <button
              type="button"
              ref={(el) => void (getForceDom(fc.id).pill = el)}
              style={{ visibility: "hidden" }}
              onClick={(e) => {
                e.stopPropagation();
                setEditingForceId((cur) => (cur === fc.id ? null : fc.id));
              }}
              title="Click to edit force value, direction, or label"
              data-testid={`sim-force-pill-${fc.id}`}
              className={cn(
                "pointer-events-auto absolute top-0 left-0 inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-meta font-semibold text-white shadow-lg shadow-black/50 transition-colors",
                active ? "border-sky-300 bg-sky-500/95" : "border-fuchsia-300/80 bg-fuchsia-600/90 hover:bg-fuchsia-500",
              )}
            >
              <span>{fc.label}</span>
              <span className="font-mono tabular-nums">{liveMag} N</span>
            </button>
          </div>
        );
      })}

      <div
        ref={peakPill}
        style={{ visibility: "hidden" }}
        data-testid="sim-peak-callout"
        className={cn(
          "pointer-events-none absolute top-0 left-0 whitespace-nowrap rounded-md border px-2 py-0.5 text-meta font-medium shadow-lg shadow-black/50 backdrop-blur",
          overloaded
            ? "border-destructive/80 bg-surface/95 text-destructive"
            : "border-border-strong bg-surface/95 text-foreground",
        )}
      >
        {live
          ? overloaded
            ? `Peak ${live.peakStressMpa.toFixed(1)} MPa (over ref)`
            : live.singularitySuspected
              ? "Sharp corner (add fillet)"
              : `Peak ${live.peakStressMpa.toFixed(1)} MPa`
          : ""}
      </div>

      {editingForce && (
        <div
          className="pointer-events-auto absolute bottom-16 left-1/2 z-30 flex w-[310px] -translate-x-1/2 flex-col gap-2 rounded-xl border border-border-strong bg-surface/98 p-3 text-meta text-foreground shadow-2xl shadow-black/60 backdrop-blur"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2">
            <input
              type="text"
              value={editingForce.label}
              onChange={(e) => onUpdateForce(editingForce.id, { label: e.target.value })}
              className="min-w-0 flex-1 rounded border border-border bg-surface-2 px-2 py-1 text-meta font-medium text-foreground outline-none focus:border-primary"
              aria-label="Force label"
            />
            <button
              type="button"
              onClick={() => {
                onRemoveForce(editingForce.id);
                setEditingForceId(null);
              }}
              title="Delete this force"
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-dim hover:bg-surface-3 hover:text-destructive"
            >
              <Trash2Icon className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setEditingForceId(null)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-dim hover:bg-surface-3 hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-dim">Load (N)</label>
            <input
              type="number"
              min={1}
              max={50000}
              step={5}
              value={Math.round(vecLength(editingForce.vector))}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) onUpdateForce(editingForce.id, { vector: scaleVec(editingForce.vector, v) });
              }}
              className="w-24 rounded border border-border bg-surface-2 px-2 py-1 font-mono text-meta tabular-nums outline-none focus:border-primary"
            />
            <button
              type="button"
              onClick={() =>
                onUpdateForce(editingForce.id, {
                  vector: [-editingForce.vector[0], -editingForce.vector[1], -editingForce.vector[2]],
                })
              }
              className="cursor-pointer rounded border border-border bg-surface-2 px-2 py-1 text-meta hover:bg-surface-3"
            >
              Flip ±
            </button>
          </div>
          {editingFootprint && (
            <div className="font-mono text-[10.5px] text-dim" data-testid="sim-edit-force-footprint">
              Footprint: {editingFootprint}
            </div>
          )}
          <div className="flex flex-wrap gap-1">
            {AXES.map((ax) => (
              <button
                key={ax.label}
                type="button"
                onClick={() => {
                  const mag = vecLength(editingForce.vector) || 50;
                  onUpdateForce(editingForce.id, { vector: [ax.dir[0] * mag, ax.dir[1] * mag, ax.dir[2] * mag] });
                }}
                className="cursor-pointer rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:border-primary/60 hover:text-foreground"
              >
                {ax.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

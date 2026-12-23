import { MoveHorizontalIcon } from "lucide-react";
import { type PointerEvent, type RefObject, useEffect, useRef, useState } from "react";
import { cn } from "@platform/ui/utils.ts";
import { formatNumber } from "@platform/shared/fmt.ts";
import type { V3 } from "./measure";
import { draggedTo, type Grip, labelAt, useGrips } from "./picked";
import type { ViewportHandle } from "./Viewport";

/**
 * The handles of the face picked, over the part: each a grip out along the
 * way its number moves the face, with the number beside it. Dragged, it
 * turns that number on the queue the sliders use, so a drag is one version
 * and builds as a slider's does; the arrow keys turn it by its step. Set in
 * place as the viewport draws, not by React, as the view turns.
 */

/** How far out of the face a grip stands, px. */
const REACH = 46;
/** Seen nearer end on than this, as a share of its length across the view, a way cannot be dragged along: its grip waits for the view to turn. */
const END_ON = 0.2;

interface Nodes {
  line: SVGLineElement | null;
  grip: HTMLButtonElement | null;
  label: HTMLDivElement | null;
}

interface Drag {
  key: string;
  x: number;
  y: number;
  /** The value it started at, and one mm along its way on the screen then. */
  value: number;
  mm: { x: number; y: number };
}

/** A point on the screen, where one of the part's solid is drawn now. */
export type Place = (at: V3, body: number) => { x: number; y: number } | null;

const along = (at: V3, dir: V3, mm: number): V3 => [at[0] + dir[0] * mm, at[1] + dir[1] * mm, at[2] + dir[2] * mm];

/** Where a grip's face is held, as its value now has moved it, and how one mm along its way looks; null where that is end on. */
function heldAt({ handle, value, body }: Grip, place: Place): { x: number; y: number; mm: { x: number; y: number } } | null {
  const at = along(handle.at, handle.dir, handle.rate * (value - handle.value));
  const on = place(at, body);
  const ways = [handle.dir, [1, 0, 0], [0, 1, 0], [0, 0, 1]].map((dir) => place(along(at, dir as V3, 1), body));
  if (!on || ways.some((w) => !w)) return null;
  const [mm, ...axes] = ways.map((w) => ({ x: w!.x - on.x, y: w!.y - on.y }));
  // Three directions square to each other cover the screen's two, whichever way they are turned: their lengths on it say how long one facing it is.
  const facing = Math.sqrt(axes.reduce((sum, a) => sum + a.x * a.x + a.y * a.y, 0) / 2);
  return Math.hypot(mm!.x, mm!.y) < END_ON * facing ? null : { ...on, mm: mm! };
}

export function Handles({ sessionId, viewport }: { sessionId: string; viewport: RefObject<ViewportHandle | null> }) {
  const grips = useGrips(sessionId);
  const stage = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, Nodes>());
  const held = useRef(new Map<string, { x: number; y: number }>());
  const drag = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);

  useEffect(() => {
    const view = viewport.current;
    if (!view || !grips.length) return;
    view.onFrame((place) => {
      const { clientWidth: w = 0, clientHeight: h = 0 } = stage.current ?? {};
      for (const g of grips) {
        const { line, grip, label } = nodes.current.get(g.key) ?? {};
        if (!line || !grip || !label) continue;
        const at = heldAt(g, place);
        for (const el of [line, grip, label]) el.style.visibility = at ? "" : "hidden";
        if (!at) continue;
        held.current.set(g.key, at.mm);
        const length = Math.hypot(at.mm.x, at.mm.y);
        const way = { x: at.mm.x / length, y: at.mm.y / length };
        const end = { x: at.x + way.x * REACH, y: at.y + way.y * REACH };
        for (const [name, v] of Object.entries({ x1: at.x, y1: at.y, x2: end.x, y2: end.y })) line.setAttribute(name, v.toFixed(1));
        grip.style.transform = `translate(${end.x}px, ${end.y}px) translate(-50%, -50%) rotate(${Math.atan2(way.y, way.x)}rad)`;
        const beside = labelAt(end, way, { w: label.offsetWidth, h: label.offsetHeight }, { w, h });
        label.style.transform = `translate(${beside.x}px, ${beside.y}px) translate(-50%, -50%)`;
      }
    });
    return () => view.onFrame(null);
  }, [viewport, grips]);

  const letGo = (g: Grip, keep: boolean) => {
    if (drag.current?.key !== g.key) return;
    drag.current = null;
    setDragging(null);
    if (keep) g.commit();
    else g.cancel();
  };
  const node = (key: string) => nodes.current.get(key) ?? nodes.current.set(key, { line: null, grip: null, label: null }).get(key)!;
  const grab = (g: Grip) => (e: PointerEvent<HTMLButtonElement>) => {
    const mm = held.current.get(g.key);
    if (e.button !== 0 || !mm) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { key: g.key, x: e.clientX, y: e.clientY, value: g.value, mm };
    setDragging(g.key);
  };
  const move = (g: Grip) => (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (d?.key !== g.key) return;
    const went = ((e.clientX - d.x) * d.mm.x + (e.clientY - d.y) * d.mm.y) / (d.mm.x ** 2 + d.mm.y ** 2);
    const value = draggedTo(g, d.value, went);
    if (value !== g.value) g.turn(value);
  };
  const press = (g: Grip) => (e: React.KeyboardEvent) => {
    const by = e.key === "ArrowUp" || e.key === "ArrowRight" ? 1 : e.key === "ArrowDown" || e.key === "ArrowLeft" ? -1 : 0;
    if (e.key === "Escape" && drag.current) letGo(g, false);
    else if (by) g.turn(draggedTo(g, g.value, by * g.step * (e.shiftKey ? 10 : 1) * g.handle.rate));
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  if (!grips.length) return null;
  return (
    // Over the stage's own buttons while one is dragged, for its number to be read; under them else, for them to be pressed.
    <div ref={stage} className={cn("pointer-events-none absolute inset-0 overflow-hidden", dragging && "z-20")} data-testid="face-handles">
      <svg className="absolute inset-0 h-full w-full" aria-hidden>
        {grips.map((g) => (
          <line key={g.key} ref={(el) => void (node(g.key).line = el)} className="stroke-2 stroke-select" style={{ visibility: "hidden" }} />
        ))}
      </svg>
      {grips.map((g) => (
        <div key={g.key}>
          <button
            type="button"
            role="slider"
            ref={(el) => void (node(g.key).grip = el)}
            aria-label={g.label}
            aria-valuenow={g.value}
            aria-valuemin={g.min}
            aria-valuemax={g.max}
            aria-valuetext={`${formatNumber(g.value)}${g.unit ? ` ${g.unit}` : ""}`}
            title={`Drag to change ${g.label}; the arrow keys turn it by ${formatNumber(g.step)}`}
            onPointerDown={grab(g)}
            onPointerMove={move(g)}
            onPointerUp={() => letGo(g, true)}
            onPointerCancel={() => letGo(g, true)}
            onKeyDown={press(g)}
            onKeyUp={(e) => e.key.startsWith("Arrow") && g.commit()}
            style={{ visibility: "hidden" }}
            className={cn("pointer-events-auto absolute top-0 left-0 flex size-7 touch-none items-center justify-center rounded-full border-2 border-select bg-surface text-select shadow-lg shadow-black/40 outline-none focus-visible:ring-2 focus-visible:ring-select", dragging === g.key ? "cursor-grabbing bg-select text-surface" : "cursor-grab")}
          >
            <MoveHorizontalIcon className="size-4" />
          </button>
          <div
            ref={(el) => void (node(g.key).label = el)}
            style={{ visibility: "hidden" }}
            className={cn("absolute top-0 left-0 whitespace-nowrap rounded-md border bg-surface/95 px-1.5 py-0.5 text-meta shadow", g.limit ? "border-warning text-warning" : "border-border-strong text-foreground")}
            title={g.limit}
          >
            {g.label} <span className="font-mono tabular-nums">{formatNumber(g.value)}</span>
            {g.unit ? ` ${g.unit}` : ""}
          </div>
        </div>
      ))}
    </div>
  );
}

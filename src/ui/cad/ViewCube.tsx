import { useEffect, useRef, type RefObject } from "react";
import * as THREE from "three";
import { cn } from "@platform/ui/utils.ts";
import type { StandardView, ViewportHandle } from "./Viewport";

/**
 * Interactive 3D orientation ViewCube synced to the viewport's live camera
 * quaternion via direct SVG DOM updates (zero React re-renders while orbiting),
 * paired with compact Iso, Persp/Ortho segmented toggle, and Fit controls.
 */

interface FaceDef {
  view: StandardView;
  label: string;
  normal: [number, number, number];
  corners: Array<[number, number, number]>;
}

// Z-up CAD convention matching `STANDARD` in viewportState.ts: front = -Y, right = +X, top = +Z.
const FACES: readonly FaceDef[] = [
  { view: "top", label: "TOP", normal: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { view: "bottom", label: "BOT", normal: [0, 0, -1], corners: [[-1, 1, -1], [1, 1, -1], [1, -1, -1], [-1, -1, -1]] },
  { view: "front", label: "FRONT", normal: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
  { view: "back", label: "BACK", normal: [0, 1, 0], corners: [[1, 1, -1], [-1, 1, -1], [-1, 1, 1], [1, 1, 1]] },
  { view: "right", label: "RIGHT", normal: [1, 0, 0], corners: [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]] },
  { view: "left", label: "LEFT", normal: [-1, 0, 0], corners: [[-1, 1, -1], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1]] },
];

const CX = 40;
const CY = 40;
const SCALE = 21;

interface Props {
  viewport: RefObject<ViewportHandle | null>;
  ortho: boolean;
  onOrtho: (ortho: boolean) => void;
  /** Iso, the projection and Fit under it, where no toolbar has them. */
  tools: boolean;
}

export function ViewCube({ viewport, ortho, onOrtho, tools }: Props) {
  const groups = useRef<Partial<Record<StandardView, SVGGElement | null>>>({});
  const polys = useRef<Partial<Record<StandardView, SVGPolygonElement | null>>>({});
  const texts = useRef<Partial<Record<StandardView, SVGTextElement | null>>>({});

  useEffect(() => {
    const handle = viewport.current;
    if (!handle) return;
    const inv = new THREE.Quaternion();
    const n = new THREE.Vector3();
    const p = new THREE.Vector3();

    const paint = (quat: [number, number, number, number]) => {
      inv.set(quat[0], quat[1], quat[2], quat[3]).invert();
      for (const face of FACES) {
        const g = groups.current[face.view];
        const poly = polys.current[face.view];
        const text = texts.current[face.view];
        if (!g || !poly || !text) continue;
        n.set(...face.normal).applyQuaternion(inv);
        const visible = n.z > 0.04;
        g.style.display = visible ? "" : "none";
        if (!visible) continue;
        let mx = 0;
        let my = 0;
        const pts: string[] = [];
        for (const c of face.corners) {
          p.set(...c).applyQuaternion(inv);
          const sx = CX + p.x * SCALE;
          const sy = CY - p.y * SCALE;
          mx += sx / 4;
          my += sy / 4;
          pts.push(`${sx.toFixed(1)},${sy.toFixed(1)}`);
        }
        poly.setAttribute("points", pts.join(" "));
        const shade = Math.round(22 + Math.max(0, n.z) * 26);
        poly.setAttribute("fill", `rgb(${shade}, ${shade + 4}, ${shade + 11})`);
        // Hide labels on grazing-angle slivers so full face names never overflow their polygon.
        text.style.display = n.z > 0.32 ? "" : "none";
        text.setAttribute("x", mx.toFixed(1));
        text.setAttribute("y", my.toFixed(1));
      }
    };

    handle.onOrientation(paint);
    return () => handle.onOrientation(null);
  }, [viewport]);

  return (
    <div
      data-testid="viewcube"
      className="pointer-events-auto absolute right-3 bottom-3 z-10 flex flex-col items-end gap-1 select-none"
    >
      <div
        className="grid size-[82px] place-items-center rounded-lg border border-border-strong bg-surface/90 shadow-lg shadow-black/35 backdrop-blur"
        title="Click a face to snap to that view"
      >
        <svg viewBox="0 0 80 80" className="size-[78px]">
          {FACES.map((face) => (
            <g
              key={face.view}
              ref={(el) => {
                groups.current[face.view] = el;
              }}
              tabIndex={0}
              onClick={() => viewport.current?.setView(face.view)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  viewport.current?.setView(face.view);
                }
              }}
              className="group cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-ring"
              role="button"
              aria-label={`View ${face.view}`}
            >
              <polygon
                ref={(el) => {
                  polys.current[face.view] = el;
                }}
                stroke="#3c4350"
                strokeWidth="1.15"
                strokeLinejoin="round"
                className="transition-[stroke] group-hover:stroke-primary"
              />
              <text
                ref={(el) => {
                  texts.current[face.view] = el;
                }}
                textAnchor="middle"
                dominantBaseline="central"
                fill="#eceae4"
                fontSize="7.5"
                fontWeight="600"
                fontFamily="var(--font-ui)"
                className="pointer-events-none select-none group-hover:fill-primary"
              >
                {face.label}
              </text>
            </g>
          ))}
        </svg>
      </div>
      {tools && (
        <div className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface/95 p-0.5 text-[11px] shadow-md backdrop-blur">
          <button
            type="button"
            onClick={() => viewport.current?.setView("iso")}
            title="Isometric view"
            className="cursor-pointer rounded px-1.5 py-0.5 font-medium text-muted-foreground hover:bg-surface-3 hover:text-foreground"
          >
            Iso
          </button>
          <div className="inline-flex items-center rounded bg-background p-0.5" role="radiogroup" aria-label="Camera projection">
            <button
              type="button"
              role="radio"
              aria-checked={!ortho}
              onClick={() => onOrtho(false)}
              title="Perspective projection"
              className={cn(
                "cursor-pointer rounded px-1.5 py-0.5 font-medium transition-colors",
                !ortho ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Persp
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={ortho}
              onClick={() => onOrtho(true)}
              title="Orthographic projection"
              className={cn(
                "cursor-pointer rounded px-1.5 py-0.5 font-medium transition-colors",
                ortho ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Ortho
            </button>
          </div>
          <button
            type="button"
            onClick={() => viewport.current?.fit()}
            title="Reframe part in view"
            className="cursor-pointer rounded px-1.5 py-0.5 font-medium text-muted-foreground hover:bg-surface-3 hover:text-foreground"
          >
            Fit
          </button>
        </div>
      )}
    </div>
  );
}

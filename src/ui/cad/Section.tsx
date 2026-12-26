import { useEffect, useState, type RefObject } from "react";
import { DEFAULT_SECTION, SECTION_AXES, sectionLabel, type SectionPlane } from "../../cad/section";
import type { ViewportHandle } from "./Viewport";

/**
 * The section plane's controls: an axis to cut across and a slider along it,
 * spanning the part's bounding box on that axis. Shown while the section is
 * on; it owns the plane, and tells the viewport whenever it moves. The
 * parent re-renders it whenever the geometry changes, so the range follows.
 */
export function SectionControls({ viewport }: { viewport: RefObject<ViewportHandle | null> }) {
  const [plane, setPlane] = useState<SectionPlane>(() => viewport.current?.sectionState().plane ?? DEFAULT_SECTION);
  const bounds = viewport.current?.sectionState().bounds ?? null;
  const i = SECTION_AXES.indexOf(plane.axis);
  const [lo, hi] = bounds ? [bounds.min[i], bounds.max[i]] : [-100, 100];
  // A part that starts at the origin is never cut at its face: the plane sits
  // outside the part's extent, so clamp it back in and let the viewport know.
  useEffect(() => {
    const offset = Math.min(hi, Math.max(lo, plane.offset));
    if (offset !== plane.offset) setPlane({ ...plane, offset });
    else viewport.current?.setSectionPlane(plane);
  }, [plane, lo, hi, viewport]);
  const span = hi - lo || 1;
  return (
    <div data-testid="section-controls" className="flex items-center gap-1.5 rounded-lg border border-border-strong bg-surface/95 px-2.5 py-1.5 shadow-black/30 shadow-lg backdrop-blur text-meta text-foreground">
      {SECTION_AXES.map((axis) => (
        <button
          key={axis}
          onClick={() => setPlane({ ...plane, axis })}
          title={`Cut across ${axis.toUpperCase()}`}
          aria-pressed={plane.axis === axis}
          className={`h-6 cursor-pointer rounded px-2 font-mono uppercase pointer-coarse:size-control ${plane.axis === axis ? "bg-section/25 text-foreground" : "text-muted-foreground hover:text-foreground"}`}
        >
          {axis}
        </button>
      ))}
      <input
        type="range"
        aria-label="section offset"
        min={lo}
        max={hi}
        step={span / 200}
        value={plane.offset}
        onChange={(e) => setPlane({ ...plane, offset: Number(e.target.value) })}
        className="w-24 min-w-0 flex-1 pointer-coarse:h-control"
      />
      <span className="whitespace-nowrap font-mono">{sectionLabel(plane)}</span>
    </div>
  );
}

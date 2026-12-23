import { cn } from "./utils";

/**
 * The drag handle between a rail and the model. Pointer drag or arrow keys;
 * a double click puts the default width back. `edge` is the side of the
 * handle the rail is on, so dragging toward the model always widens it.
 */
export function Resizer({ width, min, max, fallback, edge, label, onWidth }: { width: number; min: number; max: number; fallback: number; edge: "left" | "right"; label: string; onWidth: (w: number) => void }) {
  const clamp = (w: number) => Math.round(Math.min(max, Math.max(min, w)));
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onDoubleClick={() => onWidth(fallback)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        const dir = edge === "left" ? 1 : -1;
        if (e.key === "ArrowRight") onWidth(clamp(width + step * dir));
        else if (e.key === "ArrowLeft") onWidth(clamp(width - step * dir));
        else return;
        e.preventDefault();
      }}
      onPointerDown={(e) => {
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const x0 = e.clientX;
        const w0 = width;
        const move = (ev: PointerEvent) => onWidth(clamp(w0 + (ev.clientX - x0) * (edge === "left" ? 1 : -1)));
        const up = () => {
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", up);
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", up);
      }}
      className={cn("group relative z-10 w-1 shrink-0 cursor-col-resize bg-border transition-colors hover:bg-primary/60 focus-visible:bg-primary")}
    >
      <span className="absolute inset-y-0 -left-1.5 -right-1.5" />
    </div>
  );
}

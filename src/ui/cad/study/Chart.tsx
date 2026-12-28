import { type PointerEvent, useEffect, useId, useRef, useState } from "react";
import { atLimit, figures, goodFor, valueAt, within, withUnit } from "../../../cad/study/reading";
import type { DeclaredStudy, StudyValue } from "../../../cad/study/types";
import { clearest, type Rect, snapToStep, upOf, xTicksOf } from "./scale";

/** Around the plot, px: its numbers at the left, its input's under it. */
const EDGE = { right: 12, top: 16, bottom: 32 };

/** Words over the chart keep the line they are near off themselves. */
const HALO = { paintOrder: "stroke", stroke: "var(--surface)", strokeWidth: 4 } as const;

/** About what some words take on the chart, px: near enough to keep two apart. */
const wide = (words: string) => 6.4 * words.length + 4;

/** Words `x`, `y` px in, standing on that line, that way from it. */
const wordsAt = (words: string, x: number, y: number, way: "start" | "end"): Rect => ({ left: way === "start" ? x : x - wide(words), right: way === "start" ? x + wide(words) : x, top: y - 11, bottom: y + 3 });

/** Format an axis tick number with commas and no float noise. */
const tickText = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 6 });

/** The width an element has, as it changes. */
function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const seen = new ResizeObserver(([e]) => setWidth(Math.round(e!.contentRect.width)));
    seen.observe(ref.current);
    return () => seen.disconnect();
  }, []);
  return [ref, width];
}

/**
 * One of a study's values over its input: its limit as a line with what is
 * past it shaded, and a cursor where the slider stands, which a press or a
 * drag on the chart moves. Where the value does not exist the line stops.
 */
export function Chart({ study, value, x, onX, color, height }: { study: DeclaredStudy; value: StudyValue; x: number; onX: (x: number) => void; color: string; height: number }) {
  const [box, width] = useWidth();
  const [over, setOver] = useState<number | null>(null);
  const clip = useId();
  const { at, input } = study;
  const [from, to] = [at[0]!, at.at(-1)!];
  const { limit } = value;
  const foot = height - EDGE.bottom;
  // Compact charts aim for ~5 Y steps so intermediate and top ticks stay legible without opening Enlarge.
  const yCount = height < 220 ? 5 : Math.max(5, Math.round((foot - EDGE.top) / 48));
  const up = upOf(value.values, limit, yCount);
  const limitYText = limit && !up.off ? tickText(limit.value) : null;
  const maxYChars = Math.max(...up.ticks.map((v) => tickText(v).length), limitYText?.length ?? 0, 1);
  const leftEdge = Math.max(38, Math.min(54, Math.ceil(maxYChars * 6.4) + 12));
  const right = Math.max(leftEdge + 1, width - EDGE.right);
  const px = (v: number) => leftEdge + ((v - from) / (to - from)) * (right - leftEdge);
  const py = (v: number) => foot - ((v - up.lo) / (up.hi - up.lo)) * (foot - EDGE.top);
  const under = xTicksOf(from, to, right - leftEdge);

  let path = "";
  value.values.forEach((v, i) => {
    if (v !== null) path += `${i && value.values[i - 1] !== null ? "L" : "M"}${px(at[i]!).toFixed(1)} ${py(v).toFixed(1)}`;
  });
  // Where it passes its limit, between the samples as where it is read.
  const crossed = goodFor(at, value).flatMap((s) => [s.from, s.to]).filter((c) => c > from && c < to && atLimit(at, value, c));
  const limitAt = limit && !up.off ? py(limit.value) : null;
  const isLimitTick = (v: number) => limitAt !== null && Math.abs(v - limit!.value) <= 1e-6 * Math.max(1, Math.abs(limit!.value));
  const showLimitTick = limitAt !== null && !up.ticks.some(isLimitTick) && up.ticks.every((v) => Math.abs(py(v) - limitAt) >= 12);
  const past = limitAt === null ? null : limit!.side === "max" ? { y: EDGE.top, height: Math.max(0, limitAt - EDGE.top) } : { y: limitAt, height: Math.max(0, foot - limitAt) };

  const read = (e: PointerEvent) => {
    const left = box.current!.getBoundingClientRect().left;
    const raw = from + Math.min(1, Math.max(0, (e.clientX - left - leftEdge) / (right - leftEdge))) * (to - from);
    return snapToStep(raw, from, to, input.start);
  };
  const cursor = over ?? x;
  const now = valueAt(at, value.values, cursor);
  const bad = within(value, now) === false;
  const said = now === null ? "no value" : withUnit(figures(now), value.unit);
  const where = withUnit(figures(cursor), input.unit);
  const [cx, cy] = [px(cursor), now === null ? null : py(now)];
  const level = limitAt === null ? [] : [[leftEdge, limitAt] as const, [right, limitAt] as const];
  const drawn = value.values.flatMap((v, i) => (v === null ? [] : [[px(at[i]!), py(v)] as const]));
  const ways = ["start", "end"] as const;
  const fits = (r: Rect) => r.left >= leftEdge - 2 && r.right <= right + 2 && r.top >= 0 && r.bottom <= foot;
  // The cursor's number stands beside its dot, off what is drawn, and the limit's words stay strictly within the plot bounds.
  const beside = [-12, 20, -28, 36].flatMap((dy) => ways.map((way) => ({ x: cx + (way === "start" ? 10 : -10), y: (cy ?? EDGE.top + 24) + dy, way })));
  const reading = over === null ? said : `${said} at ${where}`;
  const roomy = beside.filter((p) => fits(wordsAt(reading, p.x, p.y, p.way)));
  const here = [[cx, EDGE.top] as const, [cx, foot] as const];
  const fallbackY = Math.min(foot - 4, Math.max(12, (cy ?? EDGE.top + 24) - 12));
  const spots = roomy.length ? roomy : [{ x: cx < (leftEdge + right) / 2 ? leftEdge + 4 : right - 4, y: fallbackY, way: cx < (leftEdge + right) / 2 ? ("start" as const) : ("end" as const) }];
  const number = spots[clearest(spots.map((p) => wordsAt(reading, p.x, p.y, p.way)), [], [drawn, level])]!;
  const limitSaid = limit && `Limit ${withUnit(figures(limit.value), value.unit)}${up.off ? `, far ${up.off === "up" ? "above" : "below"}` : ""}`;
  const limitSpots =
    limitAt === null
      ? ways.map((way) => ({ y: up.off === "up" ? EDGE.top - 5 : foot - 6, way }))
      : [-6, 15].flatMap((dy) => ways.map((way) => ({ y: limitAt + dy, way }))).filter(({ y }) => y - 11 >= 0 && y <= foot);
  // Off-chart limits anchor inside the plot edges; on-chart limits also try beside the cursor, always clamped inside plot width.
  const edgeLimitPlaces = limitSpots.map(({ y, way }) => ({ x: way === "start" ? leftEdge + 4 : right - 4, y, way }));
  const allLimitPlaces = limitAt === null ? edgeLimitPlaces : edgeLimitPlaces.concat(limitSpots.map(({ y, way }) => ({ x: cx + (way === "start" ? 8 : -8), y, way })));
  const fittingLimitPlaces = allLimitPlaces.filter((p) => !limitSaid || fits(wordsAt(limitSaid, p.x, p.y, p.way)));
  const limitPlaces = fittingLimitPlaces.length ? fittingLimitPlaces : edgeLimitPlaces.filter((p) => p.way === "end");
  const limitWords = limitSaid && limitPlaces[clearest(limitPlaces.map((p) => wordsAt(limitSaid, p.x, p.y, p.way)), [wordsAt(reading, number.x, number.y, number.way)], [drawn, here])];
  const label = `${value.label} against ${input.label.toLowerCase()}: ${said} at ${where}${limitSaid ? `, ${limitSaid.toLowerCase()}` : ""}`;

  return (
    <div
      ref={box}
      data-testid="study-chart"
      role="img"
      aria-label={label}
      className="relative cursor-ew-resize touch-pan-y select-none"
      style={{ height }}
      onPointerDown={(e) => {
        if (e.button) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setOver(null);
        onX(read(e));
      }}
      onPointerMove={(e) => (e.buttons ? onX(read(e)) : e.pointerType === "mouse" && setOver(read(e)))}
      onPointerLeave={() => setOver(null)}
    >
      {width > 0 && (
        <svg width={width} height={height} className="block overflow-visible text-[11px]" aria-hidden>
          <clipPath id={clip}>
            <rect x={leftEdge} y={EDGE.top - 3} width={right - leftEdge} height={foot - EDGE.top + 6} />
          </clipPath>
          {past && <rect x={leftEdge} width={right - leftEdge} {...past} className="fill-destructive/10" />}
          {up.ticks.map((v) => (
            <g key={v}>
              <line x1={leftEdge} x2={right} y1={py(v)} y2={py(v)} className={v === up.lo ? "stroke-border-strong" : "stroke-border"} />
              <text x={leftEdge - 8} y={py(v)} dy="0.32em" textAnchor="end" className={isLimitTick(v) ? "fill-destructive font-medium tabular-nums" : "fill-dim tabular-nums"}>
                {tickText(v)}
              </text>
            </g>
          ))}
          {showLimitTick && (
            <text x={leftEdge - 8} y={limitAt!} dy="0.32em" textAnchor="end" className="fill-destructive font-medium tabular-nums">
              {limitYText}
            </text>
          )}
          {under.map((v, i) => (
            <text key={v} x={px(v)} y={foot + 13} textAnchor={i === 0 ? "start" : i === under.length - 1 ? "end" : "middle"} className="fill-dim tabular-nums">
              {tickText(v)}
            </text>
          ))}
          <text x={(leftEdge + right) / 2} y={foot + 27} textAnchor="middle" className="fill-muted-foreground">
            {input.label}
            {input.unit && ` (${withUnit("", input.unit).trim()})`}
          </text>
          {limitAt !== null && <line x1={leftEdge} x2={right} y1={limitAt} y2={limitAt} strokeWidth={1.5} strokeDasharray="6 4" className="stroke-destructive" />}
          <g clipPath={`url(#${clip})`}>
            <path d={path} fill="none" stroke={color} strokeWidth={2.25} strokeLinejoin="round" strokeLinecap="round" />
          </g>
          {crossed.map((c) => (
            <circle key={c} cx={px(c)} cy={limitAt ?? 0} r={4} strokeWidth={1.75} className="fill-surface stroke-destructive" />
          ))}
          {limitWords && (
            <text x={limitWords.x} y={limitWords.y} textAnchor={limitWords.way} className={up.off ? "fill-muted-foreground" : "fill-foreground font-medium"} style={HALO}>
              {limitSaid}
            </text>
          )}
          {over !== null && <line x1={px(x)} x2={px(x)} y1={EDGE.top} y2={foot} className="stroke-border-strong" />}
          <line x1={cx} x2={cx} y1={EDGE.top} y2={foot} className={over === null ? "stroke-foreground/55" : "stroke-foreground/30"} />
          {cy !== null && <circle cx={cx} cy={cy} r={5.5} fill={bad ? "var(--danger)" : color} strokeWidth={2} className="stroke-surface" />}
          <text x={number.x} y={number.y} textAnchor={number.way} className="fill-foreground font-semibold text-[12px]" style={HALO}>
            {said}
            {over !== null && <tspan className="fill-muted-foreground font-normal"> at {where}</tspan>}
          </text>
        </svg>
      )}
    </div>
  );
}

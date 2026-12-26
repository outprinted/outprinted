import { type PointerEvent, useEffect, useId, useRef, useState } from "react";
import { atLimit, figures, goodFor, valueAt, within, withUnit } from "../../../cad/study/reading";
import type { DeclaredStudy, StudyValue } from "../../../cad/study/types";
import { clearest, type Rect, stepOf, ticksOf, upOf } from "./scale";

/** Around the plot, px: its numbers at the left, its input's under it. */
const EDGE = { left: 44, right: 14, top: 18, bottom: 38 };

/** Words over the chart keep the line they are near off themselves. */
const HALO = { paintOrder: "stroke", stroke: "var(--surface)", strokeWidth: 4 } as const;

/** About what some words take on the chart, px: near enough to keep two apart. */
const wide = (words: string) => 6.4 * words.length + 4;

/** Words `x`, `y` px in, standing on that line, that way from it. */
const wordsAt = (words: string, x: number, y: number, way: "start" | "end"): Rect => ({ left: way === "start" ? x : x - wide(words), right: way === "start" ? x + wide(words) : x, top: y - 11, bottom: y + 3 });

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
  const right = Math.max(EDGE.left + 1, width - EDGE.right);
  const foot = height - EDGE.bottom;
  const up = upOf(value.values, limit, Math.max(3, Math.round((foot - EDGE.top) / 42)));
  const px = (v: number) => EDGE.left + ((v - from) / (to - from)) * (right - EDGE.left);
  const py = (v: number) => foot - ((v - up.lo) / (up.hi - up.lo)) * (foot - EDGE.top);
  const under = ticksOf(from, to, stepOf(from, to, Math.max(3, Math.round((right - EDGE.left) / 64))));

  let path = "";
  value.values.forEach((v, i) => {
    if (v !== null) path += `${i && value.values[i - 1] !== null ? "L" : "M"}${px(at[i]!).toFixed(1)} ${py(v).toFixed(1)}`;
  });
  // Where it passes its limit, between the samples as where it is read.
  const crossed = goodFor(at, value).flatMap((s) => [s.from, s.to]).filter((c) => c > from && c < to && atLimit(at, value, c));
  const limitAt = limit && !up.off ? py(limit.value) : null;
  const past = limitAt === null ? null : limit!.side === "max" ? { y: EDGE.top, height: Math.max(0, limitAt - EDGE.top) } : { y: limitAt, height: Math.max(0, foot - limitAt) };

  const read = (e: PointerEvent) => {
    const left = box.current!.getBoundingClientRect().left;
    return from + Math.min(1, Math.max(0, (e.clientX - left - EDGE.left) / (right - EDGE.left))) * (to - from);
  };
  const cursor = over ?? x;
  const now = valueAt(at, value.values, cursor);
  const bad = within(value, now) === false;
  const said = now === null ? "no value" : withUnit(figures(now), value.unit);
  const where = withUnit(figures(cursor), input.unit);
  const [cx, cy] = [px(cursor), now === null ? null : py(now)];
  const level = limitAt === null ? [] : [[EDGE.left, limitAt] as const, [right, limitAt] as const];
  const drawn = value.values.flatMap((v, i) => (v === null ? [] : [[px(at[i]!), py(v)] as const]));
  const ways = ["start", "end"] as const;
  const fits = (r: Rect) => r.left >= EDGE.left - 4 && r.right <= right + 4 && r.top >= 2 && r.bottom <= foot;
  // The cursor's number stands beside its dot, off what is drawn, and the limit's words on its own line, off both and off the cursor.
  const beside = [-12, 20, -28, 36].flatMap((dy) => ways.map((way) => ({ x: cx + (way === "start" ? 10 : -10), y: (cy ?? EDGE.top + 24) + dy, way })));
  const reading = over === null ? said : `${said} at ${where}`;
  const roomy = beside.filter((p) => fits(wordsAt(reading, p.x, p.y, p.way)));
  const here = [[cx, EDGE.top] as const, [cx, foot] as const];
  const spots = roomy.length ? roomy : beside.slice(0, 1);
  const number = spots[clearest(spots.map((p) => wordsAt(reading, p.x, p.y, p.way)), [], [drawn, level])]!;
  const limitSaid = limit && `Limit ${withUnit(figures(limit.value), value.unit)}${up.off ? `, far ${up.off === "up" ? "above" : "below"}` : ""}`;
  const limitSpots = limitAt === null ? ways.map((way) => ({ y: up.off === "up" ? EDGE.top - 6 : foot - 6, way })) : [-6, 15].flatMap((dy) => ways.map((way) => ({ y: limitAt + dy, way }))).filter(({ y }) => y - 11 > EDGE.top - 8 && y < foot);
  // At either end of its line, or beside the cursor where that stands in the way.
  const limitPlaces = limitSpots
    .map(({ y, way }) => ({ x: way === "start" ? EDGE.left + 6 : right - 4, y, way }))
    .concat(limitSpots.map(({ y, way }) => ({ x: cx + (way === "start" ? 8 : -8), y, way })))
    .filter((p) => !limitSaid || fits(wordsAt(limitSaid, p.x, p.y, p.way)) || up.off);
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
            <rect x={EDGE.left} y={EDGE.top - 3} width={right - EDGE.left} height={foot - EDGE.top + 6} />
          </clipPath>
          {past && <rect x={EDGE.left} width={right - EDGE.left} {...past} className="fill-destructive/10" />}
          {up.ticks.map((v) => (
            <g key={v}>
              <line x1={EDGE.left} x2={right} y1={py(v)} y2={py(v)} className={v === up.lo ? "stroke-border-strong" : "stroke-border"} />
              <text x={EDGE.left - 8} y={py(v)} dy="0.32em" textAnchor="end" className="fill-dim tabular-nums">
                {v.toLocaleString("en-US", { maximumFractionDigits: 6 })}
              </text>
            </g>
          ))}
          {under.map((v) => (
            <text key={v} x={px(v)} y={foot + 15} textAnchor="middle" className="fill-dim tabular-nums">
              {v.toLocaleString("en-US", { maximumFractionDigits: 6 })}
            </text>
          ))}
          <text x={(EDGE.left + right) / 2} y={foot + 31} textAnchor="middle" className="fill-muted-foreground">
            {input.label}
            {input.unit && ` (${input.unit})`}
          </text>
          {limitAt !== null && <line x1={EDGE.left} x2={right} y1={limitAt} y2={limitAt} strokeWidth={1.5} strokeDasharray="6 4" className="stroke-destructive" />}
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

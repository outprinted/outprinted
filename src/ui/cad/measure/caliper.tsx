import { useId } from "react";
import type { SheetStep } from "../../../cad/measure/types";

/**
 * How to hold the caliper, drawn once: one small picture for each way a
 * measuring sheet asks for a size (its step's `tool`), shown beside the
 * picture of where. The workpiece is hatched graphite, the caliper brushed
 * steel in the text color, and where the jaws or the rod touch it red
 * (`--mark`), as the line on the part is. A person who has never held a
 * caliper reads where the jaws or rod meet the part off the drawing faster
 * than off the words.
 */

type Tool = NonNullable<SheetStep["tool"]>;

const HOW: Record<Tool, string> = {
  outside: "Outside jaws: close them across the outer faces until they touch.",
  inside: "Inside jaws: place them inside the opening and expand until they touch.",
  depth: "Depth rod: rest the caliper base on the rim and slide the rod to the bottom.",
  step: "Step faces: rest the upper jaw end on the top face and slide down to the lower face.",
  ruler: "Ruler or tape: align 0 with one edge and read at the other.",
};

const STEEL = "color-mix(in srgb, currentColor 11%, var(--surface))";
const PART = { fill: "var(--surface-3)", stroke: "var(--text-dim)", strokeWidth: 1.15 };

/** Red glowing contact dot at a touching surface. */
function Touch({ x, y, r = 3.2 }: { x: number; y: number; r?: number }) {
  return (
    <>
      <circle cx={x} cy={y} r={r * 1.85} fill="var(--mark)" fillOpacity={0.22} />
      <circle cx={x} cy={y} r={r} fill="var(--mark)" />
    </>
  );
}

/** Digital slider carriage for horizontal caliper views (`outside` and `inside`). */
function Slider({ x, y }: { x: number; y: number }) {
  return (
    <g>
      {/* Locking thumbscrew on top, knurled thumb roller tucked underneath. */}
      <rect x={x + 28} y={y - 4} width="12" height="4" rx="1" fill={STEEL} stroke="currentColor" strokeWidth="1.1" />
      <line x1={x + 32} y1={y - 4} x2={x + 32} y2={y} stroke="currentColor" strokeWidth="0.8" strokeOpacity="0.5" />
      <line x1={x + 36} y1={y - 4} x2={x + 36} y2={y} stroke="currentColor" strokeWidth="0.8" strokeOpacity="0.5" />

      <rect x={x + 54} y={y + 28} width="13" height="5.5" rx="2.75" fill={STEEL} stroke="currentColor" strokeWidth="1.1" />
      <line x1={x + 58} y1={y + 28.5} x2={x + 58} y2={y + 33} stroke="currentColor" strokeWidth="0.8" strokeOpacity="0.5" />
      <line x1={x + 61} y1={y + 28.5} x2={x + 61} y2={y + 33} stroke="currentColor" strokeWidth="0.8" strokeOpacity="0.5" />
      <line x1={x + 64} y1={y + 28.5} x2={x + 64} y2={y + 33} stroke="currentColor" strokeWidth="0.8" strokeOpacity="0.5" />

      <rect x={x} y={y} width="70" height="29" rx="4" fill="var(--surface-2)" stroke="currentColor" strokeWidth="1.35" />
      <rect x={x + 9} y={y + 5} width="52" height="14" rx="1.8" fill="var(--bg)" stroke="var(--text-muted)" strokeWidth="1" />
      {/* Glass sheen and unit mark alone — no digits that could be mistaken for a reading. */}
      <path d={`M${x + 15} ${y + 18} L${x + 21} ${y + 6} M${x + 21} ${y + 18} L${x + 25} ${y + 10}`} stroke="currentColor" strokeOpacity="0.14" strokeWidth="1.4" strokeLinecap="round" />
      <text x={x + 57} y={y + 15.5} textAnchor="end" fontFamily="var(--font-code)" fontSize="6" fill="currentColor" opacity="0.45">mm</text>
      <circle cx={x + 19} cy={y + 24} r="1.6" fill="var(--text-dim)" />
      <circle cx={x + 35} cy={y + 24} r="1.6" fill="var(--text-dim)" />
      <circle cx={x + 51} cy={y + 24} r="1.6" fill="var(--text-dim)" />
    </g>
  );
}

/** Graduated scale ticks along a horizontal beam from `from` to `to`, skipping the slider. */
function BeamTicks({ y, ranges }: { y: number; ranges: ReadonlyArray<readonly [number, number]> }) {
  const ticks: React.ReactNode[] = [];
  for (const [start, end] of ranges) {
    for (let x = start, i = 0; x <= end; x += 5, i++) {
      const len = i % 10 === 0 ? 7 : i % 5 === 0 ? 5.5 : 4;
      ticks.push(<line key={x} x1={x} y1={y} x2={x} y2={y + len} />);
    }
  }
  return <g stroke="currentColor" strokeOpacity="0.55" strokeWidth="0.9">{ticks}</g>;
}

const DRAWINGS: Record<Tool, (hatch: string) => React.ReactNode> = {
  outside: (hatch) => (
    <>
      <rect x="46" y="64" width="78" height="44" rx="2" {...PART} />
      <rect x="46" y="64" width="78" height="44" rx="2" fill={hatch} />

      <rect x="235" y="39" width="15" height="3" rx="0.8" fill={STEEL} stroke="var(--text-muted)" strokeWidth="1" />

      {/* Inactive upper jaws kept quiet so the eye goes to the lower jaws clamping the part. */}
      <g opacity="0.45">
        <path d="M46 34 V14 L47.5 14 C50 22 53 28 57 34 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
        <path d="M124 34 V14 L122.5 14 C120 22 117 28 113 34 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
      </g>

      <path d="M25.5 34 H233 A2 2 0 0 1 235 36 V45 A2 2 0 0 1 233 47 H49 A3 3 0 0 0 46 50 V116 L43.5 117 C33 114 27 104 26 90 L24 36 A2 2 0 0 1 25.5 34 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <BeamTicks y={34} ranges={[[56, 121], [196, 226]]} />
      <path d="M124 47 H144 L142 90 C141 104 135 114 126.5 117 L124 116 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <Slider x={122} y={25} />

      <line x1="46" y1="65" x2="46" y2="107" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <line x1="124" y1="65" x2="124" y2="107" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <Touch x={46} y={86} />
      <Touch x={124} y={86} />
    </>
  ),
  inside: (hatch) => (
    <>
      {/* An opening in section above the beam so the small upper jaws reach up into it cleanly. */}
      <path d="M26 12 H158 V50 H128 V24 H56 V50 H26 Z" {...PART} strokeLinejoin="round" />
      <path d="M26 12 H158 V50 H128 V24 H56 V50 H26 Z" fill={hatch} />

      <rect x="235" y="70" width="15" height="3" rx="0.8" fill={STEEL} stroke="var(--text-muted)" strokeWidth="1" />

      <g opacity="0.45">
        <path d="M36 78 H56 V119 L53.5 120 C44 117 39 109 38 98 L36 78 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
        <path d="M128 78 H146 L144 98 C143 109 138 117 130.5 120 L128 119 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
      </g>

      <path d="M37.5 65 H56 V28 L58 28 C61 42 64 54 70 65 H233 A2 2 0 0 1 235 67 V76 A2 2 0 0 1 233 78 H37.5 A1.5 1.5 0 0 1 36 76.5 V66.5 A1.5 1.5 0 0 1 37.5 65 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <BeamTicks y={65} ranges={[[74, 114], [201, 226]]} />
      <path d="M128 65 V28 L126 28 C123 42 120 54 114 65 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <Slider x={125} y={57} />

      <g stroke="var(--mark)" strokeOpacity="0.7" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <line x1="70" y1="38" x2="114" y2="38" strokeDasharray="2.5 2.5" />
        <polyline points="74,35 70,38 74,41" />
        <polyline points="110,35 114,38 110,41" />
      </g>

      <line x1="56" y1="28" x2="56" y2="49" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <line x1="128" y1="28" x2="128" y2="49" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <Touch x={56} y={38} />
      <Touch x={128} y={38} />
    </>
  ),
  depth: (hatch) => (
    <>
      {/* A pocket in section; the caliper stands vertically on the rim and its rod slides to the floor. */}
      <path d="M24 68 H108 V110 H162 V68 H236 V122 H24 Z" {...PART} strokeLinejoin="round" />
      <path d="M24 68 H108 V110 H162 V68 H236 V122 H24 Z" fill={hatch} />

      <rect x="96" y="4" width="18" height="64" rx="1" fill={STEEL} stroke="currentColor" strokeWidth="1.35" />
      <g stroke="currentColor" strokeOpacity="0.55" strokeWidth="0.9">
        <line x1="96" y1="45" x2="103" y2="45" />
        <line x1="96" y1="50" x2="100" y2="50" />
        <line x1="96" y1="55" x2="100" y2="55" />
        <line x1="96" y1="60" x2="100" y2="60" />
        <line x1="96" y1="65" x2="102" y2="65" />
      </g>

      <rect x="85" y="18" width="4.5" height="9" rx="1" fill={STEEL} stroke="currentColor" strokeWidth="1.1" />
      <rect x="120.5" y="27" width="5.5" height="11" rx="2.75" fill={STEEL} stroke="currentColor" strokeWidth="1.1" />
      <rect x="89.5" y="5" width="31" height="36" rx="3.8" fill="var(--surface-2)" stroke="currentColor" strokeWidth="1.35" />
      <rect x="95" y="11" width="14" height="24" rx="1.6" fill="var(--bg)" stroke="var(--text-muted)" strokeWidth="1" />
      <path d="M97 21 L107 15 M97 28 L104 24" stroke="currentColor" strokeOpacity="0.15" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="114.5" cy="15" r="1.4" fill="var(--text-dim)" />
      <circle cx="114.5" cy="23" r="1.4" fill="var(--text-dim)" />
      <circle cx="114.5" cy="31" r="1.4" fill="var(--text-dim)" />

      <rect x="112" y="68" width="3.2" height="42" rx="0.5" fill="currentColor" />

      <g stroke="var(--mark)" strokeOpacity="0.7" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <line x1="132" y1="76" x2="132" y2="101" strokeDasharray="2.5 2.5" />
        <polyline points="129,97 132,101 135,97" />
      </g>

      <line x1="96" y1="68" x2="108" y2="68" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <Touch x={102} y={68} r={3} />
      <line x1="108.5" y1="110" x2="118.7" y2="110" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <Touch x={113.6} y={110} />
    </>
  ),
  step: (hatch) => (
    <>
      {/* Held vertically at the step edge: slider shoulder rests on the upper face, fixed head end on the lower. */}
      <path d="M24 68 H118 V102 H236 V122 H24 Z" {...PART} strokeLinejoin="round" />
      <path d="M24 68 H118 V102 H236 V122 H24 Z" fill={hatch} />

      <path d="M118 6 A1.5 1.5 0 0 1 119.5 4.5 H130.5 A1.5 1.5 0 0 1 132 6 V86 H166 L167 88 C164 96 156 101 144 102 H119.5 A1.5 1.5 0 0 1 118 100.5 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <g stroke="currentColor" strokeOpacity="0.55" strokeWidth="0.9">
        <line x1="118" y1="11" x2="124" y2="11" />
        <line x1="118" y1="16" x2="122" y2="16" />
        <line x1="118" y1="21" x2="122" y2="21" />
        <line x1="118" y1="73" x2="122" y2="73" />
        <line x1="118" y1="78" x2="124" y2="78" />
        <line x1="118" y1="83" x2="122" y2="83" />
        <line x1="118" y1="88" x2="122" y2="88" />
        <line x1="118" y1="93" x2="122" y2="93" />
      </g>

      <path d="M132 52 H144 C156 53 164 58 167 66 L166 68 H132 Z" fill={STEEL} stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" opacity="0.6" />

      <rect x="140" y="34" width="4.5" height="9" rx="1" fill={STEEL} stroke="currentColor" strokeWidth="1.1" />
      <rect x="108" y="29" width="5" height="9" rx="2.5" fill={STEEL} stroke="currentColor" strokeWidth="1.1" />
      <path d="M100 68 V56 H112 V29 A3.5 3.5 0 0 1 115.5 25.5 H136.5 A3.5 3.5 0 0 1 140 29 V64.5 A3.5 3.5 0 0 1 136.5 68 Z" fill="var(--surface-2)" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <rect x="117" y="32" width="13" height="25" rx="1.6" fill="var(--bg)" stroke="var(--text-muted)" strokeWidth="1" />
      <path d="M119 42 L128 37 M119 49 L125 46" stroke="currentColor" strokeOpacity="0.15" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="135" cy="36" r="1.35" fill="var(--text-dim)" />
      <circle cx="135" cy="44" r="1.35" fill="var(--text-dim)" />
      <circle cx="135" cy="52" r="1.35" fill="var(--text-dim)" />

      <g stroke="var(--mark)" strokeOpacity="0.65" strokeWidth="1.1" strokeLinecap="round" fill="none">
        <line x1="178" y1="68" x2="178" y2="102" strokeDasharray="2.5 2.5" />
        <line x1="173" y1="68" x2="183" y2="68" />
        <line x1="173" y1="102" x2="183" y2="102" />
      </g>

      <line x1="100" y1="68" x2="118" y2="68" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <Touch x={109} y={68} />
      <line x1="119" y1="102" x2="144" y2="102" stroke="var(--mark)" strokeWidth="2.4" strokeLinecap="round" />
      <Touch x={131} y={102} />
    </>
  ),
  ruler: (hatch) => (
    <>
      <rect x="34" y="68" width="156" height="40" rx="2" {...PART} />
      <rect x="34" y="68" width="156" height="40" rx="2" fill={hatch} />

      {/* Steel rule resting flush on the workpiece edge with ticks along the reading side. */}
      <rect x="26" y="40" width="212" height="28" rx="2.5" fill={STEEL} stroke="currentColor" strokeWidth="1.35" />
      <line x1="28" y1="43" x2="236" y2="43" stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" />
      <circle cx="226" cy="54" r="3.2" fill="var(--surface)" stroke="currentColor" strokeOpacity="0.6" strokeWidth="1" />

      <g stroke="currentColor" strokeWidth="1">
        {Array.from({ length: 31 }, (_, i) => {
          const x = 34 + i * 6;
          const major = i % 10 === 0;
          const mid = !major && i % 5 === 0;
          const top = i === 0 ? 54 : major ? 55 : mid ? 58 : 62;
          return <line key={i} x1={x} y1={68} x2={x} y2={top} strokeWidth={i === 0 ? 1.3 : 1} strokeOpacity={major ? 1 : mid ? 0.8 : 0.55} />;
        })}
      </g>
      <text x="34" y="51" textAnchor="middle" fontFamily="var(--font-code)" fontSize="9" fontWeight="600" fill="currentColor">0</text>

      <line x1="34" y1="54" x2="34" y2="108" stroke="var(--mark)" strokeWidth="1.3" strokeDasharray="2.5 2.5" strokeOpacity="0.7" />
      <line x1="190" y1="50" x2="190" y2="108" stroke="var(--mark)" strokeWidth="1.3" strokeDasharray="2.5 2.5" strokeOpacity="0.7" />
      <Touch x={34} y={68} />
      <Touch x={190} y={68} />
    </>
  ),
};

/** The drawing for a step's tool, with the move in words under it; nothing for a step that names no tool. */
export function CaliperDrawing({ tool }: { tool?: SheetStep["tool"] }) {
  const hatchId = useId();
  if (!tool) return null;
  return (
    <figure className="flex flex-col items-center gap-2 rounded-md border border-border bg-surface p-3" aria-label={`How: ${HOW[tool]}`}>
      <svg viewBox="0 0 260 132" className="h-auto w-full max-w-[300px] text-foreground" role="img" aria-hidden="true">
        <defs>
          <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="currentColor" strokeOpacity="0.07" strokeWidth="1" />
          </pattern>
        </defs>
        {DRAWINGS[tool](`url(#${hatchId})`)}
      </svg>
      <figcaption className="text-center text-meta text-muted-foreground">{HOW[tool]}</figcaption>
    </figure>
  );
}

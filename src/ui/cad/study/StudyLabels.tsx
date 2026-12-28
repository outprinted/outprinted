import { useEffect, useRef } from "react";
import { cn } from "@platform/ui/utils.ts";
import type { V3 } from "../measure";
import type { CutScene } from "./cutScene";
import { layLabels, type Side } from "./labels";
import { INPUT_COLOR, type StudyPiece } from "./pieces";

/** What a piece's name on the stage says after it: a value of it, whether that is past its limit, and where on the piece it is, where the study says so. */
export interface Saying {
  value: string;
  past: boolean;
  spot?: V3;
}

/** The study's input on the stage, among the pieces' names. */
const INPUT = "input";

/**
 * The names of the pieces a study is about, over the cut, each with a line
 * to its piece and the value it is at, and the study's input where the cut
 * shows it. Placed as each frame of the scene is drawn, past React, so they
 * stay on their pieces as the view turns.
 */
export function StudyLabels({
  cut,
  lit,
  active,
  says,
  input,
  onPoint,
  onPick,
  phone,
}: {
  cut: CutScene;
  lit: string | null;
  active: string | null;
  says: ReadonlyMap<string, Saying>;
  input: { label: string; value: string };
  onPoint: (piece: StudyPiece | null) => void;
  onPick: (piece: StudyPiece) => void;
  phone: boolean;
}) {
  const pills = useRef(new Map<string, HTMLDivElement>());
  const lines = useRef(new Map<string, SVGGElement>());
  const all = useRef<HTMLDivElement>(null);
  const sides = useRef(new Map<string, Side>());
  useEffect(() => {
    cut.onFrame = ({ anchors, input: at, faces, box }) => {
      const root = all.current;
      if (!root) return;
      root.style.opacity = anchors.length || at.length ? "1" : "0";
      const { clientWidth: width, clientHeight: height } = root;
      const named = [...anchors, ...(at.length ? [{ key: INPUT, at }] : [])];
      const labels = named.flatMap((a) => {
        const pill = pills.current.get(a.key);
        return pill ? [{ ...a, width: pill.offsetWidth, height: pill.offsetHeight }] : [];
      });
      for (const l of layLabels(labels, box, { left: 8, right: width - 8, top: 8, bottom: height - (phone ? 66 : 72) }, sides.current, faces)) {
        sides.current.set(l.key, l.side);
        const of = labels.find((a) => a.key === l.key)!;
        pills.current.get(l.key)!.style.transform = `translate(${Math.round(l.left)}px, ${Math.round(l.top)}px)`;
        // From the middle of the side that faces the part, on whole pixels, and straight where it is near straight, so no line has a step in it.
        const upright = l.side === "top" || l.side === "bottom";
        const [x, y] = [upright ? Math.round(l.left + of.width / 2) + 0.5 : l.side === "left" ? l.left + of.width : l.left, upright ? (l.side === "top" ? l.top + of.height : l.top) : Math.round(l.top + of.height / 2) + 0.5];
        const out = l.side === "left" || l.side === "top" ? 12 : -12;
        const end = { x: upright && Math.abs(l.to.x - x) < 2 ? x : l.to.x, y: !upright && Math.abs(l.to.y - y) < 2 ? y : l.to.y };
        const [casing, line, dot] = lines.current.get(l.key)!.children as unknown as [SVGPolylineElement, SVGPolylineElement, SVGCircleElement];
        for (const drawn of [casing, line]) drawn.setAttribute("points", `${x},${y} ${upright ? x : x + out},${upright ? y + out : y} ${end.x},${end.y}`);
        dot.setAttribute("cx", String(end.x));
        dot.setAttribute("cy", String(end.y));
      }
    };
    return () => {
      cut.onFrame = undefined;
    };
  }, [cut, phone]);
  // A value's number is as wide as it is: what it says anew is laid out anew.
  useEffect(() => cut.stand(new Map([...says].flatMap(([key, { spot }]) => (spot ? [[key, spot] as const] : [])))), [cut, says, input.value]);
  const keep = <E extends Element>(map: Map<string, E>, key: string) => (el: E | null) => {
    if (el) map.set(key, el);
    else map.delete(key);
  };
  const names = [
    ...cut.anchors.map(({ piece }) => ({ key: piece.key, name: piece.name, color: piece.color, piece, said: says.get(piece.key) })),
    ...(cut.drawsInput ? [{ key: INPUT, name: input.label, color: INPUT_COLOR, piece: null, said: { value: input.value, past: false } }] : []),
  ];
  const focus = lit ?? active;
  return (
    <div ref={all} className="absolute inset-0 overflow-hidden opacity-0 transition-opacity duration-300" data-testid="study-labels">
      <svg className="absolute inset-0 size-full" aria-hidden>
        {names.map(({ key, color, piece, said }) => {
          const strong = focus === key;
          const faded = lit ? lit !== key : Boolean(active && piece && active !== key);
          return (
            <g key={key} ref={keep(lines.current, key)} className={cn("transition-opacity", lit && lit !== key ? "opacity-25" : faded && "opacity-55")}>
              {/* Dark along both sides, as it goes over light pieces and the dark between them. */}
              <polyline fill="none" strokeWidth={strong ? 5 : 4} className="stroke-background/80" strokeLinejoin="round" />
              <polyline fill="none" strokeWidth={strong ? 2 : 1.5} className="stroke-foreground" strokeLinejoin="round" />
              <circle r={strong ? 4 : 3.5} fill={said?.past ? "var(--danger)" : color} strokeWidth={1.5} className="stroke-foreground" />
            </g>
          );
        })}
      </svg>
      {names.map(({ key, name, color, piece, said }) => {
        const strong = focus === key;
        const soft = !lit && Boolean(active && piece && active !== key);
        return (
          <div
            key={key}
            ref={keep(pills.current, key)}
            data-testid={piece ? "study-label" : "study-label-input"}
            onClick={() => piece && onPick(piece)}
            onPointerEnter={(e) => piece && e.pointerType === "mouse" && onPoint(piece)}
            onPointerLeave={() => piece && onPoint(null)}
            className={cn(
              "pointer-events-auto absolute top-0 left-0 flex items-center gap-1.5 whitespace-nowrap rounded-md border bg-surface/95 shadow-black/40 shadow-lg backdrop-blur transition-[opacity,border-color]",
              piece && "cursor-pointer",
              strong && "z-10",
              phone ? "max-w-36 px-1.5 py-0.5 text-meta" : "max-w-[min(26rem,calc(100%-24px))] px-2.5 py-1",
              said?.past ? (strong ? "border-destructive ring-1 ring-destructive/50" : "border-destructive/50") : strong ? "border-foreground/85 ring-1 ring-foreground/35" : "border-border-strong",
              lit && lit !== key ? "opacity-45" : soft && "opacity-55",
            )}
          >
            <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: said?.past ? "var(--danger)" : color }} />
            <span className="truncate text-foreground/85">{name}</span>
            {said && !phone && <span className={cn("font-semibold tabular-nums", said.past ? "text-destructive" : "text-foreground")}>{said.value}</span>}
          </div>
        );
      })}
    </div>
  );
}

import { type RefObject, useEffect, useRef, useState } from "react";
import { cn } from "@platform/ui/utils.ts";
import { plural } from "@platform/shared/fmt.ts";
import type { ExplodeMap } from "../../cad/pieces";
import type { ExplodeSlider } from "../../cad/shared";
import type { ViewportHandle } from "./Viewport";

/**
 * An assembly taken apart, in the viewport where the user is looking: the
 * toolbar's Explode pulls it apart and puts it together, and while it is
 * apart a card under the toolbar says how far, with a slider for it. It is a
 * view, not an edit: the server renders the assembly pulled apart once per
 * program version and works out how each body moves (see explode.ts), the
 * page fetches that the first time it is asked for, and from then on the
 * viewport moves the vertices itself (apart.ts) — every step instant, the
 * program untouched, the export as written. The model is told nothing; looking is
 * not changing.
 */
interface Props {
  /** What can move the program as it stands (CadView.programMotion): an edit that changes it puts the assembly together as soon as it is made, a color leaves it. */
  programMotion: string;
  /** The assembly's slider (CadView `explode`); none, nothing to take apart. */
  explode: ExplodeSlider | undefined;
  /** Changes whenever the viewport drops what it derived from the part for new geometry (Viewport onEpoch): Hardware's too, which stays as far apart as the pieces were. */
  epoch: string | null;
  viewport: RefObject<ViewportHandle | null>;
  /** The part is on the stage as it is edited: under another tab it stands together, and is as it was once back. */
  showing: boolean;
}

/** How far it comes apart as it is first asked to, as a share of the whole way: enough to see between the pieces, near enough to see where they go. */
const FIRST = 0.66;
/** How long it takes to come apart or go together where the button asks, ms; the slider is followed as it moves. */
const TAKES_MS = 800;

export function useExplode({ programMotion, explode, epoch, viewport, showing }: Props) {
  const [on, setOn] = useState(false);
  /** Where the slider stands, kept as it is switched off and on; none until it is moved. */
  const [value, setValue] = useState<number | null>(null);
  const [preparing, setPreparing] = useState(false);
  const { min, max, value: rest } = explode ?? { min: 0, max: 1, value: 0 };
  const apart = value ?? min + (max - min) * FIRST;
  const target = on && showing ? apart : rest;

  // Another program: what was pulled apart is of the old one.
  useEffect(() => {
    setOn(false);
    setValue(null);
  }, [programMotion]);

  /** Where the viewport has it now, and of which geometry. */
  const at = useRef({ value: rest, epoch });
  /** Moved by the slider: shown there at once, where the button's way is a short move. */
  const dragged = useRef(false);
  const loading = useRef<{ epoch: string; map: Promise<ExplodeMap | null> } | null>(null);
  useEffect(() => {
    const anew = at.current.epoch !== epoch;
    if (anew) at.current = { value: rest, epoch };
    const view = viewport.current;
    if (!explode || !epoch || !view || at.current.value === target) return;
    let gone = false;
    let raf = 0;
    const put = (v: number) => {
      at.current.value = v;
      view.setExplode(v);
    };
    const go = () => {
      const from = at.current.value;
      if (anew || dragged.current || !showing || matchMedia("(prefers-reduced-motion: reduce)").matches) return put(target);
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / TAKES_MS);
        put(t === 1 ? target : from + (target - from) * t * t * (3 - 2 * t));
        if (t < 1) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    };
    const going = loading.current?.epoch === epoch ? loading.current.map : view.loadExplode();
    loading.current = { epoch, map: going };
    setPreparing(true);
    void going.then((map) => {
      // Not come: asked for again the next time it is moved.
      if (!map && loading.current?.map === going) loading.current = null;
      if (gone) return;
      setPreparing(false);
      if (map) go();
    });
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
      setPreparing(false);
    };
  }, [target, epoch, showing, !!explode]);

  return {
    offered: !!explode,
    on: on && !!explode,
    preparing,
    range: explode,
    value: apart,
    toggle: () => {
      dragged.current = false;
      setOn(!on);
    },
    move: (v: number) => {
      dragged.current = true;
      setOn(true);
      setValue(v);
    },
  };
}

/** How far apart it is, as a share of the way and with a slider for it. */
export function ExplodeCard({ exploded, pieces, busy }: { exploded: ReturnType<typeof useExplode>; /** How many pieces come apart, Hardware's among them while it is drawn. */ pieces: number; busy: boolean }) {
  const { range, value, preparing, move } = exploded;
  if (!range) return null;
  return (
    <label className="flex items-center gap-2.5 rounded-lg border border-border-strong bg-surface/95 px-2.5 py-1.5 shadow-black/30 shadow-lg backdrop-blur text-meta" title="A temporary view: the program and its exports are unchanged.">
      <span className="font-medium text-foreground">Explode</span>
      <input type="range" aria-label="explode" min={range.min} max={range.max} step={range.step} value={value} disabled={busy} onChange={(e) => move(Number(e.target.value))} className="w-28 min-w-0 flex-1 disabled:opacity-40 pointer-coarse:h-control" />
      <span className={cn("min-w-9 text-right font-mono text-foreground", preparing && "animate-pulse")}>{Math.round(((value - range.min) / (range.max - range.min)) * 100)} %</span>
      {pieces > 1 && <span className="text-muted-foreground">{preparing ? "preparing…" : plural(pieces, "piece")}</span>}
    </label>
  );
}

import { Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { UnfoldVerticalIcon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { ExplodeMap } from "../../cad/pieces";
import type { ExplodeSlider } from "../../cad/shared";
import type { ViewportHandle } from "./Viewport";

/**
 * An assembly's take-apart slider, in the viewport where the user is looking.
 * Dragging it is a view, not an edit:
 * the server renders the assembly pulled apart once per program version and
 * works out how each body moves (see explode.ts), the page fetches that the
 * first time the slider moves, and from then on the viewport moves the
 * vertices itself — every step instant, the program
 * untouched, the export as written. The model is told nothing; looking is
 * not changing. Where the stage is narrow its word is its icon, and
 * narrower still (ViewportToolbar `Room`, as on a phone) the slider is
 * folded into one Explode button that opens it, both forms kept, so a
 * panel open stays open as the toolbar finds its room.
 */
interface Props {
  /** What can move the program as it stands (CadView.programMotion): an edit that changes it starts the slider over as soon as it is made, a color leaves it. */
  programMotion: string;
  /** The assembly's slider (CadView `explode`); none, no control. */
  explode: ExplodeSlider | undefined;
  /** Something is being rendered or built; the map for this program is not final yet. */
  busy: boolean;
  /** The pieces by name, counted pulled apart (the document's view), once the server has them. */
  pieces: string[];
  /** Total visible body/piece count override when Hardware is drawn. */
  totalCount?: number;
  /** Changes whenever the viewport drops what it derived from the part for new geometry (Viewport onEpoch): the pulled-apart mesh is fetched again. */
  epoch: string | null;
  viewport: RefObject<ViewportHandle | null>;
  /** The toolbar's words are hidden (ViewportToolbar `Room`). */
  compact: boolean;
  /** The slider is folded into its button. */
  folded: boolean;
  /** What its panel stays inside: the stage. */
  boundary: HTMLElement | null;
}

export function ExplodeControl({ programMotion, explode, busy, pieces, totalCount, epoch, viewport, compact, folded, boundary }: Props) {
  const [map, setMap] = useState<ExplodeMap | null>(null);
  const [value, setValue] = useState<number | null>(null);
  const [preparing, setPreparing] = useState(false);
  const fetched = useRef(0);
  /** Where the slider was moved to while the map was on its way: shown once it arrives. */
  const wanted = useRef<number | null>(null);

  // New geometry on screen: the old map no longer fits it, and a new one is fetched when the slider next moves.
  useEffect(() => {
    fetched.current++;
    setMap(null);
    setValue(null);
    setPreparing(false);
  }, [programMotion, epoch]);

  /** Fetch the geometry pulled apart; only the latest fetch counts, and it shows the slider's latest value. */
  const load = async () => {
    const my = ++fetched.current;
    setPreparing(true);
    try {
      const m = (await viewport.current?.loadExplode()) ?? null;
      if (my !== fetched.current) return;
      setMap(m);
      if (m && wanted.current !== null) viewport.current?.setExplode(wanted.current);
    } finally {
      if (my === fetched.current) setPreparing(false);
    }
  };

  if (!explode) return null;
  const range = explode;
  const shown = value ?? explode.value;
  const split = shown !== (map?.rest ?? explode.value);

  const move = (v: number) => {
    setValue(v);
    wanted.current = v;
    if (map) viewport.current?.setExplode(v);
    else if (!preparing) void load();
  };

  const shownCount = map ? map.names.length : (totalCount ?? pieces.length);
  const title = `An assembly of ${shownCount || "several"} separate pieces${pieces.length && shownCount === pieces.length ? `: ${pieces.join(", ")}` : ""}. Drag to pull them apart; drag back to see it assembled. A temporary view: the program and its exports are unchanged.`;
  /** The slider and what it shows, which on the row are words the toolbar hides where it is compact. */
  const slider = (words: boolean) => (
    <>
      <input type="range" aria-label="explode" min={range.min} max={range.max} step={range.step} value={shown} disabled={busy || !epoch} onChange={(e) => move(Number(e.target.value))} className="w-24 min-w-0 disabled:opacity-40" />
      <span className={cn("font-mono", words ? "min-w-[4.5rem]" : "sr-only", preparing && "animate-pulse")}>{preparing ? "preparing…" : shownCount > 1 ? `${shownCount} pieces · view` : "view only"}</span>
    </>
  );

  return (
    <>
      <span className="mx-0.5 h-5 w-px bg-border" />
      <label className={cn("h-7 items-center gap-2 rounded-md px-2 text-meta", folded ? "hidden" : "flex", split ? "bg-primary/15 text-foreground ring-1 ring-primary/40 ring-inset" : "text-muted-foreground")} title={title}>
        {compact && <UnfoldVerticalIcon className={cn("size-3.5", preparing && "animate-pulse")} />}
        <span className={cn("font-medium", compact && "sr-only")}>Explode</span>
        {slider(!compact)}
      </label>
      <Popover
        className={folded ? undefined : "hidden"}
        label={
          <span className={cn("inline-flex h-7 cursor-pointer items-center rounded-md px-2.5 text-meta hover:bg-surface-3 hover:text-foreground pointer-coarse:h-control", split ? "bg-primary/15 text-foreground ring-1 ring-primary/40 ring-inset" : "text-muted-foreground")}>
            <UnfoldVerticalIcon className="size-3.5" />
            <span className="sr-only">Explode</span>
          </span>
        }
        title={title}
        align="end"
        panelClassName="min-w-0"
        boundary={boundary}
      >
        <label className="flex items-center gap-3 px-1.5 py-1 text-meta text-muted-foreground">
          <span className="font-medium text-foreground">Explode</span>
          {slider(true)}
        </label>
      </Popover>
    </>
  );
}

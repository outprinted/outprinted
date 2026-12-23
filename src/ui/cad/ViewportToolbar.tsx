import { Button } from "@platform/ui/button.tsx";
import { MenuItem, Popover } from "@platform/ui/popover.tsx";
import { BoxIcon, CameraIcon, CheckIcon, EllipsisIcon, EyeIcon, EyeOffIcon, ImageIcon, MousePointer2Icon, PencilIcon, RulerIcon, ScanIcon, SparklesIcon, SplineIcon, SplitSquareHorizontalIcon, VideoIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { StandardView, ViewMode, ViewportHandle } from "./Viewport";

/**
 * Capture's picture and orbit clip of the model alone, saved as files named
 * `fileName`: the menu's items, and the message box's /picture and /clip.
 * `recording` is on while the clip is made.
 */
export function useCapture(viewport: RefObject<ViewportHandle | null>, fileName: string, what: { /** The program moves: the orbit clip plays its motions. */ moves: boolean; /** The program has an explode slider: the orbit clip pulls it apart. */ explodes: boolean }) {
  const [recording, setRecording] = useState(false);
  const save = (blob: Blob | null, ext: string) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement("a"), { href: url, download: `${fileName}.${ext}` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return {
    recording,
    picture: () => void viewport.current?.screenshot().then((b) => save(b, "png")),
    clip: () => {
      setRecording(true);
      void viewport.current
        ?.recordOrbit(what)
        .then((b) => save(b, "mp4"))
        .finally(() => setRecording(false));
    },
  };
}
type Capture = ReturnType<typeof useCapture>;

/**
 * The toolbar's controls that go into More where the row has no room for
 * them, the least used first: Capture, taken once a session if at all and
 * by the message box's /picture and /clip too; Play's speed, slower only to
 * watch a motion; the standard views, which orbiting mostly does; Finishes,
 * a look switched once; the drawings shown or hidden, now and then; Fit,
 * once the part is lost from view; which motion Play plays, each of which
 * Move moves by hand too; and the section cut. Select, Measure and Draw,
 * Hardware, Explode, Play and its Stop, and Move stay on the row.
 */
const GIVES_WAY = ["capture", "speed", "view", "finishes", "drawings", "fit", "motion", "section"] as const;
type GivesWay = (typeof GIVES_WAY)[number];

/** How the toolbar has room for the stage's own controls as it draws them now (`controls`). */
export interface Room {
  /** The stage is too narrow for the toolbar's words: each control is its icon, its name kept for screen readers. */
  compact: boolean;
  /** Explode's slider is folded into its one button, which opens it. */
  folded: boolean;
  /** The control is in More, not on the row. */
  inMore: (id: GivesWay) => boolean;
  /** Where in More's panel, while it is open, a control the stage draws puts its rows. */
  slot: (id: GivesWay) => HTMLElement | null;
  /** Closes More, after a pick in it. */
  close: () => void;
  /** What the toolbar's panels stay inside: the stage, so none opens over a rail. */
  boundary: HTMLElement | null;
}

/** A few of More's rows under their name: the standard views, Capture, Play's motions and its speed. */
export function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <div aria-hidden className="px-2.5 pt-2 pb-1 text-dim text-meta">
        {label}
      </div>
      {children}
    </div>
  );
}

/**
 * How far the toolbar gives way to the stage's width, measured on the stage
 * itself rather than the window: step 0 is every control with its words;
 * each step after hides more, the words first, until the row fits. The row
 * and the stage are watched (ResizeObserver); a row that no longer fits
 * takes the next step at once, before the page paints, and one that might
 * fit with less hidden tries the step before and keeps it where it fits,
 * except while More is open, whose panel would close under the person. A
 * change of the row's words (`words`: Capture's "Recording…" while a clip is
 * made) looks again too: the longer word could take a step that its words,
 * hidden then, gave no resize to take back.
 */
function useRoom(steps: number, moreOpen: boolean, words: string) {
  const row = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState(0);
  const [tick, setTick] = useState(0);
  /** The row or the stage changed size since the row was last looked at: a step back may fit. */
  const resized = useRef(true);
  /** Trying the step before: the step it came from, gone back to where that one does not fit. */
  const from = useRef<number | null>(null);
  useEffect(() => {
    const el = row.current;
    const stage = el?.parentElement;
    if (!el || !stage) return;
    const seen = new ResizeObserver(() => {
      resized.current = true;
      setTick((t) => t + 1);
    });
    seen.observe(el);
    seen.observe(stage);
    return () => seen.disconnect();
  }, []);
  useEffect(() => {
    if (moreOpen) return;
    resized.current = true;
    setTick((t) => t + 1);
  }, [moreOpen, words]);
  useLayoutEffect(() => {
    const el = row.current;
    // Out of sight (a phone's other view): nothing to fit until it shows again.
    if (!el?.clientWidth) return;
    if (step > steps) return setStep(steps);
    const over = el.scrollWidth > el.clientWidth;
    if (from.current !== null) {
      if (over) {
        setStep(from.current);
        from.current = null;
      } else if (step > 0) {
        from.current = step;
        setStep(step - 1);
      } else from.current = null;
      return;
    }
    const look = resized.current;
    resized.current = false;
    if (over) {
      if (step < steps) setStep(step + 1);
    } else if (look && step > 0 && !moreOpen) {
      from.current = step;
      setStep(step - 1);
    }
  }, [step, tick, steps, moreOpen]);
  return { row, step: Math.min(step, steps) };
}

/**
 * The viewport's tools in one row, whatever the stage's width: what a click
 * does (select, measure, draw), the section cut, Finishes where the
 * part's pieces have them, the drawings shown or hidden where the part has
 * any, how the part is framed, Capture, and the stage's own
 * controls (`controls`: Hardware, Explode, Play, Move). Each tool shows when
 * it is on. Where the stage is too narrow for them all (`useRoom`), the
 * words hide first, each control keeping its name for screen readers; then
 * Explode's slider folds into its button; then the least used go into More
 * at the row's end, one at a time (`GIVES_WAY`). Its panels open over the
 * stage, never a rail (`boundary`). The contextual hint for the active tool
 * sits over the model's bottom edge.
 */
export function ViewportToolbar({
  mode,
  onMode,
  section,
  onSection,
  finishes,
  drawings,
  ortho,
  onOrtho,
  viewport,
  capture,
  disabled,
  canDraw = !disabled,
  inkVisible = false,
  boundary,
  has,
  controls,
}: {
  mode: ViewMode;
  onMode: (m: ViewMode) => void;
  section: boolean;
  onSection: () => void;
  /** Finishes, where the part has one to show: whether they are on, and the switch. */
  finishes?: { on: boolean; onChange: (on: boolean) => void };
  /** The drawings on the part, where it has any: whether this page shows them, and the switch. */
  drawings?: { shown: boolean; onChange: (shown: boolean) => void };
  /** Camera projection: orthographic when true, perspective when false. */
  ortho?: boolean;
  onOrtho?: (ortho: boolean) => void;
  viewport: RefObject<ViewportHandle | null>;
  capture: Capture;
  disabled?: boolean;
  /** Whether standalone drawing and camera views are active even without a built part. */
  canDraw?: boolean;
  /** Whether visible drawings exist on the canvas (enables Screenshot without a built part). */
  inkVisible?: boolean;
  /** The stage, which the toolbar's panels stay inside. */
  boundary: HTMLElement | null;
  /** What the stage's own controls draw that gives way: Explode's slider, Play's speed and the menu of which motion it plays. */
  has: { explode: boolean; speed: boolean; motion: boolean };
  controls?: (room: Room) => ReactNode;
}) {
  const { recording } = capture;
  const present = GIVES_WAY.filter((id) => (id === "finishes" ? !!finishes : id === "drawings" ? !!drawings : id === "speed" || id === "motion" ? has[id] : true));
  const [moreOpen, setMoreOpen] = useState(false);
  const folds = has.explode ? 1 : 0;
  const captureWord = recording ? "Recording…" : "Capture";
  const { row, step } = useRoom(1 + folds + present.length, moreOpen, captureWord);
  const compact = step >= 1;
  const folded = has.explode && step >= 2;
  const more = present.slice(0, Math.max(0, step - 1 - folds));
  const inMore = (id: GivesWay) => more.includes(id);
  useEffect(() => {
    if (!more.length) setMoreOpen(false);
  }, [more.length]);
  /** The places in More's open panel the stage's controls put their rows in, by control. */
  const [slots, setSlots] = useState<Partial<Record<GivesWay, HTMLElement | null>>>({});
  const slotRefs = useRef(new Map<GivesWay, (el: HTMLElement | null) => void>());
  const slotFor = (id: GivesWay) => {
    let put = slotRefs.current.get(id);
    if (!put) {
      put = (el) => setSlots((s) => (s[id] === el ? s : { ...s, [id]: el }));
      slotRefs.current.set(id, put);
    }
    return put;
  };
  const close = () => setMoreOpen(false);
  const word = (text: string) => <span className={compact ? "sr-only" : undefined}>{text}</span>;

  const tools: Array<{ id: ViewMode; label: string; icon: typeof RulerIcon; title: string; disabled?: boolean }> = [
    { id: "select", label: "Select", icon: MousePointer2Icon, title: "Select faces to point the model at them. Shift-click adds a face.", disabled },
    { id: "measure", label: "Measure", icon: RulerIcon, title: "Click an edge for its length or diameter, two edges for angle and gap, two points for their distance; on a part built exact, a round face for its diameter or radius. Esc clears.", disabled },
    { id: "draw", label: "Draw", icon: PencilIcon, title: "Draw in 3D — on the part or on a blank canvas: ink and labels that stay where you put them as the view turns, kept with the document for you and the model to see until you erase them. Right-drag orbits; on a touch screen, two fingers. Esc finishes.", disabled: !canDraw },
  ];
  const views: Array<[StandardView, string]> = [["iso", "Isometric"], ["front", "Front"], ["back", "Back"], ["left", "Left"], ["right", "Right"], ["top", "Top"], ["bottom", "Bottom"]];
  const said = {
    section: "Cut the part open on a plane to see walls and cavities",
    finishes: "Show each piece in its finish — paint, chrome, glass — as a picture of the object, without the feature lines",
    drawings: "Show or hide the drawings, on this page only",
    fit: disabled ? "Fit the sketch in view" : "Fit the whole part in view",
    view: "Look from a standard direction",
    capture: disabled ? "Save a picture of your sketch — no panels, no conversation" : "Save a picture or a short clip of the model alone — no panels, no conversation",
    picture: disabled ? "Your sketch as you see it now" : "The model as you see it now, without selection or measurement",
    clip: "Six seconds turning once, looking down from about 30° whatever your view: a mechanism plays its motion, then an assembly comes apart and back",
  };
  const viewDisabled = disabled && !canDraw;
  const fitDisabled = disabled && !canDraw;
  const captureDisabled = disabled && !inkVisible;
  const moreDisabled = !more.some((id) => {
    if (id === "view") return !viewDisabled;
    if (id === "fit") return !fitDisabled;
    if (id === "capture") return !captureDisabled;
    if (id === "drawings") return !!canDraw;
    return !disabled;
  });
  const trigger = (on = false, off = false) => `inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 font-medium text-meta hover:bg-surface-3 hover:text-foreground pointer-coarse:h-control ${on ? "text-primary" : "text-muted-foreground"} ${off ? "opacity-40" : ""}`;
  const onOff = (on: boolean) => on && <CheckIcon className="ml-auto size-4 text-primary" />;
  const viewItems = (done: () => void) => (
    <>
      {views.map(([id, name]) => (
        <MenuItem
          key={id}
          onSelect={() => {
            viewport.current?.setView(id);
            done();
          }}
        >
          <BoxIcon className="size-4 text-muted-foreground" />
          {name}
        </MenuItem>
      ))}
      {(compact || mode === "draw") && onOrtho && (
        <>
          <div className="my-1 h-px bg-border" role="separator" />
          <MenuItem
            pressed={!ortho}
            onSelect={() => {
              onOrtho(false);
              done();
            }}
          >
            Perspective
            {onOff(!ortho)}
          </MenuItem>
          <MenuItem
            pressed={!!ortho}
            onSelect={() => {
              onOrtho(true);
              done();
            }}
          >
            Orthographic
            {onOff(!!ortho)}
          </MenuItem>
        </>
      )}
    </>
  );
  const captureItems = (done: () => void) => (
    <>
      <MenuItem
        hint={said.picture}
        disabled={captureDisabled}
        onSelect={() => {
          done();
          capture.picture();
        }}
      >
        <ImageIcon className="size-4 text-muted-foreground" />
        Screenshot (PNG)
      </MenuItem>
      <MenuItem
        hint={said.clip}
        disabled={disabled || recording}
        onSelect={() => {
          done();
          capture.clip();
        }}
      >
        <VideoIcon className="size-4 text-muted-foreground" />
        Orbit clip (video)
      </MenuItem>
    </>
  );

  return (
    <div ref={row} className="pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-border bg-surface/95 p-1 shadow-lg shadow-black/30 backdrop-blur [scrollbar-width:none] *:shrink-0" role="toolbar" aria-label="Viewport tools">
      <div className="flex items-center gap-0.5" role="radiogroup" aria-label="What a click does">
        {tools.map((t) => (
          <Button key={t.id} size="sm" variant={mode === t.id && !t.disabled ? "active" : "ghost"} role="radio" aria-checked={mode === t.id && !t.disabled} title={t.title} onClick={() => onMode(t.id)} disabled={t.disabled}>
            <t.icon />
            {word(t.label)}
          </Button>
        ))}
      </div>
      <span className="mx-0.5 h-5 w-px bg-border" />
      {!inMore("section") && (
        <Button size="sm" variant={section ? "active" : "ghost"} aria-pressed={section} onClick={onSection} title={said.section} disabled={disabled}>
          <SplitSquareHorizontalIcon />
          {word("Section")}
        </Button>
      )}
      {finishes && !inMore("finishes") && (
        <Button size="sm" variant={finishes.on ? "active" : "ghost"} aria-pressed={finishes.on} onClick={() => finishes.onChange(!finishes.on)} title={said.finishes} disabled={disabled}>
          <SparklesIcon />
          {word("Finishes")}
        </Button>
      )}
      {drawings && !inMore("drawings") && (
        <Button size="sm" variant="ghost" aria-pressed={drawings.shown} onClick={() => drawings.onChange(!drawings.shown)} title={said.drawings} disabled={!canDraw}>
          {drawings.shown ? <SplineIcon /> : <EyeOffIcon />}
          {word("Drawings")}
        </Button>
      )}
      {!inMore("fit") && (
        <Button size="sm" variant="ghost" onClick={() => viewport.current?.fit()} title={said.fit} disabled={fitDisabled}>
          <ScanIcon />
          {word("Fit")}
        </Button>
      )}
      {!inMore("view") && (
        <Popover
          disabled={viewDisabled}
          label={
            <span className={trigger(false, viewDisabled)}>
              <EyeIcon className="size-3.5" />
              {word("View")}
            </span>
          }
          title={said.view}
          panelClassName="min-w-44"
          boundary={boundary}
        >
          {(done) => viewItems(done)}
        </Popover>
      )}
      {!inMore("capture") && (
        <Popover
          disabled={captureDisabled}
          label={
            <span className={trigger(recording, captureDisabled)}>
              <CameraIcon className="size-3.5" />
              {word(captureWord)}
            </span>
          }
          title={said.capture}
          panelClassName="min-w-64"
          boundary={boundary}
        >
          {(done) => captureItems(done)}
        </Popover>
      )}
      {controls?.({ compact, folded, inMore, slot: (id) => slots[id] ?? null, close, boundary })}
      {more.length > 0 && (
        <Popover
          disabled={moreDisabled}
          label={
            <span className={trigger(false, moreDisabled)}>
              <EllipsisIcon className="size-3.5" />
              <span className="sr-only">More</span>
            </span>
          }
          title={`More of the viewport's tools, which the stage has no room for: ${more.map((id) => ({ capture: "Capture", speed: "Play's speed", view: "the standard views", finishes: "Finishes", drawings: "the drawings shown", fit: "Fit", motion: "which motion Play plays", section: "Section" })[id]).join(", ")}`}
          align="end"
          panelClassName="min-w-64"
          open={moreOpen}
          onOpenChange={setMoreOpen}
          boundary={boundary}
        >
          {(done) => (
            <>
              {inMore("section") && (
                <MenuItem
                  pressed={section}
                  hint={said.section}
                  disabled={disabled}
                  onSelect={() => {
                    done();
                    onSection();
                  }}
                >
                  <SplitSquareHorizontalIcon className="size-4 text-muted-foreground" />
                  Section
                  {onOff(section)}
                </MenuItem>
              )}
              {finishes && inMore("finishes") && (
                <MenuItem
                  pressed={finishes.on}
                  hint={said.finishes}
                  disabled={disabled}
                  onSelect={() => {
                    done();
                    finishes.onChange(!finishes.on);
                  }}
                >
                  <SparklesIcon className="size-4 text-muted-foreground" />
                  Finishes
                  {onOff(finishes.on)}
                </MenuItem>
              )}
              {drawings && inMore("drawings") && (
                <MenuItem
                  pressed={drawings.shown}
                  hint={said.drawings}
                  disabled={!canDraw}
                  onSelect={() => {
                    done();
                    drawings.onChange(!drawings.shown);
                  }}
                >
                  <SplineIcon className="size-4 text-muted-foreground" />
                  Drawings
                  {onOff(drawings.shown)}
                </MenuItem>
              )}
              {inMore("fit") && (
                <MenuItem
                  hint={said.fit}
                  disabled={fitDisabled}
                  onSelect={() => {
                    done();
                    viewport.current?.fit();
                  }}
                >
                  <ScanIcon className="size-4 text-muted-foreground" />
                  Fit
                </MenuItem>
              )}
              {inMore("view") && <MenuGroup label="View">{viewItems(done)}</MenuGroup>}
              {inMore("capture") && <MenuGroup label={recording ? "Capture · recording…" : "Capture"}>{captureItems(done)}</MenuGroup>}
              {inMore("motion") && <div ref={slotFor("motion")} />}
              {inMore("speed") && <div ref={slotFor("speed")} />}
            </>
          )}
        </Popover>
      )}
    </div>
  );
}

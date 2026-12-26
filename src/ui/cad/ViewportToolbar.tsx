import { Button } from "@platform/ui/button.tsx";
import { MenuItem, Popover } from "@platform/ui/popover.tsx";
import { AlertTriangleIcon, BoxIcon, CheckIcon, ChevronDownIcon, EllipsisIcon, ImageIcon, ListTreeIcon, type LucideIcon, RotateCcwIcon, ScanIcon, VideoIcon } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { StandardView, ViewportHandle } from "./Viewport";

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

/** A view of the part switched on and off: on the row, or in More. */
export interface Switch {
  id: string;
  label: string;
  icon: LucideIcon;
  on: boolean;
  onChange: (on: boolean) => void;
  /** What it does, in a sentence. */
  about: string;
  disabled?: boolean;
  /** On its way: the icon pulses. */
  busy?: boolean;
  /** On, and not come: said beside it. */
  fault?: { said: string; about: string };
}

/**
 * What goes into More where the row has no room, the least used first:
 * Play's speed, slower only to watch a motion; which motion Play plays, each
 * of which Move moves by hand too; the standard views, which orbiting mostly
 * does; then the row's switches, the last first. Reset view, Explode, Play
 * and its Stop, Move and Parts stay on the row.
 */
type GivesWay = "speed" | "motion" | "view" | `switch:${string}`;

/** How the toolbar has room for the stage's own controls as it draws them now (`controls`). */
export interface Room {
  /** The control is in More, not on the row. */
  inMore: (id: "speed" | "motion") => boolean;
  /** Where in More's panel, while it is open, a control the stage draws puts its rows. */
  slot: (id: "speed" | "motion") => HTMLElement | null;
  /** Closes More, after a pick in it. */
  close: () => void;
  /** What the toolbar's panels stay inside: the stage, so none opens over a rail. */
  boundary: HTMLElement | null;
}

/** A few of More's rows under their name: the ways to show the part, the standard views, Capture, Play's motions and its speed. */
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
 * itself rather than the window: step 0 is every control, with the words of
 * those that have them; each step after hides more, the words first, until
 * the row fits. The row and the stage are watched (ResizeObserver); a row
 * that no longer fits takes the next step at once, before the page paints,
 * and one that might fit with less hidden tries the step before and keeps it
 * where it fits, except while More is open, whose panel would close under
 * the person. A change of the row's words (`words`: Hardware's "not drawn")
 * looks again too: they could take a step that, once they are gone, gave no
 * resize to take back.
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
 * The editor's tools in one row at the stage's top right, whatever its
 * width: the view put back, and the ways to look (`views`); how the part is
 * shown — Explode, Section, X-ray, Hardware (`switches`); the stage's own
 * controls (`controls`: Play, Move); More, with the ways to show it that are
 * asked for now and then (`more`) and Capture; and the Parts Tree. Each is
 * its icon, named on hover and for screen readers, and shows when it is on.
 * Where the stage is too narrow for them all (`useRoom`) the row's words
 * hide, then the least used go into More, one at a time (`GivesWay`). Its
 * panels open over the stage, never a rail (`boundary`). What a click on the
 * part does is the dock's, at the stage's foot (EditorDock.tsx).
 */
export function ViewportToolbar({
  switches,
  more: always,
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
  parts,
}: {
  switches: readonly Switch[];
  more: readonly Switch[];
  /** Camera projection: orthographic when true, perspective when false. */
  ortho: boolean;
  onOrtho: (ortho: boolean) => void;
  viewport: RefObject<ViewportHandle | null>;
  capture: Capture;
  disabled?: boolean;
  /** Whether standalone drawing and camera views are active even without a built part. */
  canDraw?: boolean;
  /** Whether visible drawings exist on the canvas (enables Screenshot without a built part). */
  inkVisible?: boolean;
  /** The stage, which the toolbar's panels stay inside. */
  boundary: HTMLElement | null;
  /** What the stage's own controls draw that gives way: Play's speed and the menu of which motion it plays. */
  has: { speed: boolean; motion: boolean };
  controls?: (room: Room) => ReactNode;
  /** The Parts Tree, where the part has named pieces. */
  parts?: { open: boolean; onOpen: (open: boolean) => void };
}) {
  const { recording } = capture;
  const present: GivesWay[] = [...(has.speed ? ["speed" as const] : []), ...(has.motion ? ["motion" as const] : []), "view", ...switches.map((s): GivesWay => `switch:${s.id}`).reverse()];
  const [moreOpen, setMoreOpen] = useState(false);
  const { row, step } = useRoom(1 + present.length, moreOpen, switches.map((s) => s.fault?.said ?? "").join());
  const compact = step >= 1;
  const more = present.slice(0, Math.max(0, step - 1));
  const inMore = (id: GivesWay) => more.includes(id);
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

  const views: Array<[StandardView, string]> = [["iso", "Isometric"], ["front", "Front"], ["back", "Back"], ["left", "Left"], ["right", "Right"], ["top", "Top"], ["bottom", "Bottom"]];
  const viewDisabled = disabled && !canDraw;
  const captureDisabled = disabled && !inkVisible;
  const trigger = (on = false, off = false) => `inline-flex h-7 items-center rounded-md px-1.5 text-meta hover:bg-surface-3 hover:text-foreground pointer-coarse:h-control pointer-coarse:min-w-control pointer-coarse:justify-center ${on ? "bg-primary/15 text-primary" : "text-muted-foreground"} ${off ? "opacity-40" : ""}`;
  const onOff = (on: boolean) => on && <CheckIcon className="ml-auto size-4 text-primary" />;
  const viewItems = (done: () => void) => (
    <>
      <MenuItem
        title={disabled ? "Fit the sketch in view" : "Fit the whole part in view"}
        hint="As it is seen from now"
        onSelect={() => {
          viewport.current?.fit();
          done();
        }}
      >
        <ScanIcon className="size-4 text-muted-foreground" />
        Fit
      </MenuItem>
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
      <div className="my-1 h-px bg-border" role="separator" />
      {([[false, "Perspective"], [true, "Orthographic"]] as const).map(([flat, name]) => (
        <MenuItem
          key={name}
          pressed={ortho === flat}
          onSelect={() => {
            onOrtho(flat);
            done();
          }}
        >
          {name}
          {onOff(ortho === flat)}
        </MenuItem>
      ))}
    </>
  );
  const switchItem = (s: Switch, done: () => void) => (
    <MenuItem
      key={s.id}
      pressed={s.on}
      hint={s.fault?.about ?? s.about}
      disabled={s.disabled}
      onSelect={() => {
        done();
        s.onChange(!s.on);
      }}
    >
      <s.icon className="size-4 text-muted-foreground" />
      {s.label}
      {onOff(s.on)}
    </MenuItem>
  );
  const given = switches.filter((s) => inMore(`switch:${s.id}`));

  return (
    <div ref={row} className="pointer-events-auto flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-border bg-surface/95 p-1 shadow-lg shadow-black/30 backdrop-blur [scrollbar-width:none] *:shrink-0" role="toolbar" aria-label="Viewport tools">
      <Button size={compact ? "icon-sm" : "sm"} variant="ghost" onClick={() => viewport.current?.setView("iso")} title="Put the view back: the whole part, from its corner" disabled={viewDisabled}>
        <RotateCcwIcon />
        {word("Reset view")}
      </Button>
      {!inMore("view") && (
        <Popover
          disabled={viewDisabled}
          label={
            <span className={`${trigger(false, viewDisabled)} px-0.5`}>
              <ChevronDownIcon className="size-3.5" />
              <span className="sr-only">View</span>
            </span>
          }
          title="Look from a standard direction"
          panelClassName="min-w-44"
          align="end"
          boundary={boundary}
        >
          {(done) => viewItems(done)}
        </Popover>
      )}
      {switches.length > given.length && <Divide />}
      {switches
        .filter((s) => !given.includes(s))
        .map((s) => (
          <Fragment key={s.id}>
            <Button size="icon-sm" variant={s.on ? "active" : "ghost"} aria-pressed={s.on} aria-label={s.label} onClick={() => s.onChange(!s.on)} title={`${s.label}: ${s.about}`} disabled={s.disabled}>
              <s.icon className={s.busy ? "animate-pulse" : undefined} />
            </Button>
            {s.fault && (
              <span className="flex h-7 items-center gap-1.5 rounded-md bg-destructive/15 px-2 text-destructive text-meta ring-1 ring-destructive/40 ring-inset" title={s.fault.about}>
                <AlertTriangleIcon className="size-4" />
                <span className="font-medium">{s.fault.said}</span>
              </span>
            )}
          </Fragment>
        ))}
      {controls?.({ inMore, slot: (id) => slots[id] ?? null, close, boundary })}
      <Divide />
      <Popover
        disabled={captureDisabled && viewDisabled}
        label={
          <span className={trigger(recording || always.some((s) => s.on) || given.some((s) => s.on), captureDisabled && viewDisabled)}>
            <EllipsisIcon className={recording ? "size-4 animate-pulse" : "size-4"} />
            <span className="sr-only">More</span>
          </span>
        }
        title="More ways to look at the part, and a picture or a clip of it"
        align="end"
        panelClassName="min-w-64 max-w-80"
        open={moreOpen}
        onOpenChange={setMoreOpen}
        boundary={boundary}
      >
        {(done) => (
          <>
            {given.length + always.length > 0 && <MenuGroup label="Show">{[...given, ...always].map((s) => switchItem(s, done))}</MenuGroup>}
            {inMore("motion") && <div ref={slotFor("motion")} />}
            {inMore("speed") && <div ref={slotFor("speed")} />}
            <MenuGroup label={recording ? "Capture · recording…" : "Capture"}>
              <MenuItem
                hint={disabled ? "Your sketch as you see it now" : "The model as you see it now, without selection or measurement"}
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
                hint="Six seconds turning once, looking down from about 30° whatever your view: a mechanism plays its motion, then an assembly comes apart and back"
                disabled={disabled || recording}
                onSelect={() => {
                  done();
                  capture.clip();
                }}
              >
                <VideoIcon className="size-4 text-muted-foreground" />
                Orbit clip (video)
              </MenuItem>
            </MenuGroup>
            {inMore("view") && <MenuGroup label="View">{viewItems(done)}</MenuGroup>}
          </>
        )}
      </Popover>
      {parts && (
        <Button size={compact ? "icon-sm" : "sm"} variant={parts.open ? "active" : "ghost"} aria-pressed={parts.open} onClick={() => parts.onOpen(!parts.open)} title="The part's pieces, to search, highlight, and hide or isolate" disabled={disabled}>
          <ListTreeIcon />
          {word("Parts")}
        </Button>
      )}
    </div>
  );
}

/** Between the row's groups. */
export const Divide = () => <span aria-hidden className="mx-0.5 h-5 w-px bg-border" />;

import { Button } from "@platform/ui/button.tsx";
import { Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { CheckIcon, EraserIcon, EyeIcon, EyeOffIcon, LayersIcon, MoveUpRightIcon, PencilIcon, Redo2Icon, ScanEyeIcon, Trash2Icon, TypeIcon, Undo2Icon } from "lucide-react";
import { type CSSProperties, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { plural } from "@platform/shared/fmt.ts";
import { DRAWING_LIMITS, type Drawer, drawingId, editDrawings, type Edit, type Eye, INKS, type Drawing, type Label, type Stroke, WIDTH } from "../../cad/drawings";
import type { Pen } from "./ink";
import type { V3 } from "./measure";
import type { ViewportHandle } from "./Viewport";
import { sendJson } from "@platform/ui/fetch.ts";

/**
 * Optimistic drawing/annotation state (`useDrawings`), pen preferences (`usePen`),
 * and Draw toolbar panel (`DrawPanel`) shared by the workbench stage and MCP App view.
 * Imports UI primitives directly from @platform/ui, file by file, to keep the MCP App bundle small.
 */

/** How long an edit the server has answered is kept on top of the view's drawings, ms: a view read before it was written, landing after its answer, does not take it back meanwhile. Each edit is the same done twice. */
const KEEP_MS = 3000;

/** How long a refusal is said, ms. */
const NOTICE_MS = 6000;

const NONE: readonly Drawing[] = [];

/** What a drawing begins with: its id, and where the camera was and the version on screen as it was begun. */
interface Head {
  id: string;
  /** Whose it is, where it is a model's: Undo brings back a model's note the person erased as the model's. */
  by?: Drawer;
  name?: string;
  eye?: Eye;
  version?: number;
  hidden?: boolean;
}

/** Strokes and labels of one drawing. */
interface Part {
  drawing: Head;
  strokes: Stroke[];
  labels: Label[];
}

/** One step of the person's, which Undo takes back and Redo does again: what it drew, or what it erased. */
type Step = { kind: "draw" | "erase"; parts: Part[] };

/** An edit sent, on top of the view's drawings until it has been answered a while (`KEEP_MS`). */
interface Pending {
  n: number;
  edit: Edit;
  /** When the server answered it, ms; 0 until then. */
  answered: number;
}

/** The edits to the drawings that would draw these parts again: into the same drawing, begun as it was where it is gone, hidden again where it was. */
function drawAgain(parts: readonly Part[]): Edit[] {
  return parts.flatMap((p): Edit[] => {
    const { id, by, name, eye, version, hidden } = p.drawing;
    return [{ op: "draw", drawing: id, ...(by === "agent" ? { by } : {}), ...(name ? { name } : {}), ...(eye ? { eye } : {}), ...(version !== undefined ? { version } : {}), strokes: p.strokes, labels: p.labels }, ...(hidden ? [{ op: "show", drawing: id, hidden: true } as Edit] : [])];
  });
}

/** The ids of what these parts hold. */
const idsOf = (parts: readonly Part[]) => parts.flatMap((p) => [...p.strokes.map((s) => s.id), ...p.labels.map((l) => l.id)]);

/** A drawing's head, as a part of it erased brings it back. */
const headOf = (d: Drawing): Head => ({ id: d.id, ...(d.by === "agent" ? { by: d.by } : {}), name: d.name, ...(d.eye ? { eye: d.eye } : {}), ...(d.version !== undefined ? { version: d.version } : {}), ...(d.hidden ? { hidden: true } : {}) });

/** The drawings as the person's pending edits leave them, an edit refused left out. */
function applied(base: readonly Drawing[], pending: readonly Pending[]): readonly Drawing[] {
  return pending.reduce<readonly Drawing[]>((d, p) => {
    const next = editDrawings(d, p.edit, "person", Date.now());
    return typeof next === "string" ? d : next;
  }, base);
}

/** What `useDrawings` gives the stage. */
export type Drawings = ReturnType<typeof useDrawings>;

/** How an edit of the person's goes to the server: answered with the drawings as they then are, where the answer says them, or refused with the sentence thrown. */
type Keep = (edit: Edit) => Promise<readonly Drawing[] | undefined>;

/** The page's way: an edit posted to the document's /drawings (routes.ts DRAWINGS). */
export const postedTo =
  (sessionId: string): Keep =>
  async (edit) => {
    const r = await sendJson(`/api/session/${encodeURIComponent(sessionId)}/drawings`, edit).catch(() => {
      throw new Error("the server did not answer");
    });
    const answer = (await r.json().catch(() => ({}))) as { ok?: boolean; drawings?: Drawing[]; error?: string };
    if (!r.ok || !answer.ok) throw new Error(answer.error ?? `the server answered ${r.status}`);
    return Array.isArray(answer.drawings) ? answer.drawings : undefined;
  };

/**
 * The drawings on the part as this page shows them, and the person's
 * edits of them: the view's (`drawings`, CadView), with each edit of this
 * page's on top from the moment it is made, sent to the server in turn
 * (`keep`, none while there is no document to keep them on) and kept on
 * top a while after it is answered (`KEEP_MS`). The answer's drawings are
 * the latest the page knows until the view's next; an edit refused is
 * taken back, its step with it, and said (`notice`).
 */
export function useDrawings(keep: Keep | null, server: readonly Drawing[] | undefined, version: number, viewport: RefObject<ViewportHandle | null>) {
  const fromView = server ?? NONE;
  const [base, setBase] = useState<readonly Drawing[]>(fromView);
  const [pending, setPending] = useState<Pending[]>([]);
  const [steps, setSteps] = useState<{ undo: Step[]; redo: Step[] }>({ undo: [], redo: [] });
  const [notice, setNotice] = useState<string | null>(null);
  const sent = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  /** The drawing this go with the pen draws into, once it has drawn. */
  const go = useRef<Head | null>(null);

  const prune = (ps: Pending[]) => {
    const now = Date.now();
    const kept = ps.filter((p) => !p.answered || now - p.answered < KEEP_MS);
    return kept.length === ps.length ? ps : kept;
  };
  useEffect(() => {
    setBase(fromView);
    setPending(prune);
  }, [fromView]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  const all = useMemo(() => applied(base, pending), [base, pending]);
  const shown = useMemo(() => all.filter((d) => !d.hidden), [all]);

  const refusedWords: Record<Edit["op"], string> = { draw: "Not drawn", erase: "Not erased", show: "Not changed", rename: "Not renamed", clear: "Not cleared" };

  /** Send an edit, shown at once; `step`, the step of the person's it is, taken back with it where it is refused. */
  const send = (edit: Edit, step?: Step) => {
    if (!keep) return;
    const n = ++sent.current;
    setPending((ps) => [...ps, { n, edit, answered: 0 }]);
    queue.current = queue.current.then(async () => {
      try {
        const drawings = await keep(edit);
        if (drawings) setBase(drawings);
        setPending((ps) => ps.map((p) => (p.n === n ? { ...p, answered: Date.now() } : p)));
        setTimeout(() => setPending(prune), KEEP_MS + 50);
      } catch (e) {
        setPending((ps) => ps.filter((p) => p.n !== n));
        if (step) setSteps((s) => ({ undo: s.undo.filter((x) => x !== step), redo: s.redo.filter((x) => x !== step) }));
        setNotice(`${refusedWords[edit.op]}: ${e instanceof Error ? e.message : String(e)}.`);
      }
    });
  };

  /** A step of the person's, done: Redo's are let go of. */
  const did = (step: Step) => setSteps((s) => ({ undo: [...s.undo, step], redo: [] }));

  /** The drawing this go draws into: begun at its first stroke or label, with the camera then and the version on screen; begun anew where the person has hidden it meanwhile, as ink drawn into it would not be seen. */
  const into = (): Head => {
    if (go.current && all.some((d) => d.id === go.current!.id && d.hidden)) go.current = null;
    return (go.current ??= { id: drawingId(), ...(viewport.current ? { eye: viewport.current.eye() } : {}), version });
  };

  /** The parts of the drawings shown that hold these ids, or are them whole. */
  const partsOf = (ids: ReadonlySet<string>): Part[] =>
    all.flatMap((d) => {
      const whole = ids.has(d.id);
      const strokes = d.strokes.filter((s) => whole || ids.has(s.id));
      const labels = d.labels.filter((l) => whole || ids.has(l.id));
      return strokes.length || labels.length ? [{ drawing: headOf(d), strokes, labels }] : [];
    });

  const erase = (ids: string[], edit: Edit = { op: "erase", ids }) => {
    const parts = partsOf(new Set(ids));
    if (!parts.length) return;
    const step: Step = { kind: "erase", parts };
    did(step);
    send(edit, step);
  };

  return {
    /** Every drawing on the part, hidden ones too, as this page has it. */
    all,
    /** Those not hidden. */
    shown,
    notice,
    dismiss: () => setNotice(null),
    canUndo: steps.undo.length > 0,
    canRedo: steps.redo.length > 0,
    /** A stroke laid, into this go's drawing. */
    draw(stroke: Omit<Stroke, "id">) {
      const drawing = into();
      const part: Part = { drawing, strokes: [{ id: drawingId(), ...stroke }], labels: [] };
      const step: Step = { kind: "draw", parts: [part] };
      did(step);
      send(drawAgain([part])[0], step);
    },
    /** A label pinned, into this go's drawing. */
    label(at: V3, text: string, color: string, of: Pick<Label, "pieces" | "motions">) {
      const words = text.trim().slice(0, DRAWING_LIMITS.text);
      if (!words) return;
      const part: Part = { drawing: into(), strokes: [], labels: [{ id: drawingId(), at, text: words, color, ...(of.pieces?.length ? { pieces: of.pieces } : {}), ...(of.motions ? { motions: of.motions } : {}) }] };
      const step: Step = { kind: "draw", parts: [part] };
      did(step);
      send(drawAgain([part])[0], step);
    },
    /** The strokes and labels the eraser crossed. */
    erase: (ids: string[]) => erase(ids),
    /** A drawing taken off whole. */
    remove: (id: string) => erase([id]),
    /** Every drawing of the person's taken off. */
    clearMine: () => erase(all.filter((d) => d.by === "person").map((d) => d.id), { op: "clear", by: "person" }),
    show: (id: string, hidden: boolean) => send({ op: "show", drawing: id, hidden }),
    rename: (id: string, name: string) => {
      const named = name.trim().slice(0, DRAWING_LIMITS.name);
      if (named) send({ op: "rename", drawing: id, name: named });
    },
    undo() {
      const step = steps.undo[steps.undo.length - 1];
      if (!step) return;
      setSteps((s) => ({ undo: s.undo.slice(0, -1), redo: [...s.redo, step] }));
      for (const edit of step.kind === "draw" ? [{ op: "erase", ids: idsOf(step.parts) } as Edit] : drawAgain(step.parts)) send(edit);
    },
    redo() {
      const step = steps.redo[steps.redo.length - 1];
      if (!step) return;
      setSteps((s) => ({ undo: [...s.undo, step], redo: s.redo.slice(0, -1) }));
      for (const edit of step.kind === "erase" ? [{ op: "erase", ids: idsOf(step.parts) } as Edit] : drawAgain(step.parts)) send(edit);
    },
    /** The go with the pen is over: the next stroke begins a drawing of its own. */
    endGo: () => {
      go.current = null;
    },
  };
}

const FIRST_PEN: Pen = { tool: "pen", color: INKS.green, width: WIDTH.pencil, depth: "plane" };

/** The pen as this browser last left it: its ink, width and depth, kept under the app's name (`app`, its brand's id, which the page and a chat's view each read from their own interface); the tool is the pen's at each go. */
export function usePen(app: string): [Pen, (change: Partial<Pen>) => void] {
  const key = `${app}.pen`;
  const [pen, setPen] = useState<Pen>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(key) ?? "{}") as Partial<Pen>;
      return {
        ...FIRST_PEN,
        ...(typeof kept.color === "string" && /^#[0-9a-f]{6}$/i.test(kept.color) ? { color: kept.color } : {}),
        ...(typeof kept.width === "number" && kept.width >= WIDTH.least && kept.width <= WIDTH.most ? { width: Math.round(kept.width) } : {}),
        ...(kept.depth === "surface" || kept.depth === "plane" ? { depth: kept.depth } : {}),
      };
    } catch {
      // Storage blocked, or what it held unreadable: the first pen.
      return FIRST_PEN;
    }
  });
  const change = (to: Partial<Pen>) =>
    setPen((was) => {
      const next = { ...was, ...to };
      try {
        localStorage.setItem(key, JSON.stringify({ color: next.color, width: next.width, depth: next.depth }));
      } catch {
        // Not remembered; the pen is still changed.
      }
      return next;
    });
  return [pen, change];
}

const TOOLS: Array<{ id: Pen["tool"]; label: string; key: string; icon: typeof PencilIcon; title: string }> = [
  { id: "pen", label: "Pen", key: "p", icon: PencilIcon, title: "Pen (P): draw freehand on the part; a click drops a dot" },
  { id: "arrow", label: "Arrow", key: "a", icon: MoveUpRightIcon, title: "Arrow (A): a stroke that ends in an arrowhead" },
  { id: "eraser", label: "Eraser", key: "e", icon: EraserIcon, title: "Eraser (E): drag across ink or labels to erase them; a click erases one" },
  { id: "label", label: "Label", key: "t", icon: TypeIcon, title: "Label (T): click a point, type, Enter pins it" },
];

const INK_NAMES = Object.entries(INKS) as Array<[keyof typeof INKS, string]>;

/** Whether a key went to a field or a menu, not to the stage. */
const typing = (e: KeyboardEvent) => e.target instanceof Element && !!e.target.closest("input, textarea, select, [contenteditable], [role=dialog], [role=menu]");

/** A label's point and where on the stage its words are asked for. */
export interface LabelDraft {
  at: V3;
  x: number;
  y: number;
  /** The assembly's pieces under it, which it moves with as they are pulled apart and posed, and the motions' values the part was posed at. */
  of: Pick<Label, "pieces" | "motions">;
}

/**
 * The Draw panel, over the stage while Draw mode is on: the tools, the
 * inks and a color of the person's own, the width, where a stroke is laid,
 * Undo and Redo, the drawings on the part — each with whose it is, an eye
 * to hide it, the view it was drawn in, a delete, and its name changed on
 * a double click — and Done. Beside the part where the stage is wide; a
 * strip under it where it is narrow, a phone's, or wherever `strip` asks
 * for one (a chat's view, too short for the panel beside the part), its ink
 * and drawings in panels of their own. The keys: Esc ends the go, Ctrl/⌘+Z undoes,
 * Ctrl/⌘+Shift+Z redoes, P, A, E and T pick a tool, [ and ] the width.
 * With it, the hint for what a press does now, and the field a label's
 * words are typed in.
 */
export function DrawPanel({ drawings, pen, onPen, onDone, viewport, boundary, label, onLabel, phone, strip = false, hasPart = true }: { drawings: Drawings; pen: Pen; onPen: (change: Partial<Pen>) => void; onDone: () => void; viewport: RefObject<ViewportHandle | null>; boundary: HTMLElement | null; label: LabelDraft | null; onLabel: (draft: LabelDraft | null) => void; phone: boolean; strip?: boolean; hasPart?: boolean }) {
  const narrow = useNarrow(boundary) || strip;
  const latest = useRef({ drawings, onPen, onDone, pen });
  latest.current = { drawings, onPen, onDone, pen };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e) || e.defaultPrevented) return;
      const { drawings: d, onPen: set, onDone: done, pen: p } = latest.current;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (e.key === "Escape") done();
      else if (mod && key === "z") (e.shiftKey ? d.redo : d.undo)();
      else if (mod && key === "y") d.redo();
      else if (mod || e.altKey) return;
      else if (e.key === "[" || e.key === "]") set({ width: Math.max(WIDTH.least, Math.min(WIDTH.most, p.width + (e.key === "]" ? 1 : -1))) });
      else {
        const tool = TOOLS.find((t) => t.key === key);
        if (!tool) return;
        set({ tool: tool.id });
      }
      e.preventDefault();
    };
    // On the document, so after a popover's Escape and before the page's keys on the window, whichever was added first:
    // the page's Ctrl+Z, which steps the part's versions, yields to one taken here for the strokes.
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const tools = (words: boolean) => (
    <div className={words ? "grid grid-cols-4 gap-1" : "flex items-center gap-0.5"} role="radiogroup" aria-label="Draw tool">
      {TOOLS.map((t) => (
        <Button key={t.id} size={words ? "xs" : "icon-sm"} variant={pen.tool === t.id ? "active" : "ghost"} role="radio" aria-checked={pen.tool === t.id} aria-label={t.label} title={t.title} onClick={() => onPen({ tool: t.id })} className={words ? "h-auto flex-col gap-1 px-0 py-1.5 pointer-coarse:h-auto [&_svg]:size-4" : undefined}>
          <t.icon />
          {words && <span className="text-[11px] leading-none">{t.label}</span>}
        </Button>
      ))}
    </div>
  );
  const undo = (
    <div className="flex items-center gap-0.5">
      <Button size="icon-sm" variant="ghost" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={!drawings.canUndo} onClick={drawings.undo}>
        <Undo2Icon />
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled={!drawings.canRedo} onClick={drawings.redo}>
        <Redo2Icon />
      </Button>
    </div>
  );
  const done = (
    <Button size="xs" variant="default" onClick={onDone} title={hasPart ? "Finish drawing (Esc): the drawings stay on the part" : "Finish drawing (Esc): your sketch stays on the canvas"}>
      <CheckIcon />
      Done
    </Button>
  );
  const hint = <DrawHint pen={pen} hasPart={hasPart} />;

  return (
    <>
      {narrow ? (
        <div className={cn("pointer-events-none absolute inset-x-2 bottom-2 flex flex-col items-start gap-1.5", phone && "right-[68px]")}>
          <div className="pointer-events-auto flex w-full items-center gap-1.5 rounded-lg border border-border bg-surface/95 py-1 pr-1 pl-2.5 shadow-lg">
            <span className="min-w-0 flex-1 text-meta text-muted-foreground">{hint}</span>
            <Popover
              label={
                <span className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-meta text-muted-foreground hover:bg-surface-3 hover:text-foreground pointer-coarse:h-control">
                  <LayersIcon className="size-3.5" />
                  <span className="sr-only">{hasPart ? "Drawings on the part:" : "Drawings:"}</span>
                  {drawings.all.length}
                </span>
              }
              title={hasPart ? "The drawings on the part" : "Your drawings"}
              side="top"
              align="end"
              panelClassName="w-72"
              boundary={boundary}
            >
              <DrawingList drawings={drawings} viewport={viewport} hasPart={hasPart} />
            </Popover>
            {done}
          </div>
          <div className="pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-border bg-surface/95 p-1 shadow-lg shadow-black/30 backdrop-blur [scrollbar-width:none] *:shrink-0" role="toolbar" aria-label="Draw">
            {tools(false)}
            <span className="mx-0.5 h-5 w-px bg-border" />
            <Popover label={<span className="inline-flex size-7 items-center justify-center rounded-md hover:bg-surface-3 pointer-coarse:size-control" title="Ink, width and depth"><InkDot color={pen.color} width={pen.width} /></span>} title="Ink, width and depth" side="top" panelClassName="w-64" boundary={boundary}>
              <div className="flex flex-col gap-3 p-1.5">
                <InkControls pen={pen} onPen={onPen} hasPart={hasPart} />
              </div>
            </Popover>
            {undo}
          </div>
        </div>
      ) : (
        <>
          <section aria-label="Draw" className="pointer-events-auto absolute top-14 left-2 flex max-h-[calc(100%-4.5rem)] w-60 flex-col gap-3 overflow-y-auto overflow-x-hidden rounded-lg pointer-coarse:top-16 border border-border bg-surface/95 p-2.5 shadow-xl shadow-black/40 backdrop-blur thin-scrollbar">
            <div className="flex items-center gap-2">
              <PencilIcon className="size-4 text-primary" />
              <span className="font-medium text-body">Draw</span>
              <span className="flex-1" />
              {done}
            </div>
            {tools(true)}
            <InkControls pen={pen} onPen={onPen} hasPart={hasPart} />
            {undo}
            <div className="-mx-1 border-t border-border pt-2">
              <DrawingList drawings={drawings} viewport={viewport} hasPart={hasPart} />
            </div>
          </section>
          <div className={cn("pointer-events-none absolute bottom-3 left-3 rounded-lg border border-primary/30 bg-surface/95 px-3 py-2 text-meta text-foreground shadow-lg", "max-w-[min(380px,calc(100%-24px))]")}>{hint}</div>
        </>
      )}
      {drawings.notice && (
        <div role="status" className={cn("pointer-events-auto absolute right-3 flex max-w-[min(360px,calc(100%-24px))] items-center gap-2 rounded-lg border border-destructive/40 bg-surface/95 py-1 pr-1 pl-3 text-meta text-destructive shadow-lg", narrow ? "top-14" : "bottom-3")}>
          <span className="min-w-0 flex-1">{drawings.notice}</span>
          <Button size="xs" variant="ghost" onClick={drawings.dismiss}>
            OK
          </Button>
        </div>
      )}
      {label && <LabelField key={`${label.x},${label.y}`} draft={label} color={pen.color} onPin={(text) => drawings.label(label.at, text, pen.color, label.of)} onClose={() => onLabel(null)} />}
    </>
  );
}

/** What a press does now, in a line: the depth it takes, how the view turns, how the go ends. */
function DrawHint({ pen, hasPart }: { pen: Pen; hasPart: boolean }) {
  const both = (mouse: ReactNode, touch: ReactNode) => (
    <>
      <span className="pointer-coarse:hidden">{mouse}</span>
      <span className="hidden pointer-coarse:inline">{touch}</span>
    </>
  );
  if (pen.tool === "eraser") return both("Drag across ink or labels to erase them; a click erases one. Right-drag to orbit; Esc to finish.", "Drag across ink or labels to erase them. Two fingers turn the view.");
  if (pen.tool === "label") {
    return hasPart
      ? both("Click the part, a stroke, or anywhere at the last stroke's depth; type, and Enter pins the label. Esc to finish.", "Tap where the label goes, and type it.")
      : both("Click a stroke or anywhere on the canvas; type, and Enter pins the label. Esc to finish.", "Tap where the label goes, and type it.");
  }
  if (!hasPart) {
    const depth = pen.depth === "surface" ? "the ink lies on the floor grid (z = 0), or on a facing plane in side views" : "the ink lies on a plane facing you";
    if (pen.tool === "arrow") return both(`Drag to draw an arrow: ${depth}. Use View to snap to Top or Front; right-drag to orbit; Esc to finish.`, `Drag to draw an arrow: ${depth}. Two fingers turn the view.`);
    return both(`Click for a dot or drag to sketch: ${depth}. Use View to snap to Top or Front; right-drag to orbit; Esc to finish.`, `Tap for a dot or drag to sketch: ${depth}. Two fingers turn the view.`);
  }
  const depth = pen.depth === "surface" ? "the ink lies on the part's surface where it crosses it" : "the ink lies at the depth where you start";
  if (pen.tool === "arrow") return both(`Hover over the part or a stroke to set the depth: ${depth}. Right-drag to orbit; Esc to finish.`, `Start on the part or a stroke: ${depth}. Two fingers turn the view.`);
  return both(`Click the part for a dot, or drag to draw; hover over the part or a stroke to set the depth: ${depth}. Right-drag to orbit; Esc to finish.`, `Tap the part for a dot, or draw from the part or a stroke: ${depth}. Two fingers turn the view.`);
}

/** The inks, a color of the person's own, the width and where a stroke is laid. */
function InkControls({ pen, onPen, hasPart }: { pen: Pen; onPen: (change: Partial<Pen>) => void; hasPart: boolean }) {
  const own = !INK_NAMES.some(([, hex]) => hex.toLowerCase() === pen.color.toLowerCase());
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Ink">
        {INK_NAMES.map(([name, hex]) => (
          <button key={name} type="button" role="radio" aria-checked={pen.color.toLowerCase() === hex} aria-label={`${name} ink`} title={name} onClick={() => onPen({ color: hex })} className={cn("size-6 cursor-pointer rounded-full border border-black/40 outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-primary pointer-coarse:size-8", pen.color.toLowerCase() === hex && "ring-2 ring-primary ring-offset-2 ring-offset-surface")} style={{ background: hex }} />
        ))}
        <label title="A color of your own" className={cn("relative size-6 cursor-pointer overflow-hidden rounded-full border border-black/40 pointer-coarse:size-8", own && "ring-2 ring-primary ring-offset-2 ring-offset-surface")} style={{ background: own ? pen.color : "conic-gradient(#ef4444, #facc15, #22c55e, #3b82f6, #a855f7, #ef4444)" }}>
          <span className="sr-only">Your own ink</span>
          <input type="color" aria-label="Your own ink" value={pen.color} onChange={(e) => onPen({ color: e.target.value })} className="absolute inset-0 cursor-pointer opacity-0" />
        </label>
      </div>
      <label className="flex items-center gap-2 text-meta text-muted-foreground">
        <span className="w-10 shrink-0">Width</span>
        <input type="range" aria-label="Width" min={WIDTH.least} max={WIDTH.most} step={1} value={pen.width} onChange={(e) => onPen({ width: Number(e.target.value) })} className="min-w-0 flex-1 accent-[var(--accent)]" />
        <span className="w-9 shrink-0 text-right font-mono text-foreground">{pen.width} px</span>
      </label>
      <div className="flex items-center gap-2 text-meta text-muted-foreground">
        <span className="w-10 shrink-0">Depth</span>
        <div className="flex flex-1 rounded-md border border-border p-0.5" role="radiogroup" aria-label="Depth">
          {(
            hasPart
              ? ([
                  ["plane", "Plane", "On a plane facing you, through the part or stroke where the stroke starts"],
                  ["surface", "Surface", "On the part's surface, wherever the stroke crosses it, like a marker on the object"],
                ] as const)
              : ([
                  ["plane", "Plane", "On a plane facing you, through a stroke or the origin"],
                  ["surface", "Grid", "Flat on the 10 mm floor grid (z = 0)"],
                ] as const)
          ).map(([id, word, title]) => (
            <button key={id} type="button" role="radio" aria-checked={pen.depth === id} title={title} onClick={() => onPen({ depth: id })} className={cn("flex-1 cursor-pointer rounded px-2 py-0.5 text-meta transition-colors pointer-coarse:py-1.5", pen.depth === id ? "bg-primary/15 text-primary" : "hover:bg-surface-3 hover:text-foreground")}>
              {word}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

/** A dot of an ink as wide as its width, on the strip's ink button. */
function InkDot({ color, width }: { color: string; width: number }) {
  const size = Math.max(6, Math.min(18, width + 4));
  return <span className="rounded-full border border-black/50 shadow-[0_0_0_1.5px_rgba(255,255,255,0.7)]" style={{ width: size, height: size, background: color }} />;
}

/** The drawings on the part, the person's first: each with its ink, name, whose and what it holds, an eye, the view it was drawn in, a delete; its name changed on a double click. */
function DrawingList({ drawings, viewport, hasPart }: { drawings: Drawings; viewport: RefObject<ViewportHandle | null>; hasPart: boolean }) {
  const [naming, setNaming] = useState<string | null>(null);
  const list = [...drawings.all.filter((d) => d.by === "person"), ...drawings.all.filter((d) => d.by === "agent")];
  if (!list.length) return <p className="px-1 text-meta text-dim">{hasPart ? "Nothing is drawn on the part yet." : "Nothing is drawn yet."}</p>;
  return (
    <div className="flex flex-col gap-0.5" role="list" aria-label={hasPart ? "Drawings on the part" : "Drawings"}>
      <div className="px-1 pb-1 text-dim text-meta">{hasPart ? "On the part" : "Sketches"}</div>
      {list.map((d) => {
        const ink = d.strokes[0]?.color ?? d.labels[0]?.color ?? "#94a3b8";
        const holds = [d.strokes.length && plural(d.strokes.length, "stroke"), d.labels.length && plural(d.labels.length, "label")].filter(Boolean).join(", ");
        return (
          <div key={d.id} role="listitem" aria-label={d.name} className={cn("group flex items-center gap-1.5 rounded-md px-1 py-1 hover:bg-surface-3", d.hidden && "opacity-55")}>
            <span className={cn("size-2.5 shrink-0 rounded-full border border-black/40", d.by === "agent" && "outline-1 outline-offset-1 outline-dashed")} style={{ background: ink, outlineColor: ink }} />
            <div className="min-w-0 flex-1">
              {naming === d.id ? (
                <NameField
                  name={d.name}
                  onDone={(name) => {
                    setNaming(null);
                    if (name !== undefined && name.trim() && name.trim() !== d.name) drawings.rename(d.id, name);
                  }}
                />
              ) : (
                <div className="truncate text-body text-foreground" title="Double-click to rename" onDoubleClick={() => setNaming(d.id)}>
                  {d.name}
                </div>
              )}
              <div className="truncate text-dim text-meta">
                {d.by === "agent" ? "✦ a model's" : "yours"} · {holds}
              </div>
            </div>
            <RowButton label={`Rename ${d.name}`} onClick={() => setNaming(d.id)}>
              <PencilIcon />
            </RowButton>
            {d.eye && (
              <RowButton label={`Look from where ${d.name} was drawn`} onClick={() => viewport.current?.lookFrom(d.eye!)}>
                <ScanEyeIcon />
              </RowButton>
            )}
            <RowButton label={d.hidden ? `Show ${d.name}` : `Hide ${d.name}`} pressed={!d.hidden} onClick={() => drawings.show(d.id, !d.hidden)}>
              {d.hidden ? <EyeOffIcon /> : <EyeIcon />}
            </RowButton>
            <RowButton label={`Delete ${d.name}`} onClick={() => drawings.remove(d.id)}>
              <Trash2Icon />
            </RowButton>
          </div>
        );
      })}
      {list.some((d) => d.by === "person") && (
        <Button size="xs" variant="ghost" className="mt-1 self-start" onClick={drawings.clearMine} title="Take every drawing of yours off the part; Undo puts them back">
          <Trash2Icon />
          Clear mine
        </Button>
      )}
    </div>
  );
}

function RowButton({ label, onClick, pressed, children }: { label: string; onClick: () => void; pressed?: boolean; children: ReactNode }) {
  return (
    <Button size="icon-sm" variant="ghost" aria-label={label} title={label} aria-pressed={pressed} onClick={onClick} className="size-6 shrink-0">
      {children}
    </Button>
  );
}

/** A drawing's name being changed: Enter or leaving it keeps it, Esc lets it be. */
function NameField({ name, onDone }: { name: string; onDone: (name?: string) => void }) {
  const [text, setText] = useState(name);
  const finished = useRef(false);
  const finish = (to?: string) => {
    if (finished.current) return;
    finished.current = true;
    onDone(to);
  };
  return (
    <input
      autoFocus
      data-own-escape
      aria-label="Drawing's name"
      value={text}
      maxLength={DRAWING_LIMITS.name}
      onChange={(e) => setText(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={() => finish(text)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(text);
        if (e.key === "Escape") {
          e.stopPropagation();
          finish();
        }
      }}
      className="w-full rounded border border-primary/60 bg-surface-2 px-1 text-body text-foreground outline-none"
    />
  );
}

/** Where a label's words are typed, at its point: Enter pins it, as does leaving it with words in; Esc lets it go. */
function LabelField({ draft, color, onPin, onClose }: { draft: LabelDraft; color: string; onPin: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const done = useRef(false);
  const finish = (pin: boolean) => {
    if (done.current) return;
    done.current = true;
    if (pin && text.trim()) onPin(text);
    onClose();
  };
  const style: CSSProperties = { left: draft.x, top: draft.y, borderColor: color, boxShadow: `0 0 0 3px ${color}40` };
  return (
    <div className="pointer-events-auto absolute" style={{ left: 0, top: 0 }}>
      <span className="absolute size-[7px] -translate-x-1/2 -translate-y-1/2 rounded-full ring-1 ring-black/60" style={{ left: draft.x, top: draft.y, background: color }} />
      <input
        autoFocus
        data-own-escape
        aria-label="Label"
        placeholder="Label…"
        value={text}
        maxLength={DRAWING_LIMITS.text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") finish(true);
          if (e.key === "Escape") {
            e.stopPropagation();
            finish(false);
          }
        }}
        className="absolute w-48 -translate-y-full translate-x-[5px] rounded-full border-2 bg-surface px-2.5 py-0.5 font-semibold text-meta text-foreground shadow-lg outline-none"
        style={style}
      />
    </div>
  );
}

/** Whether the stage is too narrow for the panel beside the part: the strip under it instead, as on a phone. */
function useNarrow(stage: HTMLElement | null): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!stage) return;
    const look = () => setNarrow(stage.clientWidth < NARROW_PX);
    look();
    const seen = new ResizeObserver(look);
    seen.observe(stage);
    return () => seen.disconnect();
  }, [stage]);
  return narrow;
}

/** A stage narrower than this, in pixels, has the Draw panel as a strip under the part. */
const NARROW_PX = 860;

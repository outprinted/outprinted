import { useQuery } from "@tanstack/react-query";
import { BoltIcon, CheckIcon, CircleCheckBigIcon, CrosshairIcon, EyeIcon, EyeOffIcon, FocusIcon, GaugeIcon, Layers3Icon, LayoutGridIcon, PrinterIcon, ShoppingCartIcon, SparklesIcon, SplineIcon, SplitSquareHorizontalIcon, TruckIcon, UnfoldVerticalIcon, XIcon } from "lucide-react";
import { Button } from "@platform/ui/button.tsx";
import { useKeptSwitch } from "@platform/ui/keptSwitch.ts";
import { useUndo } from "@platform/ui/undo.tsx";
import { cn } from "@platform/ui/utils.ts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type Drawing, drawingNotes, strokeNumbers, strokesAndLabels } from "../../cad/drawings";
import { clashes, FIT_REACH, fitSaid, fitTold } from "../../cad/fits";
import { faceLabel } from "../../cad/pointed";
import type { BomView } from "../../cad/print/bom/types";
import { slicesIn } from "../../cad/print/sliced";
import { computeReadiness, ghostIdsFor, readinessColorMap, readinessSummaryText, type ReadinessFilter, type ReadinessStatus } from "./print/readiness";
import type { CadView, FitMapStats, PartEntry } from "../../cad/shared";
import { brand } from "../../shared/built";
import type { DocumentView, Spot } from "../../shared/types";
import { useLabs } from "../account/door";
import type { Shown } from "../state/document";
import type { Ask, Commands, Doing } from "../workbench/rail";
import { DrawPanel, type LabelDraft, postedTo, useDrawings, usePen } from "./Draw";
import { EditorDock } from "./EditorDock";
import { ExplodeCard, useExplode } from "./Explode";
import type { Pick as MeasurePick, Reading } from "./measure";
import { Handles } from "./Handles";
import { carried, fetchBuildMesh, type FaceGroup, selectedNote, type ShownMesh } from "./mesh";
import { MoveControl } from "./Move";
import { useOnStage } from "./onStage";
import { matchesPart, setHoveredPart, useFocusPartAsked, useHoveredPart, type PartRef } from "./partFocus";
import { PartsTree } from "./PartsTree";
import { TryPanel } from "./physics/TryPanel";
import { TryStage } from "./physics/TryStage";
import { usePhysics } from "./physics/usePhysics";
import { useTellPicked } from "./picked";
import { billQuery, slicesQuery } from "./print/job";
import { useOnHand } from "./print/BoughtParts";
import { useLoaded } from "./print/Loaded";
import { choose } from "./print/shown";
import { SectionControls } from "./Section";
import { SimAnnotations } from "./sim/SimAnnotations";
import { SimResultsPanel, SimStageOverlays } from "./sim/SimHud";
import { useSimulation } from "./sim/useSimulation";
import { useSpotAsked } from "./spot";
import { AtWorkBar, AtWorkLabel } from "./tabs/AtWork";
import { useUnseen } from "./tabs/seen";
import { addsWith, drawTab, type StageTab, stageTabsOf, tabsChanged, tabsWritten } from "./tabs/stageTab";
import { useStageTab } from "./tabs/useStageTab";
import { STAGE_PANEL, stageTabId, StageTabs } from "./tabs/StageTabs";
import { TabFrame } from "./tabs/TabPanel";
import { studyIdeas } from "./tabs/suggest";
import { playOffered, SpinControl } from "./Spin";
import { ViewCube } from "./ViewCube";
import { type HardwareState, type LeftPose, Viewport, type ViewMode, type ViewportHandle } from "./Viewport";
import type { PartDisplay } from "./viewportState";
import { type Switch, useCapture, ViewportToolbar } from "./ViewportToolbar";
import { PartPicture, webglRefused } from "./webgl";
import { sendJson } from "@platform/ui/fetch.ts";
import { plural } from "@platform/shared/fmt.ts";

/** Props handed from the workbench to the CAD stage on each render. */
interface StageProps {
  sessionId: string | null;
  view: DocumentView | null;
  shown: Shown<ShownMesh> | null;
  building: boolean;
  rendering: boolean;
  ask: (a: Ask) => void;
  own: boolean;
  /** The agent can be asked for something: a part is built, and nothing else is asked of it. */
  asks: boolean;
  /** What the agent is at, while it works on the document. */
  doing?: Doing;
  phone: boolean;
  /** Opens one of the inspector's tabs. */
  showTab: (tab: "print") => void;
}

/** A thing pointed at on the stage, shown as a chip in the message box. */
export interface Chip {
  key: string;
  className: string;
  label: string;
  words: string;
  title?: string;
  remove: () => void;
}

/** What the person points at on the stage, carried into the next message. */
export interface Pointing {
  chips: Chip[];
  /** Whether unsent personal drawings are attached for the next message. */
  drawn: boolean;
  asked: Record<string, unknown>;
  clear: () => void;
  keep: () => () => void;
}

/** Return value of `useCadStage` on each render. */
export interface Stage {
  pane: (cover: ReactNode) => ReactNode;
  pointing: Pointing;
  body: () => Record<string, unknown>;
  picture?: () => Promise<File | null>;
  /** Draw mode is active or visible drawings are on the canvas, so empty-state overlays stay out of the way. */
  drawing: boolean;
  /** The document has persisted drawings on the server, so a nameless document can be promoted into `?session=`. */
  savedDrawings: boolean;
  /** True while a tab other than the editor owns the stage, whose own panel takes the inspector's place. */
  fullStage: boolean;
  /** Open a tab over the stage: "editor", "try", "build", a study's. */
  open: (tab: StageTab) => void;
  commands: Pick<Commands, "picture" | "clip" | "draw">;
}

/** What the conversation rail reads from the stage via ref. */
export type StageHandle = Pick<Stage, "pointing" | "body" | "picture" | "open" | "fullStage">;

/**
 * CAD 3D stage controller: manages viewport mode (select/measure/draw),
 * section cut, finishes, hardware/explode/motion controls, face selection,
 * annotations synced to `/pointing`, and stage-override scenes (`useOnStage`).
 */

/** Every piece shows. */
const NONE_HIDDEN: ReadonlySet<string> = new Set();

/** No drawings shown: the toolbar's eye has them hidden on this page. */
const NO_DRAWINGS: readonly Drawing[] = [];

/** Faces are picked in the editor alone: on another tab none is selected, and a click picks none. */
const NONE_SELECTED: readonly FaceGroup[] = [];
const NO_PICK = () => {};

/** How many pairs at their tightest the Fit map card shows a button for, so it stays small over the part. */
const FIT_PAIRS = 3;

/** Turns a lens off from the card that says what it shows: its switch is in the toolbar's More. */
const LensOff = ({ name, onOff }: { name: string; onOff: () => void }) => (
  <Button size="icon-sm" variant="ghost" className="absolute top-0.5 right-0.5" aria-label={`Turn ${name} off`} title={`Turn ${name} off`} onClick={onOff}>
    <XIcon />
  </Button>
);

/** The build's mesh, by the name the view gives it (CadView.mesh); none where it names none, which keeps what is shown. */
export async function fetchMesh(sessionId: string, view: DocumentView): Promise<ShownMesh | undefined> {
  const { mesh, build, motion } = view as CadView;
  if (!mesh || !build) return undefined;
  return { ...(await fetchBuildMesh(sessionId, mesh)), build, motion: motion ?? build };
}

/** A drawing of the person's as its chip says it: "Drawing 3 · 2 strokes · lid", its name, what it holds and the pieces it is on. */
function drawingChip(d: Drawing): string {
  const holds = strokesAndLabels([d]);
  const pieces = [...new Set([...d.strokes, ...d.labels].flatMap((x) => x.pieces?.slice(0, 1) ?? []))];
  return [d.name, holds, pieces.slice(0, 3).join(", ") + (pieces.length > 3 ? ` +${pieces.length - 3}` : "")].filter(Boolean).join(" · ");
}

/** How long after a turn ends a build that lands is still its last one, ms: the document says so a moment after the conversation does. */
const LANDS_MS = 4000;

export function useCadStage({ sessionId, view: shownView, shown, building, rendering, ask, own, asks, doing, phone, showTab }: StageProps): Stage {
  const view = shownView as CadView | null;
  const mesh = shown?.of ?? null;
  const onScreen = shown !== null;
  const built = !!sessionId && onScreen;
  /** Why the part cannot be drawn in 3D here, where it cannot: the stage shows its picture instead, with no toolbar, whose every control works on the 3D view. */
  const refused = useMemo(webglRefused, []);
  // Wait for an existing build's mesh before unlocking Draw so strokes land on the part rather than the blank floor.
  const loadingBuild = !!view?.mesh && !onScreen;
  const labs = useLabs();
  const tabs = useMemo(() => stageTabsOf(view, built && !refused, !!labs), [view, built, refused, labs]);
  const [tab, openTab] = useStageTab(tabs, !!view && !loadingBuild && !building && labs !== undefined);
  /**
   * The part as it is edited is on the stage. What the person has it drawn
   * as there — cut open, pulled apart, pieces hidden, a lens over it — is the
   * editor's alone: another tab takes the part as it is built, and the
   * editor has it as it was once they are back.
   */
  const editing = tab === "editor";
  /**
   * What a click in the viewport does. Select is the default; measure picks
   * edges and points and reports distances; draw keeps ink and labels on
   * the part.
   */
  const [mode, setMode] = useState<ViewMode>("select");
  const [measured, setMeasured] = useState<{ picks: MeasurePick[]; reading: Reading | null }>({ picks: [], reading: null });
  const [section, setSection] = useState(false);
  /** The part cut open while it is under load, to see the stress inside it: the editor's cut is the editor's. */
  const [stressCut, setStressCut] = useState(false);
  const cutOpen = editing ? section : tab === "stress" && stressCut;
  useEffect(() => viewport.current?.setSection(cutOpen), [cutOpen]);
  /** What the part's surfaces are painted to say, one at a time: their finish, what is on hand, what is inside, how the bought parts fit. */
  const [lens, setLens] = useState<"finishes" | "readiness" | "xray" | "fit" | null>(null);
  const finished = !!mesh?.looks?.some((look) => look?.finish);
  const finishes = editing && lens === "finishes" && finished;
  const readinessOn = editing && lens === "readiness";
  const xrayOn = editing && lens === "xray";
  /** What is inside shows while the part is tried, whatever the editor paints it with. */
  const [inside, setInside] = useState(false);
  const seeInside = xrayOn || (tab === "try" && inside);
  const fitMapOn = editing && lens === "fit";
  const [readinessFilter, setReadinessFilter] = useState<ReadinessFilter>("all");
  const [fitMapLoading, setFitMapLoading] = useState(false);
  const [fitMapStats, setFitMapStats] = useState<FitMapStats | null>(null);
  const fitShown = useMemo(() => fitMapStats && fitTold(fitMapStats), [fitMapStats]);
  /** The pieces as they lie on the print bed. */
  const [bedPose, setBedPose] = useState(false);
  const onBed = bedPose && editing;
  const [ortho, setOrthoState] = useState(false);
  const switchLens = (to: NonNullable<typeof lens>) => (on: boolean) => {
    setLens(on ? to : null);
    if (on && to === "readiness" && view?.panel.hardware) setHardware(true);
    if (on && to === "fit") setBedPose(false);
  };
  const switchBedPose = (on: boolean) => {
    setBedPose(on);
    if (on && lens === "fit") setLens(null);
  };
  // Measured again for each build it is on for.
  useEffect(() => {
    if (!fitMapOn || !view?.build) return;
    let gone = false;
    setFitMapLoading(true);
    void viewport.current?.setFitMap(true).then((stats) => {
      if (gone) return;
      setFitMapLoading(false);
      setFitMapStats(stats);
      if (!stats) setLens(null);
    });
    return () => {
      gone = true;
    };
  }, [fitMapOn, view?.build]);
  useEffect(() => {
    if (!fitMapOn) return;
    return () => {
      setFitMapLoading(false);
      void viewport.current?.setFitMap(false);
    };
  }, [fitMapOn]);
  useEffect(() => {
    if (!onBed) return;
    let gone = false;
    void viewport.current?.setPrintBed(true).then((lies) => {
      if (!gone && !lies) setBedPose(false);
    });
    return () => {
      gone = true;
      void viewport.current?.setPrintBed(false);
    };
  }, [onBed]);
  const switchOrtho = (on: boolean) => {
    setOrthoState(on);
    viewport.current?.setOrtho(on);
  };

  /** Faces the user has clicked; clicking one again removes it. */
  const [selected, setSelected] = useState<FaceGroup[]>([]);
  /** The same while the editor is open. Another tab shows none selected, and what is asked there is of no face; back in the editor they are as they were. */
  const pointedAt = editing ? selected : NONE_SELECTED;
  const selectedIds = useMemo(() => pointedAt.map((f) => f.faceId), [pointedAt]);
  const selectedNotes = useMemo(() => pointedAt.map(selectedNote), [pointedAt]);
  // Plain click selects one face (clicking it again deselects); Shift-click toggles it in the multi-selection.
  const toggleFace = (f: FaceGroup | null, extend: boolean) => {
    setPicks((n) => n + 1);
    if (!f) return setSelected([]);
    setSelected((cur) => {
      const has = cur.some((x) => x.faceId === f.faceId);
      if (!extend) return has && cur.length === 1 ? [] : [f];
      return has ? cur.filter((x) => x.faceId !== f.faceId) : [...cur, f];
    });
  };
  /** How many times a face was picked, which the Parameters tab tells one pick from the next by; a face carried on to the next build is the same pick. */
  const [picks, setPicks] = useState(0);
  const onMesh = useRef<{ sessionId: string | null; groups: FaceGroup[] } | null>(null);
  useEffect(() => {
    const was = onMesh.current;
    onMesh.current = mesh && { sessionId, groups: mesh.groups };
    if (mesh && was?.sessionId === sessionId) setSelected((cur) => (cur.length ? cur.map((f) => carried(f, was.groups, mesh.groups)) : cur));
  }, [mesh, sessionId]);
  const build = mesh?.build;
  useTellPicked(useMemo(() => (sessionId && build && selectedNotes.length ? { sessionId, n: picks, build, faces: selectedNotes } : null), [sessionId, build, picks, selectedNotes]));
  const viewport = useRef<ViewportHandle>(null);
  /** The drawings on the part, with this page's edits on top (Draw.tsx); the pen Draw lays them with; whether this page shows them (the toolbar's eye; Draw shows them); a label's point while its words are typed. */
  const drawings = useDrawings(sessionId ? postedTo(sessionId) : null, view?.drawings, view?.history.length ?? 0, viewport);
  const [pen, setPen] = usePen(brand().id);
  const [drawingsShown, setDrawingsShown] = useState(true);
  const [labelDraft, setLabelDraft] = useState<LabelDraft | null>(null);
  const inkShown = drawingsShown || mode === "draw";
  // None known before the document's view comes: the drawings there as it comes are not new.
  const drawn = !view ? undefined : inkShown ? drawings.shown : NO_DRAWINGS;
  // A go with the pen is Draw mode's, from its start to its end: the next begins a drawing of its own.
  useEffect(() => {
    if (mode === "draw") return;
    drawings.endGo();
    setLabelDraft(null);
  }, [mode]);
  /**
   * What the person's drawings shown were as the last message went (none
   * before the first view): where they are otherwise now, their view goes
   * with the next message, the ink on it.
   */
  const inkSent = useRef<string | null>(null);
  const inkNow = useMemo(
    () =>
      (drawn ?? NO_DRAWINGS)
        .filter((d) => d.by === "person")
        .map((d) => `${d.id}:${d.strokes.map((x) => x.id).join(",")}:${d.labels.map((l) => `${l.id}=${l.text}`).join(",")}`)
        .join("|"),
    [drawn],
  );
  useEffect(() => {
    if (view && inkSent.current === null) inkSent.current = inkNow;
  }, [view, inkNow]);
  const inkChanged = inkNow !== "" && inkSent.current !== null && inkNow !== inkSent.current;
  /** The numbers the person's strokes shown go by, as the viewport tags them and a model is told them. */
  const inkNumbers = useMemo(() => strokeNumbers(drawn ?? NO_DRAWINGS), [drawn]);
  /** What another control asks the stage to show: a scene in the part's place (the plates, a plate's layers, a tab's own), or the part with a control more. */
  const shows = useOnStage(sessionId, editing);
  const onStage = !refused && shows?.scene ? shows : null;
  /** A spot asked to be shown, until the part is on the stage to show it on: the Print tab gives the stage back as it is asked (PrintStage.tsx). */
  const [spot, setSpot] = useState<{ spot: Spot } | null>(null);
  useSpotAsked(sessionId, (asked) => {
    setSpot({ spot: asked });
    openTab("editor");
  });
  useEffect(() => {
    if (!spot || onStage || !editing || !viewport.current) return;
    viewport.current.showSpot(spot.spot);
    setSpot(null);
  }, [spot, onStage, editing]);

  /**
   * What the person points at — the faces selected, and their own view of
   * their drawings, their strokes numbered — goes to the server as either
   * changes, so an agent outside the app sees it too (MCP's pointed).
   * Nothing is sent until something is pointed at or drawn; the report
   * after that clears it. Where the view cannot be pictured (a browser out
   * of canvas memory gives no 2D context), the faces go without it.
   */
  const pointedSent = useRef(false);
  const inked = inkNow !== "";
  useEffect(() => {
    const some = selectedNotes.length > 0 || inked;
    if (!sessionId || (!some && !pointedSent.current)) return;
    pointedSent.current = some;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const own = inked && viewport.current ? await viewport.current.capture().catch(() => null) : null;
      if (cancelled) return;
      const body = { faces: selectedNotes, drawn: own, section: viewport.current?.sectionState().plane };
      void sendJson(`/api/session/${sessionId}/pointing`, body, { method: "PUT" }).catch(() => undefined);
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sessionId, selectedNotes, inkNow, onScreen]);
  /** Changes whenever the viewport drops what it derived from the part for new geometry, so Explode and Play start over; a recolor keeps it. */
  const [epoch, setEpoch] = useState<string | null>(null);
  /**
   * The part is off rest, posed by Play or Move. Back at rest, a face
   * selected on a pose of its motions goes with its piece to where it is at
   * rest (FaceGroup `rest`); one on no piece goes, said in one line, whose
   * Undo shows the pose again (`left`) with it selected.
   */
  const [posed, setPosed] = useState(false);
  const undo = useUndo();
  const onPosed = (now: boolean, left?: LeftPose) => {
    setPosed(now);
    // Back off rest, Undo would move the part from where the person has it.
    if (now) return undo.drop();
    const posedOn = (f: FaceGroup) => !!f.motions;
    const gone = selected.filter((f) => posedOn(f) && !f.rest);
    const atRest = (f: FaceGroup): FaceGroup[] => {
      if (!posedOn(f)) return [f];
      if (!f.rest) return [];
      const { motions: _motions, rest, ...face } = f;
      return [{ ...face, center: rest }];
    };
    if (selected.some(posedOn)) setSelected((cur) => cur.flatMap(atRest));
    if (!left || !gone.length) return;
    undo.offer(`Returned to rest pose; cleared ${plural(gone.length, "selected face")}.`, async () => {
      if (await viewport.current?.putBack(left)) setSelected((cur) => [...cur, ...gone.filter((f) => !cur.some((x) => x.faceId === f.faceId))]);
    });
  };
  // What Undo would put back is of the part on screen: a part that can move otherwise has none of it.
  const motion = mesh?.motion;
  useEffect(() => undo.drop(), [motion]);
  // Drawing on an assembly is done on its pulled-apart mesh, whose pieces have names: fetched as Draw is picked, as Explode would.
  // A program's explode slider, or an exact assembly's own.
  const explode = view?.explode;
  const explodes = !!explode;
  useEffect(() => {
    if (mode === "draw" && explodes && epoch && !building) void viewport.current?.loadExplode();
  }, [mode, explodes, epoch, building]);
  /** The Hardware switch: the part shown with its bought parts drawn (CAD's explode.ts hardwareView), only for a program that draws any. */
  const [hardware, setHardware] = useState(false);
  const [hardwareState, setHardwareState] = useState<HardwareState>(null);
  // Hardware belongs to Editor (when switched on) and Try it (always); Stress test operates strictly on printed solids.
  const hardwareOn = (tab === "try" || (editing && hardware)) && !!view?.panel.hardware;
  // A project's assembly is of the things its parts fit as much as of what is printed: its reference parts show from the start.
  const assemblyWithHardware = !!view?.members && !!view?.panel.hardware;
  useEffect(() => {
    if (assemblyWithHardware) setHardware(true);
  }, [assemblyWithHardware, sessionId]);
  const parts = view?.parts ?? [];
  const [tree, setTree] = useState(false);
  const treeOpen = tree && editing;
  const bomView = view as (CadView & BomView & { ticked?: string[] }) | null;
  const onHand = useOnHand(parts.length > 0 || (bomView?.bought?.length ?? 0) > 0);
  const printer = useLoaded(readinessOn || treeOpen);
  const spools = printer.loaded && "spools" in printer.loaded ? printer.loaded.spools : undefined;
  const readying = !!sessionId && !!view?.build && (readinessOn || treeOpen);
  const bill = useQuery({ ...billQuery(sessionId ?? "", view?.build), enabled: readying }).data?.bill;
  const slicing = useQuery({ ...slicesQuery(sessionId ?? "", view?.build, bomView?.printChoices), enabled: readying }).data?.slicing;
  const filamentMaterials = useMemo(() => new Map(slicesIn(slicing)?.projectFilaments.flatMap(({ color, type }) => (color ? [[color.toLowerCase(), type] as const] : []))), [slicing]);
  const readiness = useMemo(
    () =>
      computeReadiness({
        parts,
        bought: bomView?.bought ?? [],
        purchases: bomView?.purchases,
        stock: onHand?.items,
        ticked: bomView?.ticked,
        billPrinted: bill?.printed,
        filamentMaterials,
        spools,
      }),
    [parts, bomView?.bought, bomView?.purchases, onHand?.items, bomView?.ticked, bill?.printed, filamentMaterials, spools],
  );
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  const [hoveredBody, setHoveredBody] = useState<number | null>(null);
  const [partMenu, setPartMenu] = useState<{ part: PartEntry; x: number; y: number } | null>(null);
  const hoveredPart = useHoveredPart(sessionId);
  const pendingFocus = useRef<PartRef | null>(null);
  const bodyToPart = useMemo(() => {
    const map = new Map<number, PartEntry>();
    for (const p of parts) for (const b of p.bodies) map.set(b, p);
    return map;
  }, [parts]);
  useEffect(() => {
    if (!view?.hasPrintedPose && bedPose) setBedPose(false);
  }, [view?.hasPrintedPose, bedPose]);
  useEffect(() => {
    if (!partMenu) return;
    const close = () => setPartMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [partMenu]);
  useEffect(() => {
    if (!hiddenIds.size) return;
    const valid = new Set(parts.map((p) => p.id));
    if ([...hiddenIds].some((id) => !valid.has(id))) {
      setHiddenIds((cur) => new Set([...cur].filter((id) => valid.has(id))));
    }
  }, [parts]);
  const toggleHidden = (id: string) =>
    setHiddenIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleHiddenMany = (ids: readonly string[]) =>
    setHiddenIds((cur) => {
      const next = new Set(cur);
      const allHidden = ids.every((id) => next.has(id));
      for (const id of ids) {
        if (allHidden) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  const isolateIds = (ids: readonly string[]) =>
    setHiddenIds((cur) => {
      const keep = new Set(ids);
      const alreadySolo = parts.length > keep.size && ids.every((id) => !cur.has(id)) && cur.size === parts.length - keep.size;
      if (alreadySolo) return new Set();
      return new Set(parts.filter((p) => !keep.has(p.id)).map((p) => p.id));
    });
  const focusPart = (ref: PartRef) => {
    const undrawn = ref.kind === "bought" && !!view?.panel.hardware && !hardwareOn;
    if (!undrawn && editing) return viewport.current?.focusPart(ref);
    pendingFocus.current = ref;
    if (undrawn) setHardware(true);
    openTab("editor");
  };
  useFocusPartAsked(sessionId, focusPart);
  useEffect(() => {
    const ref = pendingFocus.current;
    if (!ref || !editing || (ref.kind === "bought" && !!view?.panel.hardware && (!hardwareOn || hardwareState !== null))) return;
    pendingFocus.current = null;
    viewport.current?.focusPart(ref);
  }, [hardwareOn, hardwareState, editing]);
  const ghostIds = useMemo(() => (readinessOn ? ghostIdsFor(readiness.statuses, readinessFilter) : undefined), [readinessOn, readiness.statuses, readinessFilter]);
  const display = useMemo<PartDisplay | null>(
    () =>
      parts.length
        ? {
            parts,
            hiddenIds: editing ? hiddenIds : NONE_HIDDEN,
            highlight: hoveredPart,
            ...(readinessOn ? { readinessColors: readinessColorMap(readiness.statuses), ghostIds } : {}),
            ...(seeInside ? { xray: true } : {}),
          }
        : null,
    [parts, hiddenIds, editing, hoveredPart, readinessOn, readiness.statuses, ghostIds, seeInside],
  );
  const hoveredEntry = (hoveredPart ? parts.find((p) => matchesPart(p, hoveredPart)) : null) ?? (hoveredBody !== null ? (bodyToPart.get(hoveredBody) ?? null) : null);
  const hoveredStatus: ReadinessStatus | undefined = hoveredEntry ? readiness.statuses.get(hoveredEntry.id) : undefined;
  const visiblePieceCount = useMemo(() => {
    if (!hardwareOn) return view?.pieces?.length;
    return parts.reduce((n, p) => n + p.count, 0) || view?.pieces?.length;
  }, [hardwareOn, parts, view?.pieces]);
  const programMotion = view?.programMotion ?? "";
  const capture = useCapture(viewport, `${(view?.title ?? brand().id).replace(/[\\/:*?"<>|]+/g, "-")} v${view?.history.length ?? 0}`, { moves: !!view?.panel.moves, explodes });
  /** The stage's own box, which the toolbar's panels stay inside. */
  const [pane, setPane] = useState<HTMLDivElement | null>(null);

  const canDraw = !!sessionId && !refused && !loadingBuild;
  const inkVisible = inkShown && drawings.shown.length > 0;
  const waiting = building || rendering;
  const showBottomLeft =
    editing &&
    !onStage &&
    ((!refused && built && mode !== "draw" && (!!hoveredEntry || (!treeOpen && hiddenIds.size > 0) || (readinessOn && parts.length > 0) || (fitMapOn && (!!fitMapStats || fitMapLoading)))) ||
      (own && mode === "select" && selected.length > 0) ||
      mode === "measure");

  const chips: Chip[] = [
    ...pointedAt.map((f, i) => {
      const said = faceLabel(selectedNotes[i]);
      return { key: `face-${f.faceId}`, className: "bg-select/15 text-select", label: said, words: said, title: said, remove: () => toggleFace(f, true) };
    }),
    // The person's drawings the next message tells of; taken off, one is hidden, and not told.
    ...(inkChanged ? (drawn ?? NO_DRAWINGS).filter((d) => d.by === "person") : []).map((d) => {
      const said = drawingChip(d);
      return { key: `drawing-${d.id}`, className: "bg-primary/15 text-primary", label: `✎ ${said}`, words: said, title: drawingNotes([d], inkNumbers).join("\n"), remove: () => drawings.show(d.id, true) };
    }),
  ];

  const trying = tab === "try" && !onStage;
  const physics = usePhysics({ active: trying, sessionId, build: view?.build ?? null, viewport, ask, working: building || !!doing, own });
  const stressing = tab === "stress" && !onStage;
  const sim = useSimulation({ sessionId, build: view?.build, active: stressing, viewport, onAsk: (words) => ask({ words }) });
  const printedParts = useMemo(() => parts.filter((p) => p.kind === "printed"), [parts]);
  // A go with the pen, or a measurement, is the editor's: it ends as the person leaves.
  useEffect(() => {
    if (!editing) setMode("select");
  }, [editing]);
  const exploded = useExplode({ programMotion, explode, epoch, viewport, showing: editing });

  const unseen = useUnseen(sessionId, tabs, tab);
  const writing = useMemo(() => tabsWritten(doing?.writing ?? "", tabs, view?.code ?? ""), [doing?.writing, tabs, view?.code]);
  const ideas = useMemo(() => (view && built ? studyIdeas(view) : []), [view, built]);
  /** Follow: as a build of the agent's lands, the tab it changed opens; the editor where it changed the part alone. */
  const [follow, setFollow] = useKeptSwitch(`${brand().id}.follow`, false);
  const workedAt = useRef(0);
  if (doing) workedAt.current = Date.now();
  const landed = useRef({ build: view?.build, tabs });
  useEffect(() => {
    const was = landed.current;
    landed.current = { build: view?.build, tabs };
    if (!follow || !built || !was.build || was.build === view?.build || Date.now() - workedAt.current > LANDS_MS) return;
    const changed = tabsChanged(was.tabs, tabs);
    openTab((changed.find((t) => !was.tabs.some((w) => w.label === t.label)) ?? changed[0])?.id ?? "editor");
  }, [view?.build, tabs]);
  /** Why nothing more can be asked for from the bar now, where it cannot. */
  const refusal = building || doing ? "The agent is at work: ask when it is done" : view?.report?.ok === false ? "The part has to build first" : asks ? undefined : "The measuring sheet is waiting for you first";
  /** A tab picked: the editor gives the stage back to the part, where the Print tab's plates or layers were over it. */
  const pick = (to: StageTab) => {
    if (to === "editor" && editing && onStage && sessionId) choose(sessionId, { stage: "model" });
    openTab(to);
  };
  /** The agent's words stand by the part while the part is what is on the stage. */
  const labeled = !!doing && editing && built && !refused && !onStage && mode !== "draw";

  const hasParts = built && parts.length > 0;
  const switches: Switch[] = [
    ...(built && exploded.offered ? [{ id: "explode", label: "Explode", icon: UnfoldVerticalIcon, on: exploded.on, onChange: exploded.toggle, disabled: (waiting && !exploded.on) || !epoch, busy: exploded.preparing, about: "pull the assembly's pieces apart, as far as its slider says, and put them together again" }] : []),
    ...(built ? [{ id: "section", label: "Section", icon: SplitSquareHorizontalIcon, on: section, onChange: setSection, about: "cut the part open on a plane to see walls and cavities" }] : []),
    ...(hasParts ? [{ id: "xray", label: "X-ray", icon: Layers3Icon, on: xrayOn, onChange: switchLens("xray"), about: "see through what holds other parts, so what is inside it shows" }] : []),
    ...(built && view?.panel.hardware
      ? [
          {
            id: "hardware",
            label: "Hardware",
            icon: BoltIcon,
            on: hardwareOn,
            onChange: setHardware,
            disabled: waiting,
            busy: hardwareState === "loading",
            about: "draw the bought parts — screws, nuts, bearings — where they go. A view: the program, its checks and its exports stay without them",
            ...(hardwareOn && hardwareState === "not drawn" ? { fault: { said: "not drawn", about: "The part with its hardware drawn did not come: it does not build with the switch on, or the server did not answer. Turn Hardware off and on to ask again; the next build asks again too." } } : {}),
          },
        ]
      : []),
  ];
  const more: Switch[] = [
    ...(hasParts ? [{ id: "readiness", label: "Readiness", icon: CircleCheckBigIcon, on: readinessOn, onChange: switchLens("readiness"), about: "Color each part by what is had, on its way, to buy and to print" }] : []),
    ...(hasParts && view?.panel.hardware ? [{ id: "fit", label: "Fit map", icon: GaugeIcon, on: fitMapOn, onChange: switchLens("fit"), busy: fitMapLoading, about: "Color the printed surfaces by the room they leave the bought parts" }] : []),
    ...(built && view?.hasPrintedPose ? [{ id: "bed", label: "Print bed", icon: LayoutGridIcon, on: onBed, onChange: switchBedPose, about: "Lay the pieces out as they go on the print bed" }] : []),
    ...(built && finished ? [{ id: "finishes", label: "Finishes", icon: SparklesIcon, on: finishes, onChange: switchLens("finishes"), about: "Show each piece in its finish — paint, chrome, glass — without the feature lines" }] : []),
    ...(drawings.shown.length ? [{ id: "drawings", label: "Drawings", icon: SplineIcon, on: inkShown, onChange: setDrawingsShown, disabled: !canDraw, about: "Show the drawings, on this page only" }] : []),
  ];

  return {
    pane: (cover) => (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {sessionId && (
        <StageTabs
          tabs={tabs}
          tab={tab}
          onTab={pick}
          unseen={unseen}
          writing={writing}
          ideas={ideas}
          adds={addsWith(!!labs)}
          ask={built ? ask : undefined}
          refusal={refusal}
          own={own}
          atWork={doing && <AtWorkBar said={labeled ? undefined : doing.said} follow={follow} onFollow={setFollow} phone={phone} />}
          boundary={pane}
        />
      )}
      <div id={STAGE_PANEL} role={sessionId ? "tabpanel" : undefined} aria-labelledby={sessionId ? stageTabId(tab) : undefined} className={cn("flex min-h-0 min-w-0 flex-1 overflow-hidden", phone && "flex-col")}>
      <div ref={setPane} className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--viewport)]">
        {sessionId && refused && <PartPicture picture={built && view?.build ? `/api/session/${encodeURIComponent(sessionId)}/picture?build=${encodeURIComponent(view.build)}` : undefined} refused={refused} />}
        {sessionId && !refused && (
          <Viewport
            ref={viewport}
            sessionId={sessionId}
            mesh={mesh}
            motions={view?.motions}
            onPick={editing ? toggleFace : NO_PICK}
            selectedFaceIds={selectedIds}
            mode={mode}
            onMeasure={(picks, reading) => setMeasured({ picks, reading })}
            onEpoch={setEpoch}
            onPosed={onPosed}
            hardware={hardwareOn}
            frameHardware={editing}
            onHardware={setHardwareState}
            finishes={finishes}
            display={display}
            onStage={onStage}
            drawings={drawn}
            draw={mode === "draw" ? { pen, onInk: drawings.draw, onErase: drawings.erase, onLabel: (at, { x, y }, of) => setLabelDraft({ at, x, y, of }) } : undefined}
            numbered={mode === "draw" || inkChanged}
            physicsGrab={trying ? { heldBodyId: physics.held?.bodyId ?? null, ...physics.grab } : undefined}
            onSimPick={stressing && (sim.tool === "clamp" || sim.tool === "force") ? sim.handleSurfacePick : undefined}
            simPickBody={sim.scenario.clamps.length > 0 || sim.scenario.forces.length > 0 ? sim.scenario.body : undefined}
            onHoverBody={parts.length && editing ? setHoveredBody : undefined}
            onBodyContextMenu={
              parts.length && editing
                ? (body, pos) => {
                    const part = bodyToPart.get(body);
                    if (!part || !pane) return;
                    const rect = pane.getBoundingClientRect();
                    setPartMenu({ part, x: Math.min(rect.width - 196, Math.max(8, pos.x - rect.left)), y: Math.min(rect.height - 200, Math.max(8, pos.y - rect.top)) });
                  }
                : undefined
            }
          />
        )}

        {sessionId && !refused && !onStage && built && mode === "select" && editing && <Handles sessionId={sessionId} viewport={viewport} />}

        {labeled && <AtWorkLabel said={doing.said} viewport={viewport} />}

        <div className={cn("pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-col items-end gap-2 p-2", (refused || onStage || !editing) && "hidden")}>
          <ViewportToolbar
            switches={switches}
            more={more}
            ortho={ortho}
            onOrtho={switchOrtho}
            viewport={viewport}
            capture={capture}
            disabled={!onScreen}
            canDraw={canDraw}
            inkVisible={inkVisible}
            boundary={pane}
            // Of the build on screen, the last good one where the latest edit did not build: its own views go on working (the view's panel and CAD's routes are of it).
            has={{ speed: built && playOffered(view?.motions), motion: built && (view?.motions?.length ?? 0) > 1 }}
            controls={
              sessionId && onScreen
                ? (room) => (
                    <>
                      <SpinControl programMotion={programMotion} motions={view?.motions} posed={posed} busy={waiting} epoch={epoch} viewport={viewport} sessionId={sessionId} room={room} hardwareOn={hardwareOn} onRequireHardware={() => setHardware(true)} />
                      <MoveControl motions={view?.motions} programMotion={programMotion} busy={waiting} epoch={epoch} posed={posed} viewport={viewport} boundary={room.boundary} hardwareOn={hardwareOn} onRequireHardware={() => setHardware(true)} />
                    </>
                  )
                : undefined
            }
            parts={hasParts ? { open: tree, onOpen: setTree } : undefined}
          />
          {exploded.on && (
            <div className="pointer-events-auto max-w-full">
              <ExplodeCard exploded={exploded} pieces={visiblePieceCount ?? 0} busy={waiting || !epoch} />
            </div>
          )}
          {cutOpen && (
            <div className="pointer-events-auto max-w-full">
              <SectionControls viewport={viewport} />
            </div>
          )}
          {shows && !shows.scene && <div className="flex w-full">{shows.overlay}</div>}
          {undo.notice && <div className="pointer-events-auto w-[min(420px,100%)]">{undo.notice}</div>}
          {treeOpen && hasParts && mode !== "draw" && (
            <PartsTree
              parts={parts}
              hiddenIds={hiddenIds}
              onToggleHidden={toggleHidden}
              onToggleHiddenMany={toggleHiddenMany}
              onIsolate={isolateIds}
              onShowAll={() => setHiddenIds(new Set())}
              hovered={hoveredPart}
              onHover={(ref) => setHoveredPart(sessionId, ref)}
              onFocus={(p) => focusPart({ kind: p.kind, name: p.name })}
              onClose={() => setTree(false)}
              statusById={readiness.statuses}
              reasonById={readiness.reasons}
              ghostIds={ghostIds}
              hardwareOn={hardwareOn}
            />
          )}
        </div>

        {onStage && <div className={cn("pointer-events-none absolute inset-x-0 top-0", phone && editing ? "bottom-11" : "bottom-0")}>{onStage.overlay}</div>}

        {showBottomLeft && (
          <div className={cn("pointer-events-none absolute bottom-16 left-3 z-10 flex flex-col items-start gap-1.5 pointer-coarse:bottom-[76px]", phone ? "max-w-[calc(100%-24px)]" : "max-w-[calc(100%-124px)]")}>
            {!refused && built && hoveredEntry && (
              <div
                data-testid="viewport-part-badge"
                className="pointer-events-none inline-flex max-w-full items-center gap-1.5 rounded-md border border-border-strong bg-surface/95 px-2.5 py-1 text-meta text-foreground shadow-lg backdrop-blur"
              >
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    hoveredStatus === "buy"
                      ? "bg-destructive"
                      : hoveredStatus === "shipping"
                        ? "bg-primary"
                        : hoveredStatus === "to_print"
                          ? "bg-warning"
                          : hoveredStatus === "have" || hoveredStatus === "printed"
                            ? "bg-success"
                            : "bg-select",
                  )}
                />
                {hoveredStatus === "have" || hoveredStatus === "printed" ? (
                  <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
                ) : hoveredStatus === "shipping" ? (
                  <TruckIcon aria-hidden="true" className="size-3 shrink-0 text-primary" />
                ) : hoveredStatus === "buy" ? (
                  <ShoppingCartIcon aria-hidden="true" className="size-3 shrink-0 text-destructive" />
                ) : hoveredStatus === "to_print" ? (
                  <PrinterIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
                ) : null}
                <span className="truncate font-medium">
                  {hoveredEntry.name}
                  {hoveredEntry.count > 1 ? ` ×${hoveredEntry.count}` : ""}
                </span>
                <span className="shrink-0 text-dim">{readiness.reasons.get(hoveredEntry.id) ?? (hoveredEntry.kind === "bought" ? "Have" : "Printed")}</span>
              </div>
            )}

            {!refused && built && !treeOpen && hiddenIds.size > 0 && (
              <button
                type="button"
                data-testid="viewport-hidden-chip"
                onClick={() => setHiddenIds(new Set())}
                title="Show all hidden parts"
                className="pointer-events-auto inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-primary/40 bg-surface/95 px-2.5 py-1 text-meta text-foreground shadow-lg backdrop-blur transition-colors hover:border-primary/70 hover:bg-surface-2"
              >
                <EyeOffIcon className="size-3.5 shrink-0 text-primary" />
                <span>{hiddenIds.size} hidden</span>
                <span className="text-dim">·</span>
                <span className="font-medium text-primary">Show all</span>
              </button>
            )}

            {!refused && built && readinessOn && parts.length > 0 && (
              <div
                data-testid="readiness-bar"
                className="pointer-events-auto relative flex max-w-full flex-col gap-1.5 rounded-lg border border-border-strong bg-surface/95 px-2.5 py-1.5 text-meta shadow-lg shadow-black/40 backdrop-blur"
              >
                <LensOff name="Readiness" onOff={() => setLens(null)} />
                <div className="flex flex-wrap items-center gap-2 pr-7">
                  <span data-testid={hoveredEntry ? undefined : "viewport-part-badge"} className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        readiness.counts.buy
                          ? "bg-destructive"
                          : readiness.counts.shipping
                            ? "bg-primary"
                            : readiness.counts.toPrint
                              ? "bg-warning"
                              : "bg-success",
                      )}
                    />
                    <span>{readinessSummaryText(readiness.counts)}</span>
                  </span>
                  <span className="hidden h-3.5 w-px bg-border sm:inline-block" />
                  <div className="inline-flex items-center gap-0.5 rounded-md border border-border bg-background p-0.5" role="radiogroup" aria-label="Availability filter">
                    {(
                      [
                        ["ready", `Ready (${readiness.counts.ready})`],
                        ["ordered", `+ Shipping (${readiness.counts.ready + readiness.counts.shipping})`],
                        ["all", `All (${readiness.counts.total})`],
                      ] as const
                    ).map(([id, text]) => (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={readinessFilter === id}
                        onClick={() => setReadinessFilter(id)}
                        className={cn(
                          "cursor-pointer rounded px-2 py-0.5 font-medium text-meta transition-colors",
                          readinessFilter === id ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {text}
                      </button>
                    ))}
                  </div>
                </div>
                <div aria-label="Readiness legend" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-border/60 border-t pt-1 text-[11px] text-muted-foreground select-none">
                  <span className="inline-flex items-center gap-1">
                    <span className="size-1.5 rounded-full bg-success" />
                    <CheckIcon aria-hidden="true" className="size-3 text-success" />
                    Have / Printed
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="size-1.5 rounded-full bg-primary" />
                    <TruckIcon aria-hidden="true" className="size-3 text-primary" />
                    Shipping
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="size-1.5 rounded-full bg-destructive" />
                    <ShoppingCartIcon aria-hidden="true" className="size-3 text-destructive" />
                    To buy
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="size-1.5 rounded-full bg-warning" />
                    <PrinterIcon aria-hidden="true" className="size-3 text-warning" />
                    To print
                  </span>
                </div>
              </div>
            )}

            {!refused && built && fitMapOn && (fitMapStats || fitMapLoading) && (
              <div
                data-testid="fit-map-bar"
                className="pointer-events-auto relative flex max-w-full flex-col gap-1.5 rounded-lg border border-border-strong bg-surface/95 px-2.5 py-1.5 text-meta shadow-lg shadow-black/40 backdrop-blur"
              >
                <LensOff name="Fit map" onOff={() => setLens(null)} />
                {fitMapLoading && !fitMapStats ? (
                  <span className="animate-pulse text-muted-foreground">Measuring clearance against bought hardware…</span>
                ) : fitMapStats ? (
                  <>
                    <div className="flex flex-col items-start gap-0.5 pr-7">
                      {fitShown?.far && <span className="font-medium text-foreground">Nothing within {FIT_REACH} mm of bought hardware</span>}
                      {fitShown?.told.slice(0, FIT_PAIRS).map((pair) => (
                        <Button
                          key={`${pair.printed}\n${pair.bought}`}
                          size="xs"
                          variant={clashes(pair) ? "destructive" : "ghost"}
                          className="max-w-full"
                          onClick={() => viewport.current?.showSpot({ at: pair.at, name: fitSaid(pair) })}
                        >
                          <CrosshairIcon />
                          <span className="truncate">
                            {fitShown.far ? `Nearest: ${fitSaid(pair)}` : fitSaid(pair)}
                            {pair.alike > 1 ? `, tightest of ${pair.alike}` : ""}
                          </span>
                        </Button>
                      ))}
                      {fitShown && fitShown.told.length > FIT_PAIRS && <span className="px-2 text-muted-foreground">{plural(fitShown.told.length - FIT_PAIRS, "more pair")}, none tighter</span>}
                    </div>
                    <div aria-label="Fit map legend" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-border/60 border-t pt-1 text-[11px] text-muted-foreground select-none">
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-full bg-[#ef4444]" />
                        Interfering &lt; −0.02 mm ({fitMapStats.interferingAreaMm2} mm²)
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-full bg-[#f59e0b]" />
                        Touching ({fitMapStats.touchingAreaMm2} mm²)
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-full bg-[#22c55e]" />
                        Close 0.05–0.5 mm ({fitMapStats.closeFitAreaMm2} mm²)
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-full bg-[#3b82f6]" />
                        Clear &gt; 0.5 mm
                      </span>
                    </div>
                  </>
                ) : null}
              </div>
            )}

            {/* With a rail the faces picked are chips in its message box; without one, an agent of the person's own reads them over MCP. */}
            {own && mode === "select" && selected.length > 0 && (
              <div className="pointer-events-none max-w-[380px] rounded-lg border border-select/30 bg-surface/95 px-3 py-2 text-meta text-foreground shadow-lg">
                {`${selected.length} face${selected.length > 1 ? "s" : ""} picked. Your agent sees ${selected.length > 1 ? "them" : "it"} with ${brand().name}'s pointed tool.`}
              </div>
            )}

            {mode === "measure" && (
              <div className="pointer-events-auto max-w-[380px] rounded-lg border border-measure/30 bg-surface/95 px-3 py-2 text-meta text-foreground shadow-lg">
                {measured.reading ? (
                  <>
                    <div className="font-mono text-body text-measure">{measured.reading.title}</div>
                    {measured.reading.details.map((d, i) => (
                      <div key={i} className="font-mono text-muted-foreground">
                        {d}
                      </div>
                    ))}
                    <div className="mt-1.5 flex items-center gap-2">
                      {measured.picks.length === 1 && <span className="flex-1 text-dim">Pick a second edge or point for a distance</span>}
                      <span className="flex-1" />
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => ask({ words: `Measured: ${measured.reading!.title}${measured.reading!.details.length ? ` (${measured.reading!.details.join("; ")})` : ""}.`, add: true })}
                        title={own ? "Copy this measurement, to paste into your agent" : "Put this measurement in the message box"}
                      >
                        {own ? "Copy" : "Add to message"}
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => viewport.current?.clearMeasure()}>
                        Clear
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="text-muted-foreground">
                    <span className="pointer-coarse:hidden">Click an edge, or a point on a face. Two picks give a distance; Esc clears.</span>
                    <span className="hidden pointer-coarse:inline">Tap an edge, or a point on a face. Two taps give a distance.</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {partMenu && (
          <div
            role="menu"
            data-testid="viewport-part-menu"
            onPointerDown={(e) => e.stopPropagation()}
            style={{ left: partMenu.x, top: partMenu.y }}
            className="pointer-events-auto absolute z-30 min-w-44 rounded-lg border border-border-strong bg-surface/95 p-1 text-meta shadow-xl shadow-black/50 backdrop-blur"
          >
            <div className="truncate border-border/70 border-b px-2 py-1 font-medium text-foreground">
              {partMenu.part.name}
              {partMenu.part.group && <span className="ml-1 font-normal text-dim">· {partMenu.part.group}</span>}
            </div>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                toggleHidden(partMenu.part.id);
                setPartMenu(null);
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-foreground hover:bg-surface-3"
            >
              <EyeOffIcon className="size-3.5 text-muted-foreground" />
              Hide {partMenu.part.name}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                isolateIds([partMenu.part.id]);
                setPartMenu(null);
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-foreground hover:bg-surface-3"
            >
              <FocusIcon className="size-3.5 text-muted-foreground" />
              Isolate {partMenu.part.name}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                focusPart({ kind: partMenu.part.kind, name: partMenu.part.name });
                setPartMenu(null);
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-foreground hover:bg-surface-3"
            >
              <CrosshairIcon className="size-3.5 text-muted-foreground" />
              Focus
            </button>
            {partMenu.part.group && (
              <>
                <div className="my-1 h-px bg-border" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const ids = parts.filter((p) => p.group === partMenu.part.group).map((p) => p.id);
                    isolateIds(ids);
                    setPartMenu(null);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-foreground hover:bg-surface-3"
                >
                  <FocusIcon className="size-3.5 text-muted-foreground" />
                  Isolate {partMenu.part.group}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const ids = parts.filter((p) => p.group === partMenu.part.group).map((p) => p.id);
                    toggleHiddenMany(ids);
                    setPartMenu(null);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-foreground hover:bg-surface-3"
                >
                  <EyeOffIcon className="size-3.5 text-muted-foreground" />
                  Hide {partMenu.part.group}
                </button>
              </>
            )}
            {hiddenIds.size > 0 && (
              <>
                <div className="my-1 h-px bg-border" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setHiddenIds(new Set());
                    setPartMenu(null);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1 text-left text-primary hover:bg-surface-3"
                >
                  <EyeIcon className="size-3.5" />
                  Show all ({hiddenIds.size} hidden)
                </button>
              </>
            )}
          </div>
        )}

        {!phone && (onStage ? onStage.cube : built || inkVisible) && !refused && !trying && mode !== "draw" && <ViewCube viewport={viewport} ortho={ortho} onOrtho={switchOrtho} tools={!editing || !!onStage} />}

        {sessionId && !refused && editing && !onStage && mode !== "draw" && <EditorDock mode={mode} onMode={setMode} off={(m) => (m === "draw" ? !canDraw : !onScreen)} ask={built ? (words) => ask({ words, send: true }) : undefined} />}

        {cover}

        {mode === "draw" && !onStage && canDraw && <DrawPanel drawings={drawings} pen={pen} onPen={setPen} onDone={() => setMode("select")} viewport={viewport} boundary={pane} label={labelDraft} onLabel={setLabelDraft} phone={phone} hasPart={built} />}

        {stressing && (
          <>
            <SimAnnotations
              viewport={viewport}
              scenario={sim.scenario}
              result={sim.result}
              live={sim.live}
              forceScales={sim.forceScales}
              exaggerate={sim.exaggerateOn ? sim.exaggerateFactor : 1}
              onLiveScale={sim.handleLiveScale}
              onCommitScale={sim.handleCommitScale}
              onMoveForcePreview={sim.handleMoveForcePreview}
              onMoveForceCommit={sim.handleMoveForceCommit}
              onUpdateForce={sim.handleUpdateForce}
              onRemoveForce={sim.handleRemoveForce}
              onRemoveClamp={sim.handleRemoveClamp}
            />
            <SimStageOverlays
              scenarios={sim.scenarios}
              activeId={sim.activeId}
              scenario={sim.scenario}
              printedParts={printedParts}
              feaAvailable={sim.feaAvailable}
              tool={sim.tool}
              onTool={sim.setTool}
              onSelectScenario={sim.handleSelectScenario}
              onAddScenario={sim.handleAddScenario}
              onRemoveScenario={sim.handleRemoveScenario}
              onUpdateScenario={sim.updateScenario}
              onResetScenario={sim.handleResetScenario}
              hasResult={!!sim.result}
              cut={stressCut}
              onCut={setStressCut}
              cutControls={cutOpen && <SectionControls viewport={viewport} />}
              onStrengthen={sim.handleStrengthen}
            />
          </>
        )}

        {trying && <TryStage physics={physics} viewport={viewport} phone={phone} inside={inside} onInside={setInside} ask={(words) => ask({ words, send: true })} />}
      </div>

      {trying && <TryPanel physics={physics} phone={phone} refusal={refusal} own={own} />}
      {stressing && (
        <SimResultsPanel
          phone={phone}
          scenario={sim.scenario}
          onUpdateScenario={sim.updateScenario}
          feaAvailable={sim.feaAvailable}
          feaDesktop={sim.feaDesktop}
          feaHint={sim.feaHint}
          installingFea={sim.installingFea}
          onInstallFea={() => void sim.handleInstallFea()}
          result={sim.result}
          live={sim.live}
          solving={sim.solving}
          roughPreview={sim.roughPreview}
          error={sim.error}
          exaggerateOn={sim.exaggerateOn}
          exaggerateFactor={sim.exaggerateFactor}
          onToggleExaggerate={sim.setExaggerateOn}
          onExaggerateFactor={sim.setExaggerateFactor}
          onFindWeakPoint={sim.handleFindWeakPoint}
          onExplain={sim.handleExplain}
        />
      )}
      {sessionId && view?.build && !editing && (
        <TabFrame key={tab} label={tabs.find((t) => t.id === tab)?.label ?? ""} phone={phone}>
          {drawTab(tab, {
            sessionId,
            build: view.build,
            ticked: (view as { ticked?: string[] }).ticked,
            rev: view.rev,
            phone,
            own,
            ask: (words) => ask({ words, send: true }),
            request: (request) => ask({ request }),
            showPrint: () => showTab("print"),
          })}
        </TabFrame>
      )}
      </div>
      </div>
    ),
    fullStage: !editing,
    open: pick,
    drawing: mode === "draw" || inkVisible,
    savedDrawings: (view?.drawings?.length ?? 0) > 0,
    pointing: {
      chips,
      drawn: inkChanged && (drawn ?? NO_DRAWINGS).some((d) => d.by === "person"),
      asked: { faces: selectedNotes },
      clear: () => {
        // What was not told of, on another tab, is still picked.
        if (editing) setSelected([]);
        inkSent.current = inkNow;
      },
      keep: () => {
        const kept = selected;
        const ink = inkSent.current;
        return () => {
          setSelected((now) => (now.length ? now : kept));
          inkSent.current = ink;
        };
      },
    },
    body: () => ({ section: viewport.current?.sectionState().plane }),
    picture: async () => {
      const blob = await viewport.current?.screenshot();
      return blob ? new File([blob], "viewport.png", { type: "image/png" }) : null;
    },
    commands: {
      picture: built || inkVisible ? capture.picture : undefined,
      clip: built && !capture.recording ? capture.clip : undefined,
      draw: canDraw ? () => setMode("draw") : undefined,
    },
  };
}

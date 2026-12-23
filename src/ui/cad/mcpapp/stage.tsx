import { BoltIcon, CrosshairIcon, Maximize2Icon, MousePointer2Icon, MoveIcon, PencilIcon, RulerIcon, ScissorsIcon, UnfoldVerticalIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { cn } from "@platform/ui/utils.ts";
import { type Drawing, type Edit as DrawingEdit, strokesAndLabels } from "../../../cad/drawings";
import { faceLabel, type FaceNote } from "../../../cad/pointed";
import { DEFAULT_SECTION, type SectionPlane } from "../../../cad/section";
import type { DerivedInChat, MeshInChat, PictureInChat } from "../../../cad/shared";
import { brand } from "../../../shared/built";
import { plural } from "@platform/shared/fmt.ts";
import { DrawPanel, type LabelDraft, useDrawings, usePen } from "../Draw";
import type { Reading } from "../measure";
import { type FaceGroup, selectedNote, type ShownMesh } from "../mesh";
import { SectionControls } from "../Section";
import { type HardwareState, Viewport, type ViewMode, type ViewportHandle } from "../Viewport";
import { PartPicture, webglRefused } from "../webgl";
import { jpeg, MovedPast, type PartHandle, readMesh, setDerivedTarget } from "./host";

interface CadStageProps {
  document: string;
  version: number;
  stage: MeshInChat;
  askMesh: (mesh: string, from: number) => Promise<MeshInChat>;
  askDerived: (derived: string, from: number) => Promise<DerivedInChat>;
  askPicture: () => Promise<PictureInChat>;
  again: () => void;
  point: (pointed: { faces: FaceNote[]; section?: SectionPlane }, told: string) => Promise<void>;
  annotate: (edit: DrawingEdit, told: (drawings: Drawing[]) => string) => Promise<Drawing[] | undefined>;
  expose: (handle: PartHandle | null) => void;
}

const NOTE_MS = 6000;
const POINT_AFTER_MS = 800;
const SHOT_WIDTH = 640;

const drawnSoon = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

function drawnTold(drawings: Drawing[]): string {
  const theirs = drawings.filter((d) => d.by === "person" && !d.hidden);
  if (!theirs.length) return "the person has no drawings shown on the part now.";
  return `the person drew on the part: ${plural(theirs.length, "drawing")} of theirs (${strokesAndLabels(theirs)}); your pointed tool shows ${theirs.length === 1 ? "it" : "them"}, and read_drawings the points.`;
}

function PartStage({ document, version, stage, askMesh, askDerived, again, point, annotate, expose }: CadStageProps) {
  useEffect(() => {
    setDerivedTarget({ askDerived, again, mesh: stage.mesh });
  }, [askDerived, again, stage.mesh]);
  const viewport = useRef<ViewportHandle>(null);
  const [shown, setShown] = useState<ShownMesh | null>(null);
  const [failed, setFailed] = useState<string>();
  const meshWait = useRef<{ done: Promise<void>; settle: () => void }>({ done: Promise.resolve(), settle: () => {} });
  const [mode, setMode] = useState<ViewMode>("select");
  const [selected, setSelected] = useState<FaceGroup[]>([]);
  const [measured, setMeasured] = useState<Reading | null>(null);
  const drawings = useDrawings((edit) => annotate(edit, drawnTold), stage.drawings, version, viewport);
  const [pen, setPen] = usePen(brand().id);
  const [labelDraft, setLabelDraft] = useState<LabelDraft | null>(null);
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const [section, setSection] = useState(false);
  const [plane, setPlane] = useState<SectionPlane>(DEFAULT_SECTION);
  const [apart, setApart] = useState(0);
  const [moving, setMoving] = useState(false);
  const [moved, setMoved] = useState<Record<string, number>>({});
  const [hardware, setHardware] = useState(false);
  const [hardwareState, setHardwareState] = useState<HardwareState>(null);
  const explode = stage.explode;
  const motions = stage.motions ?? [];

  useEffect(() => {
    if (!stage.mesh) return;
    let current = true;
    let settle!: () => void;
    const done = new Promise<void>((r) => (settle = r));
    meshWait.current = { done, settle };
    readMesh(stage.mesh, stage, askMesh)
      .then((m) => {
        if (!current) return;
        setShown(m);
        setFailed(undefined);
      })
      .catch((e: unknown) => {
        if (!current) return;
        settle();
        if (e instanceof MovedPast) again();
        else setFailed(e instanceof Error ? e.message : String(e));
      });
    return () => {
      current = false;
      settle();
    };
    // Depend on the response object itself so re-reads after MovedPast fetch anew.
  }, [stage]);

  // Child <Viewport>'s useEffect([mesh]) runs before this parent effect, so settling here guarantees applyMesh has run.
  useEffect(() => {
    meshWait.current.settle();
  }, [shown]);

  const waitForMesh = async () => {
    let pending: Promise<void>;
    do {
      pending = meshWait.current.done;
      await pending;
    } while (meshWait.current.done !== pending);
  };

  const [note, setNote] = useState<string>();
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(undefined), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);
  const pressed = (done: Promise<unknown>) => void done.catch((e: unknown) => setNote(e instanceof Error ? e.message : String(e)));

  const pullApart = async (fraction: number) => {
    if (!explode) return;
    setApart(fraction);
    if (fraction > 0 && !(await viewport.current?.loadExplode())) throw new Error("the pieces did not come apart: their view did not come from the server; try again");
    viewport.current?.setExplode(explode.min + fraction * (explode.max - explode.min));
  };

  const pose = async (values: Record<string, number>) => {
    setMoved(values);
    if (!Object.keys(values).length) return viewport.current?.showRest();
    if (!(await viewport.current?.loadMotions())?.length) throw new Error("the part did not move: where its motions move it did not come from the server; try again");
    viewport.current?.showMotions(values);
  };

  const cut = (on: boolean, at?: SectionPlane) => {
    setSection(on);
    viewport.current?.setSection(on);
    if (at) {
      setPlane(at);
      viewport.current?.setSectionPlane(at);
    }
  };

  const latest = useRef({ pullApart, pose, cut, motions });
  latest.current = { pullApart, pose, cut, motions };
  useEffect(() => {
    if (!shown) return;
    const handle: PartHandle = {
      async show({ view, section: at, apart: fraction, motions: values }) {
        await waitForMesh();
        const v = viewport.current;
        if (!v) throw new Error("the part is not drawn");
        const known = latest.current.motions.map((m) => m.name);
        const unknown = Object.keys(values ?? {}).filter((name) => !known.includes(name));
        if (unknown.length) throw new Error(`the part has no motion named ${unknown.join(" or ")}: ${known.length ? `its motions are ${known.join(", ")}` : "it has none"}`);
        const outside = Object.entries(values ?? {}).flatMap(([name, val]) => {
          const m = latest.current.motions.find((x) => x.name === name)!;
          return val < m.from || val > m.to ? [`${name}: ${val} is outside its range, ${m.from} to ${m.to}`] : [];
        });
        if (outside.length) throw new Error(outside.join("; "));
        if (at === false) latest.current.cut(false);
        else if (at) latest.current.cut(true, at);
        if (fraction !== undefined) {
          if (!explode) throw new Error("this part is one piece: nothing to pull apart");
          await latest.current.pullApart(fraction);
        }
        if (values) await latest.current.pose(values);
        if (view) v.setView(view);
        await drawnSoon();
        const shot = await v.screenshot();
        if (!shot) throw new Error("the view could not be pictured");
        return jpeg(shot, SHOT_WIDTH);
      },
    };
    expose(handle);
    return () => expose(null);
  }, [shown, explode]);

  const pointedOnce = useRef(false);
  useEffect(() => {
    const some = selected.length > 0;
    if (!some && !pointedOnce.current) return;
    pointedOnce.current = some;
    const timer = setTimeout(async () => {
      const faces = selected.map(selectedNote);
      const told = some ? `the person points at ${faces.map(faceLabel).join("; ")}; your pointed tool shows it.` : "the person no longer points at anything.";
      await point({ faces, section: viewport.current?.sectionState().plane }, told).catch(() => undefined);
    }, POINT_AFTER_MS);
    return () => clearTimeout(timer);
  }, [selected]);

  // Entering Draw refreshes drawings from the server and prefetches exploded piece names so ink tracks pieces.
  useEffect(() => {
    if (mode === "draw") {
      again();
      if (explode && shown) void viewport.current?.loadExplode();
      return;
    }
    drawings.endGo();
    setLabelDraft(null);
  }, [mode]);

  const toggleFace = (f: FaceGroup | null, extend: boolean) => {
    if (!f) return setSelected([]);
    setSelected((now) => {
      const has = now.some((x) => x.faceId === f.faceId);
      if (!extend) return has && now.length === 1 ? [] : [f];
      return has ? now.filter((x) => x.faceId !== f.faceId) : [...now, f];
    });
  };

  if (!stage.mesh) return <p className="absolute inset-0 grid place-items-center text-meta text-muted-foreground">Nothing is built yet.</p>;

  const tool = (on: boolean, label: string, icon: ReactNode, onClick: () => void) => (
    <Button size="icon-sm" variant={on ? "active" : "ghost"} aria-label={label} title={label} aria-pressed={on} onClick={onClick}>
      {icon}
    </Button>
  );

  return (
    <div ref={setPane} className="absolute inset-0">
      <Viewport
        ref={viewport}
        sessionId={document}
        mesh={shown}
        motions={stage.motions}
        onPick={toggleFace}
        selectedFaceIds={selected.map((f) => f.faceId)}
        mode={mode}
        onMeasure={(_picks, reading) => setMeasured(reading)}
        onEpoch={() => {
          setApart(0);
          setMoved({});
        }}
        onPosed={() => undefined}
        hardware={hardware}
        onHardware={setHardwareState}
        finishes={false}
        drawings={drawings.shown}
        draw={mode === "draw" ? { pen, onInk: drawings.draw, onErase: drawings.erase, onLabel: (at, { x, y }, of) => setLabelDraft({ at, x, y, of }) } : undefined}
      />
      {!shown && <p className="pointer-events-none absolute inset-0 grid place-items-center text-meta text-muted-foreground">{failed ? `Could not load the 3D model: ${failed}` : "Loading the model…"}</p>}
      {shown && (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-col items-start gap-1.5 p-1.5">
          <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-border bg-surface/90 p-0.5 shadow" role="toolbar" aria-label="View">
            {tool(mode === "select", "Select faces", <MousePointer2Icon />, () => setMode("select"))}
            {tool(mode === "draw", "Draw on the part", <PencilIcon />, () => setMode("draw"))}
            {tool(mode === "measure", "Measure", <RulerIcon />, () => setMode("measure"))}
            <span className="mx-0.5 h-5 w-px bg-border" />
            {(["iso", "top", "front", "right"] as const).map((v) => (
              <Button key={v} size="xs" variant="ghost" title={`Look from the ${v === "iso" ? "corner" : v}`} onClick={() => viewport.current?.setView(v)}>
                {v === "iso" ? "Iso" : v[0].toUpperCase() + v.slice(1)}
              </Button>
            ))}
            {tool(false, "Fit the part in view", <Maximize2Icon />, () => viewport.current?.fit())}
            <span className="mx-0.5 h-5 w-px bg-border" />
            {tool(section, "Section cut", <ScissorsIcon />, () => cut(!section))}
            {explode && tool(apart > 0, "Pull the pieces apart", <UnfoldVerticalIcon />, () => pressed(pullApart(apart > 0 ? 0 : 1)))}
            {motions.length > 0 && tool(moving, "Move its motions", <MoveIcon />, () => setMoving(!moving))}
            {stage.hardware && tool(hardware, hardwareState === "loading" ? "Drawing the bought parts…" : "Bought parts", <BoltIcon />, () => setHardware(!hardware))}
          </div>
          {section && (
            <div className="pointer-events-auto max-w-full">
              <SectionControls key={`${plane.axis}${plane.offset}`} viewport={viewport} />
            </div>
          )}
          {explode && apart > 0 && (
            <label className="pointer-events-auto flex items-center gap-2 rounded-md border border-border bg-surface/90 px-2 py-1 text-meta">
              Apart
              <input type="range" aria-label="pulled apart" min={0} max={1} step={0.01} value={apart} onChange={(e) => pressed(pullApart(Number(e.target.value)))} className="w-32" />
            </label>
          )}
          {moving && (
            <div className="pointer-events-auto flex flex-col gap-1 rounded-md border border-border bg-surface/90 px-2 py-1 text-meta">
              {motions.map((m) => (
                <label key={m.name} className="flex items-center gap-2" title={m.about}>
                  <span className="w-28 truncate">{m.about || m.name}</span>
                  <input type="range" aria-label={`${m.name} motion`} min={m.from} max={m.to} step={(m.to - m.from) / 100 || 1} value={moved[m.name] ?? 0} onChange={(e) => pressed(pose({ ...moved, [m.name]: Number(e.target.value) }))} className="w-32" />
                </label>
              ))}
              <Button size="xs" variant="ghost" onClick={() => pressed(pose({}))}>
                Back at rest
              </Button>
            </div>
          )}
        </div>
      )}
      {mode === "draw" && shown && <DrawPanel drawings={drawings} pen={pen} onPen={setPen} onDone={() => setMode("select")} viewport={viewport} boundary={pane} label={labelDraft} onLabel={setLabelDraft} phone={false} strip />}
      {note && <p className="absolute right-2 bottom-2 max-w-[60%] rounded-lg border border-destructive/40 bg-surface/95 px-2.5 py-1.5 text-meta text-destructive shadow">{note}</p>}
      {mode !== "draw" && (selected.length > 0 || (mode === "measure" && measured)) && (
        <div className="absolute bottom-2 left-2 max-w-[calc(100%-16px)] rounded-lg border border-border bg-surface/95 px-2.5 py-1.5 text-meta shadow">
          {mode === "measure" && measured ? (
            <>
              <div className="font-mono text-measure">{measured.title}</div>
              {measured.details.map((d) => (
                <div key={d} className="font-mono text-muted-foreground">
                  {d}
                </div>
              ))}
            </>
          ) : (
            <div className="flex items-center gap-2">
              <CrosshairIcon className="size-3.5 shrink-0 text-select" />
              <span className="min-w-0 truncate">{`${selected.length} face${selected.length > 1 ? "s" : ""}: your agent sees ${selected.length > 1 ? "them" : "it"} with pointed`}</span>
              <Button size="xs" variant="ghost" className={cn("shrink-0")} onClick={() => setSelected([])}>
                Clear
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Static picture fallback when the iframe has no WebGL 2 context. */
function PicturedStage({ stage, askPicture, expose, refused }: CadStageProps & { refused: string }) {
  const [picture, setPicture] = useState<string>();
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    if (!stage.mesh) return;
    let current = true;
    askPicture().then(
      (answer) => current && (setPicture(answer.picture), setFailed(answer.picture ? undefined : "nothing is built to picture")),
      (e: unknown) => current && setFailed(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      current = false;
    };
  }, [stage]);
  useEffect(() => {
    const handle: PartHandle = {
      show: async () => {
        throw new Error(`the person's view cannot draw the part in 3D here (${refused}): it shows the pictures of the build; look shows you the part`);
      },
    };
    expose(handle);
    return () => expose(null);
  }, [refused]);
  if (!stage.mesh) return <p className="absolute inset-0 grid place-items-center text-meta text-muted-foreground">Nothing is built yet.</p>;
  return <PartPicture picture={picture} refused={refused} waiting={failed ? `Could not load the preview: ${failed}` : "Loading the picture…"} />;
}

export function CadStage(props: CadStageProps) {
  const refused = webglRefused();
  return refused ? <PicturedStage {...props} refused={refused} /> : <PartStage {...props} />;
}

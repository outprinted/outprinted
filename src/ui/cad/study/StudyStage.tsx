import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { getJson } from "@platform/ui/fetch.ts";
import { Spinner } from "@platform/ui/spinner.tsx";
import { makingMesh } from "../mesh";
import { type StageScene, useShowOnStage } from "../onStage";
import { spread } from "../spread";
import { type StageTabProps, TabPanel } from "../tabs/TabPanel";
import type { Studies } from "../../../cad/study/types";
import { figures, initialValue, valueAt, within, withUnit } from "../../../cad/study/reading";
import { CutScene } from "./cutScene";
import { keyOf, type StudyPiece } from "./pieces";
import { type Saying, StudyLabels } from "./StudyLabels";
import { StudyDock } from "./StudyDock";
import { StudyPanel } from "./StudyPanel";

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A study's tab: the part cut open on the stage, and beside it what the program's formulas say of it as one thing changes. */
export function StudyStage({ sessionId, build, phone, ask, study: id }: StageTabProps & { study: string }) {
  const answer = useQuery({ queryKey: ["studies", sessionId, build], queryFn: () => getJson<Studies>(`/api/session/${encodeURIComponent(sessionId)}/studies`), placeholderData: keepPreviousData });
  const drawn = useQuery({ ...makingMesh(sessionId, build), placeholderData: keepPreviousData });
  const study = answer.data?.studies.find((s) => s.id === id);
  const [asked, setX] = useState<number | null>(null);
  const x = study ? Math.min(study.at.at(-1)!, Math.max(study.at[0]!, asked ?? study.input.start)) : 0;
  const [charted, setCharted] = useState<string | null>(null);
  const [lit, setLit] = useState<string | null>(null);
  const [turned, setTurned] = useState(false);

  useEffect(() => {
    setX(null);
    setCharted(null);
  }, [id]);

  // It opens once, as the tab does: a part built anew is cut anew where it stands.
  const opened = useRef(false);
  const [cut, setCut] = useState<CutScene | null>(null);
  // The mesh and the study of one build: the other's of the build before would name other pieces.
  const mesh = answer.isPlaceholderData || drawn.isPlaceholderData ? undefined : drawn.data;
  useEffect(() => {
    if (!mesh || !study) return;
    const stop = new AbortController();
    spread(CutScene.of(mesh, study, answer.data!, !opened.current && !calm()), () => true, stop.signal).then(
      (made) => {
        if (stop.signal.aborted) return made.dispose();
        opened.current = true;
        setCut(made);
      },
      // Said where the page says what broke in it.
      (error) => setCut(() => { throw error; }),
    );
    return () => stop.abort();
  }, [mesh, study]);
  useEffect(() => () => cut?.dispose(), [cut]);
  useEffect(() => {
    if (!cut) return;
    setTurned(false);
    cut.onOver = (piece) => setLit(piece?.key ?? null);
    cut.onClick = (piece) => setCharted(piece.values[0]!);
    cut.onTurned = () => setTurned(true);
  }, [cut]);
  const value = study && (study.values.find((v) => v.key === charted) ?? initialValue(study));
  const activePiece = value ? (keyOf(value) ?? null) : null;

  useEffect(() => cut?.set(x), [cut, x]);
  useEffect(() => {
    if (!cut) return;
    const target = lit ?? (cut.pieces.length > 1 ? activePiece : null);
    cut.point(cut.pieces.find((p) => p.key === target) ?? null, lit ? 1 : 0.85);
  }, [cut, lit, activePiece]);

  /** What each piece's name says: the value charted where it is that piece's, else its first. */
  const says = useMemo(() => {
    const out = new Map<string, Saying>();
    if (!study) return out;
    for (const v of [...study.values].reverse().concat(value ? [value] : [])) {
      const key = keyOf(v);
      const now = valueAt(study.at, v.values, x);
      if (key && now !== null) out.set(key, { value: withUnit(figures(now), v.unit), past: within(v, now) === false, ...(v.spot ? { spot: v.spot } : {}) });
    }
    return out;
  }, [study, value, x]);

  const input = useMemo(() => study && { label: study.input.label, value: withUnit(figures(x), study.input.unit) }, [study, x]);
  const about = study ? `In the study "${study.name}" of this part, with ${study.input.label.toLowerCase()} at ${withUnit(figures(x), study.input.unit)}:` : "";
  const overlay = cut && input && (
    <>
      <StudyLabels
        cut={cut}
        lit={lit}
        active={activePiece}
        says={says}
        input={input}
        onPoint={(p: StudyPiece | null) => setLit(p?.key ?? null)}
        onPick={(p: StudyPiece) => setCharted(p.values[0]!)}
        phone={phone}
      />
      <StudyDock
        about={about}
        ask={ask}
        turned={turned}
        onFace={() => {
          cut.face();
          setTurned(false);
        }}
      />
    </>
  );
  useShowOnStage(
    useMemo<StageScene | null>(
      () => cut && { sessionId, scene: cut.scene, box: cut.box, from: cut.from, flat: true, attach: cut.attach, tick: cut.tick, turned: cut.turned, over: cut.over, click: cut.click, overlay },
      [cut, sessionId, lit, activePiece, says, input, turned, phone, about],
    ),
  );

  return (
    <TabPanel label={study?.name ?? "Study"} phone={phone} className={phone ? "max-h-[52%]" : undefined}>
      {study && value && !drawn.isError ? (
        <StudyPanel study={study} value={value} x={x} onX={setX} onValue={setCharted} lit={lit} onLit={setLit} ask={ask} phone={phone} />
      ) : (
        <div className="grid flex-1 place-items-center p-6 text-center text-muted-foreground">{answer.isError || drawn.isError ? "The study could not be read. Open the tab again to try once more." : <Spinner />}</div>
      )}
    </TabPanel>
  );
}

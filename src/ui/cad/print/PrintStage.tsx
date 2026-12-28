import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Spinner } from "@platform/ui/spinner.tsx";
import { cn } from "@platform/ui/utils.ts";
import { sliceAt } from "../../../cad/print/sliced";
import { fetchPlates } from "../mesh";
import { type PartOnStage, type StageScene, useShowOnStage } from "../onStage";
import { useSpotAsked } from "../spot";
import type { PrintJob } from "./job";
import { PlatesScene } from "./platesScene";
import { LayerControls, PILL, Pills, useLayers } from "./Preview";
import { type Chosen, choose, useChosen } from "./shown";

/**
 * What the stage shows while the Print tab's Slice view is open: the plates
 * as they go to the slicer (platesScene.ts), or the chosen plate's layers as
 * they come back (Preview.tsx), with the switch between the two and the part
 * as it is built. A plate not sliced yet is sliced as its layers are asked
 * for; until they are in the stage goes on showing the plates.
 */

const STAGES: ReadonlyArray<readonly [Chosen["stage"], string, string]> = [
  ["plates", "Prepare", "The plates as they go to the slicer"],
  ["layers", "Preview", "The plate's layers as the slicer made them"],
  ["model", "Model", "The part as it is built"],
];

/** From the front and above, as a person stands at a printer. */
const FRONT = [0, -1, 1.05] as const;

/** The plates on the stage, put anew as they are laid out otherwise, with the view of them kept while there are as many on the same bed. */
function usePlates({ sessionId, build, laid, laidBy }: PrintJob, wanted: boolean): PlatesScene | null {
  const mesh = useQuery({
    queryKey: ["print", "plates", sessionId, build, laidBy],
    queryFn: () => fetchPlates(sessionId),
    enabled: !!build && !!laid && wanted,
    placeholderData: keepPreviousData,
    structuralSharing: false,
    gcTime: 60_000,
  }).data;
  const bed = laid?.bed;
  const shape = mesh && JSON.stringify([bed, mesh.plates.map((p) => p.origin)]);
  const scene = useMemo(() => (mesh ? new PlatesScene(mesh, bed) : null), [shape]);
  useEffect(() => () => scene?.dispose(), [scene]);
  useEffect(() => {
    if (mesh) scene?.put(mesh);
  }, [scene, mesh]);
  return wanted && laid ? scene : null;
}

/** Why the layers of the plate chosen are not there to show, and what brings them; none while they are on their way. */
function absent(job: PrintJob, plate: number, several: boolean, failed: string | undefined): { said: string; why?: string; does?: "slice" | "checks" } | undefined {
  const state = job.at(plate);
  const it = several ? `Plate ${plate + 1}` : "It";
  if (job.unavailable) return { said: `Not sliced: ${job.unavailable}` };
  if (!state) return { said: `${it} is not sliced`, does: "slice" };
  if ("refused" in state) return { said: `The slicer refuses ${several ? `plate ${plate + 1}` : "it"}`, why: state.refused, does: "checks" };
  if ("stopped" in state) return { said: "The slicer did not finish", why: state.stopped, does: "slice" };
  if ("slicing" in state) return undefined;
  const { toolpaths } = state.sliced;
  if ("refused" in toolpaths) return { said: "Its layers are not drawn", why: toolpaths.refused };
  return failed ? { said: "Its layers could not be read", why: failed } : undefined;
}

/** Show the print on the stage for as long as the component that asks is drawn. `plate` is the one chosen, from 0. */
export function usePrintStage(job: PrintJob, plate: number): void {
  const { sessionId, slices, laid, bed } = job;
  const { stage: asked, piece } = useChosen(sessionId);
  const stage = laid?.own && asked === "layers" ? "plates" : asked;
  // A spot is on the part: asked for one, the stage goes back to it.
  useSpotAsked(sessionId, () => choose(sessionId, { stage: "model" }));

  const sliced = sliceAt(slices, plate);
  const { layers, failed } = useLayers(sessionId, stage === "layers" && sliced && "layers" in sliced.toolpaths ? sliced.key : undefined, slices?.bed);
  const plates = usePlates(job, stage !== "model");
  useEffect(() => {
    if (plates) plates.onChoose = (met) => choose(sessionId, { piece: undefined, ...met });
  }, [plates, sessionId]);
  useEffect(() => plates?.choose({ plate, ...(piece ? { piece } : {}) }, bed), [plates, plate, piece, bed]);

  const count = laid?.plates.length ?? 0;
  const several = count > 1;
  const state = job.at(plate);
  const slicing = !!state && "slicing" in state;
  const gone = stage === "layers" && !layers ? absent(job, plate, several, failed) : undefined;
  const reading = stage === "layers" && !layers && !gone;
  // Asked for as the stage shows them, and once: a plate whose settings change under the preview waits for Slice again.
  const show = (to: Chosen["stage"]) => {
    choose(sessionId, { stage: to });
    if (to === "layers" && !state) job.slice(plate);
  };
  // Nothing is sliced here for a printer given by its bed alone.
  const pills = <Pills label="The stage shows" items={laid?.own ? STAGES.filter(([to]) => to !== "layers") : STAGES} value={stage} onChange={show} testid="print-stage" />;
  const bar = (controls?: ReactNode) => (
    <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-start gap-2 p-2 pr-20" data-testid="print-stage-bar">
      {pills}
      {stage === "layers" && several && <Pills label="Plate" items={Array.from({ length: count }, (_, i) => [i, `Plate ${i + 1}`] as const)} value={plate} onChange={(i) => choose(sessionId, { plate: i, piece: undefined })} />}
      {controls}
      {(slicing || reading) && (
        <span className={cn(PILL, "gap-1.5 text-muted-foreground")} aria-live="polite">
          <Spinner className="size-3.5" />
          {!slicing ? "Reading the layers…" : several ? `Slicing plate ${plate + 1}…` : "Slicing…"}
        </span>
      )}
      {gone && (
        <span className={cn(PILL, "max-w-full gap-2 pr-0.5 text-muted-foreground")} title={gone.why} data-testid="print-stage-absent">
          <span className="truncate pr-1.5">{gone.said}</span>
          {gone.does && (
            <Button size="xs" variant={gone.does === "slice" ? "default" : "outline"} onClick={() => (gone.does === "slice" ? job.slice(plate) : choose(sessionId, { drawer: "checks" }))}>
              {gone.does === "checks" ? "Why" : gone.why ? "Slice again" : "Slice it"}
            </Button>
          )}
        </span>
      )}
    </div>
  );
  const scene = stage === "layers" && layers ? layers : stage === "model" ? null : plates;
  useShowOnStage(
    useMemo<StageScene | PartOnStage | null>(() => {
      if (stage === "model") return laid && { sessionId, overlay: pills, overEditor: true };
      if (!scene) return null;
      const { attach, box } = scene;
      const as = { sessionId, scene: scene.scene, box, from: FRONT, attach, overEditor: true as const };
      return scene instanceof PlatesScene ? { ...as, over: scene.over, click: scene.click, overlay: bar(), cube: true } : { ...as, overlay: <LayerControls preview={scene} bar={bar} /> };
    }, [scene, sessionId, stage, plate, count, !laid, laid?.own, !state, slicing, reading, gone?.said, gone?.why]),
  );
}

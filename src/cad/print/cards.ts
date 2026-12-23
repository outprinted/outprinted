import { createHash } from "node:crypto";
import { madeOnce, streamMade } from "../../engine/build/outputs";
import type { BuildState } from "../../engine/build/state";
import { panelOf } from "../../engine/params/panel";
import { plural } from "@platform/shared/fmt.ts";
import { projectFile } from "../../store/project";
import { hardwareView } from "../build123d/tree";
import { apartView, wholeOf } from "../explode";
import type { Held } from "../mesh/names";
import { nearestOf, stepPictures } from "../ops";
import { printPlan } from "./file";
import type { LoosePart } from "./jobs";
import { cardsOf, pausePicture, pauseWords, readPicture, scopeOf, stepsOf } from "./steps";

/**
 * Renders and caches step pictures named in `how-to-print.md` (`<!-- picture ... -->`)
 * via native `stepPictures`, using the hardware or exploded view when applicable.
 */

/** A picture line as the box draws it (CAD's shapes.ts StepPicture, its mesh as the box holds it). */
type StepPicture = Parameters<typeof stepPictures>[1][number];

/** The steps' file, at the project's root. */
const STEPS = "how-to-print.md";

/** Why a picture line has no picture, in a sentence the build report can say too. */
class Refused extends Error {}

/** The PNG of a step's picture of the build on screen, as it streams from the store, or why there is none. */
export async function stepPicture(s: BuildState, spec: string): Promise<ReadableStream<Uint8Array> | { refused: string }> {
  const built = s.shown;
  if (!built) return { refused: "nothing is built" };
  const name = `${built.output}.${createHash("sha256").update(spec.trim()).digest("hex").slice(0, 16)}.png`;
  try {
    await madeOnce(name, () => draw(s, spec));
  } catch (e) {
    if (e instanceof Refused) return { refused: e.message };
    throw e;
  }
  return (await streamMade(name)) ?? { refused: "the picture is no longer kept" };
}

async function draw(s: BuildState, spec: string): Promise<Uint8Array> {
  const item = await pictureItem(s, spec, "");
  if ("refused" in item) throw new Refused(item.refused);
  const [shot] = await stepPictures(undefined, [item], { width: 640, height: 480 });
  if (!shot) throw new Refused("the part has nothing to show");
  return new Uint8Array(Buffer.from(shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1), "base64"));
}

/** A picture line as the box draws it: the part it is drawn on, as the box holds it, and where its ring goes and from where it is seen. */
async function pictureItem(s: BuildState, spec: string, caption: string): Promise<StepPicture | { refused: string }> {
  const picture = readPicture(spec);
  if ("wrong" in picture) return { refused: picture.wrong };
  if ("pause" in picture) return { refused: "a pause's picture comes with the print plan's pauses" };
  const built = s.shown;
  if (!built) return { refused: "nothing is built" };
  let at = picture.at === undefined ? undefined : built.points[picture.at];
  if (picture.at !== undefined && !at) return { refused: `the program echoes no point ${picture.at}: echo it at the top level, \`echo(${picture.at}=[x, y, z])\`` };
  const hardware = hardwareView(s);
  // Every solid the view draws, its bought parts among them: the build's own triangles leave out what it holds aside.
  let mesh: Held = wholeOf(hardware ?? s)!;
  let around: [number, number, number] | undefined;
  if (picture.apart) {
    const view = await apartView(s, hardware);
    if (!view) return { refused: "apart pulls the part's pieces and its bought parts apart, and this part is one piece with no bought part" };
    mesh = view.triangles;
    if (at) {
      const { piece, middle } = await nearestOf(view.pieces.map((p) => p.mesh), at);
      const move = view.map.statements[view.pieces[piece].statements[0]];
      const by = view.map.value - view.map.rest;
      // The piece's middle, pulled apart with it: the picture looks out from it through the point.
      around = [0, 1, 2].map((k) => middle[k] + move[k] * by) as typeof around;
      at = [0, 1, 2].map((k) => at![k] + move[k] * by) as typeof at;
    }
  }
  return { caption, mesh, mark: { ...(at ? { at } : {}), ...(picture.from ? { view: picture.from } : {}), ...(around ? { around } : {}) } };
}

/** What the steps can name, of the build on screen and the program as it stands. */
export const scopeOfBuild = async (s: BuildState) => scopeOf(s.shown?.values ?? {}, (await panelOf(s.code)).params);

/** The bought parts nothing pauses for, and why, in a clause: a pause is made only where every way out is closed (engine/print/shapes.cpp). */
function looseSaid(loose: LoosePart[]): string {
  const ways = { up: "upward", down: "to the bed", "+x": "along +x", "-x": "along -x", "+y": "along +y", "-y": "along -y" } as const;
  const one = ({ piece, open }: LoosePart) => (piece === null ? "one lies outside every piece" : `one in ${piece} is open ${open.map((w) => ways[w]).join(" and ")}`);
  const said = loose.slice(0, 3).map(one).join("; ");
  return `a pause is made for a bought part closed in on every side, up, down and all four ways along the plate, or at a height the Print group's pauses names; nothing pauses for these: ${said}${loose.length > 3 ? `, and ${loose.length - 3} more` : ""}`;
}

/**
 * Every step's picture of how-to-print.md as the part is set now, on one
 * sheet captioned by step number, for the agent to check before the person
 * sees them, as a measuring sheet's dry run is: what each card shows, a
 * pause's card as the print plan pictures it (file.ts printPlan), and a
 * sentence for each picture that cannot be drawn, each pause no step words,
 * and each whose parts are drawn in one color, which cannot show which way
 * round they go. A sentence alone when there is no file or no picture.
 */
export async function stepsSheet(s: BuildState): Promise<{ lines: string[]; picture?: { dataUrl: string; shows: string } }> {
  const body = await projectFile(s.filesId, STEPS).catch(() => undefined);
  if (!body) return { lines: [`there is no ${STEPS} to picture`] };
  const cards = cardsOf(stepsOf(new TextDecoder().decode(body), await scopeOfBuild(s))).flatMap((g) => g.cards);
  const plan = await printPlan(s).catch(() => null);
  const pauses = plan && "plates" in plan ? plan.plates.flatMap((p) => p.pauses) : [];
  const { words } = pauseWords(pauses, cards);
  const where = (p: (typeof pauses)[number]) => `the ${p.pieces.join(" and ")} at ${p.z} mm`;
  const lines: string[] = [];
  const items: Array<StepPicture> = [];
  const named: string[] = [];
  for (const [i, card] of cards.entries()) {
    const mine = pauses.filter((_, k) => words[k] === card);
    if (card.picture === undefined) lines.push(`step ${i + 1}, "${card.title}": no picture line`);
    else if (pausePicture(card) !== null) {
      if (!mine.length) lines.push(`step ${i + 1}, "${card.title}": no pause of the export is in that piece${pauses.length ? `; it pauses in ${pauses.map(where).join(", ")}` : plan && "plates" in plan && !plan.printer ? "; no printer is named, so nothing pauses" : ""}${plan && "plates" in plan && plan.unpaused?.length ? `; pauses = [${plan.unpaused.join(", ")}] passes through no piece as laid out to print` : ""}${plan && "plates" in plan && plan.loose?.length ? `; ${looseSaid(plan.loose)}` : ""}, so it is a card of its own with no picture`);
      for (const p of mine) {
        if (p.picture) {
          items.push({ caption: `step ${i + 1}`, png: p.picture });
          named.push(`step ${i + 1} (${card.title}, the pause in ${where(p)})`);
        }
        if (p.colors < 2) lines.push(`step ${i + 1}, "${card.title}": the ${plural(p.parts, "part")} going into ${where(p)} ${p.parts === 1 ? "is" : "are"} drawn in one color, so the card cannot show which way round: where that matters, draw the marked face red as the guide says`);
      }
    } else {
      const item = await pictureItem(s, card.picture, `step ${i + 1}`);
      if ("refused" in item) lines.push(`step ${i + 1}, "${card.title}": no picture — ${item.refused}`);
      else {
        items.push(item);
        named.push(`step ${i + 1} (${card.title})`);
      }
    }
  }
  pauses.forEach((p, k) => words[k] || lines.push(`${where(p)}: the export pauses and no step words it, so its card says only what goes in`));
  if (!items.length) return { lines: lines.length ? lines : [`${STEPS} has no steps`] };
  const [shot] = await stepPictures(undefined, items, { width: 480, height: 360, sheet: true });
  return {
    lines,
    ...(shot ? { picture: { dataUrl: shot.dataUrl, shows: `${named.join(", ")} of ${STEPS}, as the Print tab's cards show them${items.length > 1 ? ", tiled and captioned" : ""}: each step's point ringed in red` } } : {}),
  };
}

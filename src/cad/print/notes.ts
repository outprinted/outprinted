import type { EchoReader } from "../../engine/build/echoes";
import type { BuildState } from "../../engine/build/state";
import type { ReportNote } from "../../engine/output/report";
import { panelOf } from "../../engine/params/panel";
import { projectFile, projectFiles } from "../../store/project";
import { BUILD123D } from "../build123d/names";
import { echoesOf } from "../build123d/program";
import { madeOf } from "../build123d/poses";
import { isAssembly } from "../build123d/tree";
import type { CadReport } from "../shared";
import { scopeOfBuild } from "./cards";
import { printPlan } from "./file";
import { cardsOf, maxCardWords, namesRead, pieceWords, picturesNamed, readPicture, undecided } from "./steps";

/** The steps' file, at the project's root. */
const STEPS = "how-to-print.md";

/** What a build's report says of how-to-print.md, under `steps`: what it reads that the build does not give it (`stepsNote`). */
export const STEPS_NOTE: ReportNote = { key: "steps", of: (s) => stepsNote(s) };

/**
 * The names how-to-print.md reads of a build's echoes: its `{name}`s and
 * conditions', and the points its pictures put a mark at. An echo of only
 * such names is no echo of the program's own, and a change to the file
 * changes the report.
 */
export const STEPS_READER: EchoReader = {
  files: (path) => path === STEPS,
  names: (files) => {
    const body = files.get(STEPS);
    return body ? stepNames(new TextDecoder().decode(body)) : [];
  },
};

/** The names the steps read: their `{name}`s and conditions', and the points their pictures put a mark at. */
function stepNames(text: string): string[] {
  const points = picturesNamed(text).flatMap(({ spec }) => {
    const p = readPicture(spec);
    return "at" in p && p.at ? [p.at] : [];
  });
  return [...namesRead(text), ...points];
}

/**
 * What how-to-print.md reads that the part does not give it as it needs
 * (steps.ts), which the Print tab would show as written or both ways:
 * a `{name}` or a condition's name that is no parameter of the panel and
 * nothing the build on screen echoes; one it echoes in a form the steps
 * cannot read, or as a point, which only a picture reads; a name that is a
 * parameter and echoed too, where the steps show the parameter's; and a
 * condition that holds neither way with every name known, a string compared
 * with a number. Then its cards: a picture line that does not read, a point
 * the build does not echo as one, `apart` on a part with nothing to pull
 * apart, a pause in a piece the export has none of, a step with no
 * picture, and one longer than its card holds. A passage the settings
 * switch off now is held only to what the program gives at some setting:
 * what it gives where the passage shows is right there. Said after every
 * build and every note saved, so the agent hears it whichever it changed.
 */
async function stepsNote(s: BuildState): Promise<string | undefined> {
  const body = await projectFile(s.filesId, STEPS).catch(() => undefined);
  if (!body) return undefined;
  const text = new TextDecoder().decode(body);
  const isParam = new Set((await panelOf(s.code)).params.map((p) => p.name));
  const values = s.shown?.values ?? {};
  const unread = s.shown?.unread ?? {};
  const scope = await scopeOfBuild(s);
  const read = namesRead(text, scope);
  const braced = (names: string[]) => names.map((n) => `{${n}}`).join(", ");
  const out: string[] = [];
  const points = s.shown?.points ?? {};
  const missing = read.filter((n) => !isParam.has(n) && !(n in values));
  const pictures = picturesNamed(text, scope);
  const offReads = namesRead(text, scope, true).filter((n) => !read.includes(n) && !isParam.has(n) && !(n in values) && !(n in points) && !(n in unread));
  const offMarks = pictures.flatMap(({ spec, off }) => {
    const p = off ? readPicture(spec) : undefined;
    return p && "at" in p && p.at && !(p.at in points) ? [p.at] : [];
  });
  const echoed = offReads.length || offMarks.length ? await echoedIn(s) : new Set<string>();
  const never = offReads.filter((n) => !echoed.has(n));
  for (const n of missing.filter((m) => m in points)) out.push(`how-to-print.md reads {${n}}, which the program echoes as a point, and only a step's picture reads a point: echo a number or words for the text under another name`);
  const absent = [...missing.filter((n) => !(n in unread) && !(n in points)), ...never];
  if (absent.length) out.push(`how-to-print.md reads ${braced(absent)}, which ${absent.length > 1 ? "are" : "is"} no parameter of the panel and nothing the program echoes, so the Print tab shows ${absent.length > 1 ? "them" : "it"} as written: echo each by name as the guide says, or write the parameter's own name`);
  for (const n of missing.filter((m) => m in unread)) out.push(`how-to-print.md reads {${n}}, which the program echoes but the steps cannot read (${unread[n]}), so the Print tab shows it as written: echo it by name in an echo of its own, as a number, a string, or true or false`);
  const both = read.filter((n) => isParam.has(n) && (n in values || n in unread));
  if (both.length) out.push(`how-to-print.md reads ${braced(both)}, which ${both.length > 1 ? "are" : "is"} a parameter and echoed by the program too, so the steps show the parameter's value, not the echo's: echo the value under another name`);
  for (const { condition, names } of undecided(text, scope)) {
    const now = names.map((n) => `${n} = ${JSON.stringify(scope.get(n)!.value)}`).join(", ");
    out.push(`how-to-print.md's condition \`${condition}\` holds neither way${now ? ` with ${now}` : ""} — a string compared with a number, or a condition the steps cannot read — so the Print tab shows both of its passages: echo a number and put its unit in the text`);
  }
  out.push(...(await cardsNote(s, text, pictures, values, unread, echoed)));
  return out.length ? out.join("\n") : undefined;
}

/** The names the project's programs echo at any setting: its main file's and its libraries'. */
async function echoedIn(s: BuildState): Promise<Set<string>> {
  const beside = await projectFiles(s.filesId, (path) => path.endsWith(".py") && path !== BUILD123D.main).catch(() => new Map<string, Uint8Array>());
  const sources = [s.code, ...[...beside.values()].map((body) => new TextDecoder().decode(body))];
  return new Set((await Promise.all(sources.map(echoesOf))).flat());
}

/** A card holds about this many words under its heading: two short lines. */
const CARD_WORDS = 40;

/** What stands between how-to-print.md's steps and their cards (stepsNote). */
async function cardsNote(s: BuildState, text: string, named: ReturnType<typeof picturesNamed>, values: Record<string, unknown>, unread: Record<string, string>, echoed: ReadonlySet<string>): Promise<string[]> {
  const out: string[] = [];
  const points = s.shown?.points ?? {};
  // The pieces as the Print tab names them and a pause's card is matched by (steps.ts pauseWords): the export's, from the print plan, worked out only where a step names a pause's piece; none where the plan cannot be made, which the steps' sheet says.
  const plan = named.some(({ spec }) => /^\s*pause\s+\S/.test(spec)) ? await printPlan(s).catch(() => null) : null;
  const pieces = plan && "plates" in plan ? plan.plates.flatMap((p) => p.pieces) : null;
  const whose = (step?: string) => (step ? `how-to-print.md's step "${step}"` : "how-to-print.md, before its first step,");
  for (const { step, spec, off } of named) {
    const p = readPicture(spec);
    if ("wrong" in p) out.push(`how-to-print.md's picture line \`<!-- picture ${spec} -->\` ${step ? `in step "${step}"` : "before the first step"} does not read: ${p.wrong}`);
    else if ("pause" in p) {
      if (!off && p.pause && pieces && !pieces.some((name) => pieceWords(name) === pieceWords(p.pause))) out.push(`${whose(step)} pictures a pause in "${p.pause}", which is no piece of the part, so it is a card of its own with no picture: name the piece as the Print tab does (${pieces.join(", ")})`);
    } else {
      if (p.at !== undefined && !(p.at in points) && !(off && echoed.has(p.at))) {
        const as = p.at in values ? "as a value, not a point" : p.at in unread ? `in a form no picture reads (${unread[p.at]})` : "nowhere";
        out.push(`${whose(step)} puts its picture's mark at ${p.at}, which the program echoes ${as}, so its card has no picture: echo it at the top level as a point in the part's own millimeters at rest, \`echo(${p.at}=[x, y, z])\``);
      }
      if (!off && p.apart && !(s.shown && madeOf(s.shown)?.bought) && !isAssembly((s.shown?.report ?? s.report ?? undefined) as CadReport | undefined)) out.push(`${whose(step)} pictures the part apart, but it is one piece with no bought part, nothing to pull apart, so its card has no picture: leave out apart`);
    }
  }
  for (const card of cardsOf(text).flatMap((g) => g.cards)) {
    if (card.picture === undefined) out.push(`how-to-print.md's step "${card.title}" names no picture, so its card has none: give it a line \`<!-- picture <point> -->\` as the guide says`);
    const words = maxCardWords(card.body);
    if (words > CARD_WORDS) out.push(`how-to-print.md's step "${card.title}" is ${words} words under its heading; a card holds two short lines, about 25 words: cut it to what the person does, or split it into steps`);
  }
  return out;
}

import { createHash } from "node:crypto";
import { memo, perProcess } from "@platform/shared/process.ts";
import type { Session } from "../../../document/session";
import { madeOnce, readMade } from "../../../engine/build/outputs";
import { renderProgram, timeoutFrom } from "../../../engine/build/runner";
import type { Build } from "../../../engine/build/state";
import { refOf, withProject } from "../../../store/project";
import { itemsOf, thingsOf, type Things, ticksOf, toolsOf } from "../../making/plan";
import { scaled, standoff } from "../../making/shape";
import type { Unit } from "../../making/steps";
import { listOf, partKey } from "../bom/lists";
import type { Bought } from "../bom/types";
import { readInventory } from "../inventory/store";
import { parseFastenerProfile, renderFastener1to1Svg } from "./fastenerSvg";
import type { AssemblyGuide, GuideKitItem, GuideStep } from "./types";

/**
 * The assembly guide of a build: the steps the Build it tab plays
 * (making/steps.ts), each drawn as a line drawing with what goes in lettered
 * (`runner.py` `format: "guide"`, kept per build), with what the bill says of
 * each part, the tools they take, and 1:1 fastener silhouettes.
 */

/** A kit's item as it is drawn. */
interface Item extends Pick<GuideKitItem, "letter" | "name" | "kind" | "count" | "steps"> {
  id: string;
  /** Its first copy's solids, by their places. */
  solids: number[];
}

/** What the guide's run is asked to draw (build123d/guide_svg.py `draw`). */
interface Drawn {
  items: Array<Pick<Item, "name" | "solids">>;
  steps: Array<{ prior: number[]; parts: Array<{ letter: string; solids: number[]; pull: number[] }>; below: boolean }>;
}

/** Remember guide generation failures per picture's key so refetches do not re-run a failing Python program. */
const failedGuides = perProcess("assembly-guide-failures", () => memo<string, string>({ most: 64 }));

/** "A" to "Z", then "AA": the `n`th item's letter, from 0. */
const letterOf = (n: number): string => (n < 26 ? "" : letterOf(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));

/** The guide in words, and what is drawn of it. */
function laidOut({ assembly, parts, solids, host }: Things): { items: Item[]; steps: Array<Omit<GuideStep, "svg">>; draws: Drawn } {
  const fixedHostSolids = new Set<number>(host?.solids ?? []);
  const isFixedHost = (u: Unit) => fixedHostSolids.size > 0 && u.solids.length > 0 && u.solids.every((s) => fixedHostSolids.has(s));
  const kit = new Map<string, Item>();
  for (const u of assembly.units) {
    if (isFixedHost(u)) continue;
    for (const id of u.ids) {
      const had = kit.get(id);
      const part = parts.find((p) => p.id === id)!;
      if (had) had.count++;
      else kit.set(id, { id, letter: letterOf(kit.size), name: part.name, kind: part.kind, count: 1, steps: [], solids: part.copies[0]! });
    }
  }
  const all = assembly.units.flatMap((u) => u.solids.map((i) => solids[i]!));
  const letter = (u: Unit) => kit.get(u.ids[0]!)!.letter;
  const there = assembly.bases.flatMap((u) => u.solids);
  const ticks = ticksOf(assembly.steps);
  const steps: Array<Omit<GuideStep, "svg">> = [], drawn: Drawn["steps"] = [];
  assembly.steps.forEach((step, k) => {
    const stepItems = itemsOf(step).filter(({ id }) => kit.has(id));
    const items = step.moves.length ? stepItems : [];
    // An insert goes into its piece by itself, drawn alone: what stands on the bench meanwhile is no part of the step, unless something goes into that too.
    const alone = step.moves.flatMap((m) => assembly.units.find((u) => m.into !== undefined && u.solids.includes(m.into))?.solids ?? []);
    const placed = step.moves.filter((m) => m.into === undefined).flatMap((m) => m.solids);
    const prior = new Set([...alone, ...(alone.length && !placed.length ? [] : there), ...(step.installed ? fixedHostSolids : [])]);
    const ontoUnits = (step.onto ?? []).filter((u) => !isFixedHost(u));
    const onto = new Set(ontoUnits.flatMap((u) => u.solids));
    const going = step.moves.length
      ? step.moves.flatMap((m, i) => (isFixedHost(step.units[i]!) ? [] : [{ letter: letter(step.units[i]!), solids: m.solids.filter((s) => !step.units.some((u, j) => j !== i && u.solids.includes(s))), pull: pulled(m.from, standoff(all) * 1.35) }]))
      : step.units.filter((u) => !isFixedHost(u)).map((u) => ({ letter: letter(u), solids: u.solids, pull: [0, 0, 0] }));
    const fresh = new Set(going.flatMap((g) => g.solids));
    drawn.push({ prior: [...prior].filter((i) => !onto.has(i) && !fresh.has(i)), parts: [...ontoUnits.map((u) => ({ letter: letter(u), solids: u.solids, pull: [0, 0, 0] })), ...going], below: (step.up?.[2] ?? 1) < 0 });
    steps.push({ number: k + 1, title: step.title, note: step.body, items: items.map(({ id, kind, name, count }) => ({ letter: kit.get(id)!.letter, name, kind, count })), tick: ticks[k]! });
    for (const { id } of stepItems) kit.get(id)!.steps.push(k + 1);
    there.push(...(step.moves.length ? placed : fresh));
  });
  const items = [...kit.values()];
  return { items, steps, draws: { items: items.map(({ name, solids: of }) => ({ name, solids: of })), steps: drawn } };
}

/** How far back a part is drawn from its place: the way it comes, no further than the picture has room for. */
const pulled = (from: readonly number[], most: number): number[] => scaled(from, Math.min(1, most / (Math.hypot(...from) || 1)));

/** The guide's pictures, one of each item and one of each step: drawn once per build and what is drawn of it, and kept. */
async function picturesOf(shown: Build, draws: Drawn): Promise<{ items: string[]; steps: string[] } | { refused: string }> {
  const asked = JSON.stringify(draws);
  const name = `${shown.output}.${createHash("sha256").update(asked).digest("hex").slice(0, 12)}.guide.json`;
  const failed = failedGuides.peek(name);
  if (failed) return { refused: failed.value };
  let refused: string | undefined;
  await madeOnce(name, async () => {
    const code = `${shown.code.replace(/\n*$/, "\n")}# guide draws: ${asked}\n`;
    const ran = await withProject(refOf(shown), () => renderProgram(code, { format: "guide", timeoutMs: timeoutFrom(shown.ms), now: true }));
    if (!ran.ok || !ran.output.length) throw new Error(ran.errors[0] ?? "could not draw the assembly guide of this build");
    return new Uint8Array(ran.output);
  }).catch((err: unknown) => {
    refused = err instanceof Error ? err.message : String(err);
  });
  if (refused) {
    failedGuides.get(name, () => refused!);
    return { refused };
  }
  const kept = await readMade(name);
  return kept ? (JSON.parse(new TextDecoder().decode(kept)) as { items: string[]; steps: string[] }) : { refused: "the assembly guide could not be read back from cache" };
}

/** Assemble the complete guide for `s`: its steps and their drawings, with live BOM stock and ticks. */
export async function assemblyGuideOf(s: Session): Promise<AssemblyGuide | { refused: string } | null> {
  const { shown } = s;
  if (!shown) return null;
  const empty = shown.report.diagnostics.find((d) => d.code === "empty-geometry");
  if (empty) return { refused: `there is nothing to draw: ${empty.message}` };
  const things = await thingsOf(shown);
  if (!things) return { refused: "the build is no longer kept: build the part again" };
  const { items: kit, steps, draws } = laidOut(things);
  const pictures = await picturesOf(shown, draws);
  if ("refused" in pictures) return pictures;

  const bought = (shown.read.bought as Bought[] | undefined) ?? [];
  const stock = bought.length ? await readInventory() : [];
  const byKey = new Map(bought.map((b) => [partKey(b.name), b]));
  const items = kit.map(({ id: _, solids: __, ...item }, k): GuideKitItem => {
    const drawn = { ...item, thumbSvg: pictures.items[k] ?? "" };
    if (item.kind !== "bought") return drawn;
    const matched = byKey.get(partKey(item.name));
    const profile = parseFastenerProfile({ name: item.name, specs: matched?.specs });
    const trueSize = profile ? renderFastener1to1Svg(profile) : null;
    return { ...drawn, ...(matched ? { status: listOf(matched, s.purchases, stock) } : {}), ...(trueSize ? { trueSizeSvg: trueSize.svg } : {}) };
  });

  return { title: s.title?.trim() || "Part", rev: s.rev, items, tools: toolsOf(things, bought), steps: steps.map((step, k) => ({ ...step, svg: pictures.steps[k] ?? "" })), ticked: s.ticked ?? [] };
}

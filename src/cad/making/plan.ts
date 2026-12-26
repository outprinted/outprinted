import { memo, perProcess } from "@platform/shared/process.ts";
import { fmt } from "@platform/shared/fmt.ts";
import type { Session } from "../../document/session";
import type { Build } from "../../engine/build/state";
import { readMade } from "../../engine/build/outputs";
import { partsOf } from "../build123d/parts";
import { layoutOf, type Made, madeOf, posesOf, supportsIn } from "../build123d/poses";
import { pieceNames } from "../ops";
import { objects } from "../mesh/names";
import { assembleTickKey } from "../print/assembly/types";
import { activeOffer } from "../print/bom/listings";
import { listOf, partKey } from "../print/bom/lists";
import { inferTools, type ToolNeed } from "../print/bom/tools";
import type { Bought } from "../print/bom/types";
import { type PrintPlan, printPlan } from "../print/file";
import { readInventory } from "../print/inventory/store";
import { slicedBefore } from "../print/slice";
import { sliceAt } from "../print/sliced";
import { plateTick } from "../print/steps";
import { buildAllMesh } from "../read";
import type { PartEntry } from "../shared";
import type { Vec3 } from "../shapes";
import { lyingFlat, platesOf, resting, sealedIn, sizeLying } from "./lies";
import { headed, kindOf, listed, named, ownNames } from "./names";
import { beside, boxOf, setsOf, type Solid, solidsOf } from "./shape";
import { asNutDriver, type Assembly, assemblyOf, KINDS, type Unit } from "./steps";
import type { MakeGroup, MakingBuy, MakingPiece, MakingPlan, Process, PutStep, ToolKind } from "./types";

/** A build taken to its things: each of the view's parts, by its copies, and how they go together. */
export interface Things {
  made: Made;
  solids: Solid[];
  parts: Array<PartEntry & { copies: number[][] }>;
  assembly: Assembly;
}

const taken = perProcess("making-things", () => memo<string, Promise<Things | null>>({ most: 8 }));

/** The things a build is of, worked out once per build. */
export const thingsOf = (shown: Build): Promise<Things | null> =>
  taken.get(shown.output, async (drop) => {
    const things = await take(shown).catch((e: unknown) => {
      drop();
      throw e;
    });
    if (!things) drop();
    return things;
  });

async function take(shown: Build): Promise<Things | null> {
  const made = madeOf(shown);
  const bytes = made && (await readMade(await buildAllMesh(shown)));
  if (!made || !bytes) return null;
  const solids = solidsOf(bytes);
  if (!solids.length) return null;
  const props = supportsIn(made);
  const names = made.names ? undefined : await pieceNames(objects(shown.output, !!made.bought)).catch(() => undefined);
  const parts = partsIn(made, partsOf(made, names), new Map(solids.flatMap((s, i) => (props.has(i) ? [] : [[i, s] as const]))));
  if (!parts.length) return null;
  const exploded = posesOf(shown)?.exploded;
  const apart = Object.fromEntries(Object.entries(exploded ?? {}).map(([i, m]) => [i, [m[3], m[7], m[11]] as Vec3]));
  const assembly = await assemblyOf({ units: unitsOf(made, parts, solids), solids, apart, declared: made.making?.steps });
  return { made, solids, parts, assembly };
}

/** The view's parts by their copies, of the solids that are any part's own. What is bought as one thing and holds together is one, whatever its solids are called: a phone, not its body and its screen. */
function partsIn(made: Made, parts: readonly PartEntry[], solids: ReadonlyMap<number, Solid>): Things["parts"] {
  const rested = made.pieces.length - made.bought;
  const bought = new Map<number, number[]>();
  for (const i of solids.keys()) {
    const as = made.boughtOf?.[i - rested];
    if (as !== undefined) bought.set(as, [...(bought.get(as) ?? []), i]);
  }
  // A pack of screws is bought as one too, and goes in one by one.
  const whole = new Map([...bought].filter(([, of]) => setsOf(of, (a, b) => beside([solids.get(a)!], [solids.get(b)!])).length === 1).flatMap(([as, of]) => of.map((i) => [i, as] as const)));
  const nameOf = (p: PartEntry, i: number) => (whole.has(i) ? (p.purchase ?? p.name) : p.name);
  const own = ownNames(parts.flatMap((p) => p.bodies.filter((i) => solids.has(i)).map((i) => nameOf(p, i))), made.marked?.map((m) => m.name));
  const out = new Map<string, { part: PartEntry; copies: Map<string, number[]> }>();
  for (const p of parts) {
    for (const i of p.bodies) {
      if (!solids.has(i)) continue;
      const as = whole.get(i);
      const name = own.get(nameOf(p, i))!;
      const id = `${p.kind}:${name}`;
      const mine = out.get(id) ?? { part: { ...p, id, name }, copies: new Map<string, number[]>() };
      out.set(id, mine);
      const copy = as === undefined ? `piece ${made.pieces[i]}` : `bought ${as}`;
      mine.copies.set(copy, [...(mine.copies.get(copy) ?? []), i]);
    }
  }
  return [...out.values()].map(({ part, copies }) => ({ ...part, count: copies.size, bodies: [...copies.values()].flat(), copies: [...copies.values()] }));
}

/** What goes in as one thing: each copy of a part, the pieces that print together in place as one, and a bought part the print closes over with the piece it is in. */
function unitsOf(made: Made, parts: Things["parts"], solids: readonly Solid[]): Unit[] {
  const sealed = sealedIn(made, solids);
  const units: Unit[] = [];
  const together = new Map<string, Unit>();
  const rested = made.pieces.length - made.bought;
  // Pressed in as a whole, that is: a receiver whose one clip is a tight fit is laid in place like any other board.
  for (const part of parts) {
    for (const copy of part.copies) {
      if (copy.some((i) => sealed.has(i))) continue;
      const group = made.printInPlace?.find((g) => copy.some((i) => g.solids.includes(i)));
      const had = group && together.get(group.name);
      if (had) {
        had.ids.push(part.id);
        had.solids.push(...copy);
        continue;
      }
      const marked = part.kind === "bought" ? made.marked?.[made.boughtOf?.[copy[0]! - rested] ?? -1] : undefined;
      const unit: Unit = { name: group?.name ?? part.name, kind: part.kind, ids: [part.id], solids: [...copy], ...(marked?.specs ? { specs: marked.specs } : {}), ...(copy.every((i) => made.pressFit?.includes(i)) ? { pressFit: true } : {}), ...(copy.every((i) => made.madeBy?.[i]) ? { unprinted: true } : {}) };
      if (group) together.set(group.name, unit);
      units.push(unit);
    }
  }
  const pieces = units.filter((u) => u.kind === "printed");
  for (const [i, host] of sealed) pieces.find((u) => u.solids.includes(host))?.solids.push(i);
  return units;
}

/** What each step is ticked off by: what it puts in and what that goes onto, or its words where it puts nothing in, numbered from the second of those alike. */
export function ticksOf(steps: Assembly["steps"]): string[] {
  const met = new Map<string, number>();
  return steps.map((step) => {
    const key = assembleTickKey.step({ title: step.title, items: step.moves.length ? itemsOf(step) : [] });
    const n = (met.get(key) ?? 0) + 1;
    met.set(key, n);
    return n > 1 ? `${key}#${n}` : key;
  });
}

/** What a step has a person pick up: each kind of thing once, with how many. */
export function itemsOf(step: Assembly["steps"][number]): Array<{ id: string; kind: Unit["kind"]; name: string; count: number }> {
  const count = new Map<string, number>();
  for (const id of [...(step.onto ?? []), ...step.units].flatMap((u) => u.ids)) count.set(id, (count.get(id) ?? 0) + 1);
  return [...count].map(([id, n]) => ({ id, kind: id.startsWith("bought:") ? "bought" : "printed", name: id.slice(id.indexOf(":") + 1), count: n }));
}

const VERB: Record<MakeGroup["process"], string> = { print: "Print", laser: "Cut", mill: "Mill", mold: "Mold", hand: "Make" };

/** The tools a program names that no bought part asks for. */
const NAMED: Record<ToolKind, Pick<ToolNeed, "id" | "name" | "category">> = {
  "hex-key": { id: "hex", name: "Hex key", category: "hex" },
  screwdriver: { id: "screwdriver", name: "Screwdriver", category: "driver" },
  "nut-driver": { id: "nut-driver", name: "Nut driver", category: "wrench" },
  wrench: { id: "wrench", name: "Wrench", category: "wrench" },
  "soldering-iron": { id: "soldering-iron", name: "Soldering iron", category: "heat" },
  glue: { id: "glue", name: "Glue", category: "prep" },
  press: { id: "press", name: "Clamp or vise", category: "prep" },
  cutters: { id: "cutters", name: "Flush cutters", category: "prep" },
  hammer: { id: "hammer", name: "Small hammer", category: "prep" },
};

/** The tools the steps take: what each bought part they drive asks for, or one listed and never drawn, which no step can say it of; and what the steps say themselves. */
export function toolsOf({ assembly, made }: Things, bought: readonly Bought[]): MakingPlan["tools"] {
  const used = new Set(assembly.steps.flatMap((s) => s.driven.map((u) => partKey(u.name))));
  const drawn = new Set(assembly.units.map((u) => partKey(u.name)));
  /** What the steps drive a wrench's parts with: a nut driver, where there is room for it. */
  const wrenches = (t: ToolNeed) => new Set(assembly.steps.flatMap((s) => s.moves.flatMap((m, k) => (m.tool && t.parts.some((p) => partKey(p) === partKey(s.units[k]!.name)) ? [m.tool.kind] : []))));
  const tools: MakingPlan["tools"] = inferTools(bought.filter((b) => used.has(partKey(b.name)) || !drawn.has(partKey(b.name)))).flatMap((t): MakingPlan["tools"] => {
    const kind = KINDS[t.category], by = kind === "wrench" ? wrenches(t) : undefined;
    const driver = by?.has("nut-driver") ? [{ ...t, id: asNutDriver(t.id), name: asNutDriver(t.name), kind: "nut-driver" as const }] : [];
    return [...driver, ...(driver.length && !by!.has("wrench") ? [] : [{ ...t, ...(kind ? { kind } : {}) }])];
  });
  const add = (kind: ToolKind, notes: string) => {
    if (!tools.some((t) => t.kind === kind)) tools.push({ ...NAMED[kind], kind, notes, parts: [] });
  };
  for (const s of assembly.steps) if (s.tool) add(s.tool, s.title);
  if (made.supports?.length) add("cutters", "Take the supports off");
  return tools;
}

/** How the build on screen is made and put together, from what its program says of it and its pieces; null with nothing built. */
export async function makingPlanOf(s: Session): Promise<MakingPlan | null> {
  const { shown } = s;
  const things = shown && (await thingsOf(shown));
  if (!shown || !things) return null;
  const { made, solids, parts, assembly } = things;
  const bought = (shown.read.bought as Bought[] | undefined) ?? [];
  const processOf = (p: PartEntry): Process => (p.kind === "bought" ? "buy" : p.bodies.length > 0 && p.bodies.every((i) => made.madeBy?.[i]) ? made.madeBy![p.bodies[0]!]! : "print");
  const printed = parts.some((p) => processOf(p) === "print");
  const [stock, plates, plan, slicing] = await Promise.all([bought.length ? readInventory() : [], printed ? platesOf(s, shown, made, solids) : null, printed ? printPlan(s) : null, printed ? slicedBefore(s) : null]);
  const laid = plan && "plates" in plan ? plan : undefined;

  const onPlate = new Map(Array.isArray(plates) ? plates.flatMap((p) => p.lies.map((l) => [l.solid, l.move])) : []);
  const pieces = parts.map((p): MakingPiece => ({ id: p.id, name: p.name, count: p.count, process: processOf(p), copies: p.copies, rests: p.copies.map((c) => resting(solids, c, { bought: p.kind === "bought", made: onPlate.get(c[0]!) })) }));
  const buy = bought.map((b): MakingBuy => {
    const { url } = activeOffer(b, s.bomChoices);
    return { name: b.name, count: b.count, purchase: listOf(b, s.purchases, stock), ...(url ? { url } : {}) };
  });
  const counted = (of: readonly number[][]): MakeGroup["makes"] => {
    const count = new Map<string, number>();
    for (const unit of of) for (const p of pieces) {
      const n = p.copies.filter((c) => unit.includes(c[0]!)).length;
      if (n && p.process !== "buy") count.set(p.id, (count.get(p.id) ?? 0) + n);
    }
    const size = (id: string) => Math.hypot(...boxOf(pieces.find((p) => p.id === id)!.copies[0]!.map((i) => solids[i]!)).size);
    return [...count].map(([id, n]) => ({ id, count: n })).sort((a, b) => size(b.id) - size(a.id));
  };
  const nameOf = (id: string) => pieces.find((p) => p.id === id)!.name;
  const says = (process: MakeGroup["process"], makes: MakeGroup["makes"]) => {
    const names = makes.flatMap((m) => Array.from({ length: m.count }, () => nameOf(m.id)));
    return { title: `${VERB[process]} ${new Set(names.map(kindOf)).size > 2 ? `${names.length} parts` : listed(names)}`, heading: `Make ${headed(names)}` };
  };
  // A piece made over several plates is not all there with any one of them, so none of those ticks it.
  const kit = (makes: MakeGroup["makes"]) => makes.filter((m) => m.count === pieces.find((p) => p.id === m.id)!.count).map((m) => assembleTickKey.item({ kind: "printed", name: nameOf(m.id) }));

  const groups: MakeGroup[] = [];
  if (Array.isArray(plates)) {
    plates.forEach((p, i) => {
      const makes = counted(p.units);
      if (!makes.length) return;
      const slice = sliceAt(slicing, i);
      const on = laid?.plates[i];
      const filaments = laid?.filaments.filter((f) => f.plates.includes(i) && !f.support) ?? [];
      const bed = laid?.bed ? ([laid.bed[0], laid.bed[1]] as [number, number]) : undefined;
      // Without a printer picked there is no plate to show: one as large as what lies on it, with a margin round it.
      const room = bed ?? (p.extent.map((v) => Math.max(180, Math.ceil(v) + 20)) as [number, number]);
      const shift = bed ? undefined : [(room[0] - p.extent[0]) / 2, (room[1] - p.extent[1]) / 2];
      groups.push({
        id: `plate-${i + 1}`,
        ...says("print", makes),
        process: "print",
        makes,
        plate: i,
        lies: shift ? p.lies.map((l) => ({ ...l, move: l.move.map((v, k) => (k === 3 ? v + shift[0]! : k === 7 ? v + shift[1]! : v)) })) : p.lies,
        bed: room,
        ...(slice ? { minutes: slice.seconds / 60, grams: slice.grams.reduce((n, g) => n + g, 0) } : {}),
        ...(laid?.process ? { layerMm: laid.process.height } : {}),
        ...(filaments.length ? { material: [...new Set(filaments.map((f) => f.material))].join(" and ") } : {}),
        how: howPrinted(things, p.lies, on),
        ticks: [...kit(makes), plateTick(i + 1)],
      });
    });
  }
  if (printed && !groups.length) {
    const units = assembly.units.filter((u) => u.kind === "printed" && !u.solids.every((i) => made.madeBy?.[i])).map((u) => u.solids);
    const makes = counted(units);
    const refused = plates && !Array.isArray(plates) ? plates.refused : undefined;
    if (makes.length) groups.push({ id: "print", ...says("print", makes), process: "print", makes, how: refused ? [`${refused.charAt(0).toUpperCase()}${refused.slice(1).replace(/\.?$/, ".")}`] : [], ticks: kit(makes) });
  }
  const pose = layoutOf(posesOf(shown)) ?? {};
  for (const p of pieces) {
    if (p.process === "buy" || p.process === "print") continue;
    const makes = [{ id: p.id, count: p.count }];
    const lies = p.copies.flatMap((c) => lyingFlat(solids, c, pose[c[0]!]));
    const sizes = p.copies.map((c) => sizeLying(solids, lyingFlat(solids, c, pose[c[0]!])));
    const alike = sizes.every((s) => s.every((v, k) => Math.abs(v - sizes[0]![k]!) < 0.2));
    const [w, d, t] = sizes[0]!.map((v) => fmt(v, 1));
    const what = named(p.name, p.count);
    const material = made.madeOf?.[p.copies[0]![0]!];
    const how =
      !alike ? `${VERB[p.process]} ${what}, each to its own shape: they are not all alike.`
      : p.process === "laser" ? `Cut ${what} from a sheet ${t} mm thick: ${p.count > 1 ? "each" : "it"} takes ${w} × ${d} mm.`
      : p.process === "mill" ? `Mill ${what} from ${p.count > 1 ? "blocks" : "a block"} at least ${w} × ${d} × ${t} mm.`
      : p.process === "mold" ? `Mold ${what}: ${p.count > 1 ? "each" : "it"} comes out ${w} × ${d} × ${t} mm.`
      : `Make ${what} by hand: ${p.count > 1 ? "each" : "it"} is ${w} × ${d} × ${t} mm.`;
    groups.push({ id: `make-${p.id}`, ...says(p.process, makes), process: p.process, makes, lies, ...(material ? { material } : {}), how: [how], ticks: kit(makes) });
  }

  const stepTicks = ticksOf(assembly.steps);
  const steps = assembly.steps.map((step, k): PutStep => {
    const takes = new Map<string, number>();
    if (step.moves.length) for (const id of step.units.flatMap((u) => u.ids)) takes.set(id, (takes.get(id) ?? 0) + 1);
    return {
      number: k + 1,
      title: step.title,
      body: step.body,
      takes: [...takes].map(([id, count]) => ({ id, count })),
      moves: step.moves.map((m) => [m]),
      about: step.units.flatMap((u) => u.solids),
      tick: stepTicks[k]!,
      ...(step.look ? { look: step.look } : {}),
      ...(step.up ? { up: step.up } : {}),
    };
  });
  return { build: shown.report.build ?? "", title: s.title?.trim() || "Part", pieces, before: beforeOf(things, laid, groups), tools: toolsOf(things, bought), buy, groups, steps };
}

/** What to do at the printer for a plate, as far as the build and its plan say. */
function howPrinted({ made, parts }: Things, lies: NonNullable<MakeGroup["lies"]>, on: PrintPlan["plates"][number] | undefined): string[] {
  const inside = parts.filter((p) => p.kind === "bought").flatMap((p) => p.copies.filter((c) => c.some((i) => lies.some((l) => l.solid === i))).map(() => p.name));
  return [
    ...(inside.length && !on?.pauses.length ? [`Lay in ${listed(inside)} before the print closes over ${inside.length > 1 ? "them" : "it"}.`] : []),
    ...(on?.pauses ?? []).map((p) => `It pauses at ${fmt(p.z, 1)} mm: lay in ${inside.length ? listed(inside) : "what goes inside"}, then let it go on.`),
    ...(made.supports?.some((i) => lies.some((l) => l.solid === i)) ? ["Break the supports off once it is cool."] : []),
    ...oncePerKind([...(on?.support ?? []), ...(on?.tips ?? [])]),
  ];
}

/** What is said of each piece, once for those of a kind it is said of alike: four wheels that may tip are one sentence. */
function oncePerKind(warned: ReadonlyArray<{ said: string }>): string[] {
  const alike = new Map<string, { said: string; more: number }>();
  for (const { said } of warned) {
    const kind = said.replace(/^(\D+?)[\s_-]*\d+(?=\s)/, "$1");
    const had = alike.get(kind);
    if (had) had.more++;
    else alike.set(kind, { said, more: 0 });
  }
  return [...alike.values()].map(({ said, more }) => `${said.charAt(0).toUpperCase()}${said.slice(1).replace(/\.$/, "")}.${more ? ` The other ${more > 1 ? `${more} are` : "one is"} the same.` : ""}`);
}

/** What to know ahead of starting: what the program says, then what the build itself says of printing it. */
function beforeOf({ made }: Things, plan: PrintPlan | undefined, groups: readonly MakeGroup[]): string[] {
  const filaments = plan?.filaments.filter((f) => !f.support) ?? [];
  const materials = [...new Set(filaments.map((f) => f.material))];
  const colors = new Set(filaments.map((f) => f.color)).size;
  const weighed = groups.filter((g) => g.process === "print");
  const grams = weighed.length && weighed.every((g) => g.grams !== undefined) ? weighed.reduce((n, g) => n + g.grams!, 0) : undefined;
  return [
    ...(made.making?.before ?? []),
    ...(materials.length ? [`Have ${materials.join(" and ")} ready${colors > 1 ? ` in ${colors} colors` : ""}${grams !== undefined ? `, about ${fmt(grams, 0)} g in all` : ""}.`] : []),
    ...(plan?.plates.some((p) => p.pauses.length) ? ["The print pauses for parts to be laid in, so stay near the printer."] : []),
    ...(plan?.oversize ?? []).map((o) => `${o}.`),
  ];
}

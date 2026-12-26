import type { CadView } from "../../../cad/shared";

/**
 * What a part could have a study of and has none: worked out from its name
 * and its pieces', for the dashed tabs at the end of the bar.
 */

/** A study the bar offers: its tab's name, why, and what the agent is asked to study. */
export interface StudyIdea {
  id: string;
  label: string;
  why: string;
  about: string;
}

interface Topic extends StudyIdea {
  /** Words that say the part deals in it. */
  part: RegExp;
  /** Words that say it is something else that shares one: a tank on tracks holds no water, and the tray under a lid is a box's. */
  not?: RegExp;
  /** Words of a study that covers it already. */
  studied: RegExp;
}

const words = (...w: string[]) => new RegExp(String.raw`\b(?:${w.join("|")})s?\b`, "i");

/** The most telling first: of a kettle, how hot it gets says more than how full. */
const TOPICS: readonly Topic[] = [
  {
    id: "pressure",
    label: "Under pressure",
    why: "It holds pressure: see what that does to its walls as it rises",
    about: "what the pressure it holds does to it as it rises: the stress in its walls, and the force trying to push it apart or open",
    part: words("pressure", "compressor", "pneumatic", "hydraulic", "manifold", "regulator", "pump", "nozzle", "air ?gun", "accumulator", "soda bottle", "water rocket"),
    studied: /pressur|\bbar\b|\bpsi\b|burst/i,
  },
  {
    id: "heat",
    label: "How hot it gets",
    why: "Something in it or beside it gets hot: see how warm the plastic gets",
    about: "how hot it gets where it is used: the temperature of the plastic nearest the heat as the heat, or the distance to it, changes, beside what its filament stands",
    part: words("heater", "heat ?sink", "hot ?end", "radiator", "burner", "stove", "oven", "kettle", "candle", "tea ?light", "lantern", "lamp ?shade", "lamp", "exhaust", "soldering", "toaster", "incense", "raspberry pi", "arduino", "electronics", "enclosure", "router", "power supply", "power bank", "amplifier", "led driver"),
    studied: /heat|hot|temperature|therm|warm|cool/i,
  },
  {
    id: "water",
    label: "Filling and emptying",
    why: "It holds water: see how much it takes and how fast it runs out",
    about: "the water in it: how much it holds and what it weighs as it fills, and how long it takes to run dry through its smallest opening",
    part: words("water", "tank", "reservoir", "vase", "planter", "flower ?pot", "plant ?pot", "watering can", "bottle", "cup", "mug", "bucket", "trough", "funnel", "aquarium", "basin", "bird ?bath", "bowl", "jug", "pitcher", "siphon", "drain", "gutter"),
    not: words("track", "tread", "turret", "opener", "rack", "holder", "coaster", "cap"),
    studied: /water|fill|empt|drain|flow|volume|level|litre|liter/i,
  },
  {
    id: "weight",
    label: "What it carries",
    why: "It carries something: see when it tips or slips as the weight grows",
    about: "the weight it carries: where the whole balances, and at what weight or reach it tips over or slips where it stands or hangs",
    part: words("shelf", "shelve", "bracket", "hook", "hanger", "stand", "mount", "holder", "crane", "stool", "chair", "table", "tray", "cantilever", "easel", "rack", "tripod", "tower", "scale", "balance", "carrier"),
    not: words("lid"),
    studied: /weigh|load|carr|tip|balanc|slip|mass/i,
  },
];

/** How many the bar offers at once. */
const MOST = 2;

/** The studies `view`'s part could have, the likeliest first: by what it is called, then by its own pieces' names. None once it has several. */
export function studyIdeas(view: CadView): StudyIdea[] {
  const has = view.studies ?? [];
  const spaced = (said: readonly string[]) => said.join(" · ").replace(/[_-]+/g, " ");
  const name = spaced([view.title ?? ""]);
  const pieces = spaced((view.parts ?? []).filter((p) => p.kind === "printed").map((p) => p.name));
  const left = TOPICS.filter((t) => !has.some((s) => t.studied.test(s.name)) && !t.not?.test(`${name} · ${pieces}`));
  const named = left.filter((t) => t.part.test(name));
  const pieced = left.filter((t) => !named.includes(t) && t.part.test(pieces));
  return [...named, ...pieced].slice(0, Math.max(0, MOST - has.length)).map(({ id, label, why, about }) => ({ id, label, why, about }));
}

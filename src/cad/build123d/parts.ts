import type { PartEntry } from "../shared";
import type { Made } from "./poses";

/**
 * Maps a build's `Made` solid metadata to grouped `PartEntry` rows (printed
 * pieces and bought hardware) so the Parts Tree, BOM highlighting, and
 * Readiness lens address the same named parts and solid indices.
 */

const clean = (name: string | undefined, fallback: string) => name?.trim() || fallback;

/** Parent assembly path prefix shared by a part's solid names, if any: what comes before its own name, which may hold a `/` (a 1/4-20 screw), or else before the last one. */
function groupOf(name: string, solidNames: readonly string[]): string | undefined {
  const parents = solidNames.map((s) => s.slice(0, Math.max(s.endsWith(`/${name}`) ? s.length - name.length - 1 : s.lastIndexOf("/"), 0))).filter(Boolean);
  if (!parents.length) return undefined;
  const first = parents[0]!;
  return parents.every((p) => p === first) ? first : undefined;
}

/** The name the BOM lists a bought part under: its own, or the group's it is bought in (build123d/runner.py `bought_apart`), by its place in the program's tree. */
function purchaseOf({ name, solidNames }: { name: string; solidNames: readonly string[] }, marked: Made["marked"] = []): string | undefined {
  if (marked.some((m) => m.name === name)) return undefined;
  return marked.find((m) => solidNames.some((path) => `/${path}/`.includes(`/${m.name}/`)))?.name;
}

/** Group printed solids by piece id then by display name, and bought solids by BOM name. */
export function partsOf(made: Made | undefined, fallbackNames?: readonly string[]): PartEntry[] {
  if (!made || !made.pieces.length) return [];
  const total = made.pieces.length;
  const rested = total - made.bought;
  const rawNames = made.names?.length === total ? made.names : fallbackNames;

  // Group printed solids belonging to the same `one_piece` id before merging identical piece names.
  const pipOfSolid = new Map<number, string>();
  for (const g of made.printInPlace ?? []) for (const s of g.solids) pipOfSolid.set(s, g.name);
  const printedPieces = new Map<number, { name: string; bodies: number[]; solidNames: string[] }>();
  for (let i = 0; i < rested; i++) {
    const pid = made.pieces[i]!;
    const raw = clean(rawNames?.[i], rested === 1 ? "Part" : `Part ${i + 1}`);
    const pip = pipOfSolid.get(i);
    const entry = printedPieces.get(pid);
    if (!entry) {
      const names = pip && pip !== raw ? [raw, pip] : [raw];
      printedPieces.set(pid, { name: raw, bodies: [i], solidNames: names });
    } else {
      entry.bodies.push(i);
      if (!entry.solidNames.includes(raw)) entry.solidNames.push(raw);
      if (pip && !entry.solidNames.includes(pip)) entry.solidNames.push(pip);
    }
  }

  const out: PartEntry[] = [];
  const byKey = new Map<string, PartEntry>();
  const add = (kind: PartEntry["kind"], name: string, bodies: number[], solidNames: string[]) => {
    const key = `${kind}:${name.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      existing.bodies.push(...bodies);
      for (const s of solidNames) if (!existing.solidNames.includes(s)) existing.solidNames.push(s);
      const grp = groupOf(existing.name, existing.solidNames);
      if (grp) existing.group = grp;
      else delete existing.group;
    } else {
      const entry: PartEntry = { id: `${kind}:${name}`, name, kind, count: 1, bodies: [...bodies], solidNames: [...solidNames] };
      const grp = groupOf(name, solidNames);
      if (grp) entry.group = grp;
      byKey.set(key, entry);
      out.push(entry);
    }
  };

  for (const piece of printedPieces.values()) add("printed", piece.name, piece.bodies, piece.solidNames);

  // Group bought solids belonging to the same bought leaf before merging identical BOM names.
  const boughtPieces = new Map<number, { name: string; bodies: number[]; solidNames: string[] }>();
  for (let i = rested; i < total; i++) {
    const j = i - rested;
    const pid = made.pieces[i]!;
    const raw = clean(rawNames?.[i], `Hardware ${j + 1}`);
    const name = clean(made.boughtNames?.[j], raw);
    const entry = boughtPieces.get(pid);
    if (!entry) boughtPieces.set(pid, { name, bodies: [i], solidNames: [raw] });
    else {
      entry.bodies.push(i);
      if (!entry.solidNames.includes(raw)) entry.solidNames.push(raw);
    }
  }
  for (const piece of boughtPieces.values()) add("bought", piece.name, piece.bodies, piece.solidNames);
  for (const entry of out) {
    const purchase = entry.kind === "bought" ? purchaseOf(entry, made.marked) : undefined;
    if (purchase) entry.purchase = purchase;
  }

  return out;
}

/** How the steps, their headings and the panel name the pieces of a part: in a program's own words, those of a kind together. */

const MANY: Record<string, string> = { foot: "feet", shelf: "shelves", half: "halves", leaf: "leaves", knife: "knives", axis: "axes", chassis: "chassis" };
const many = (word: string): string => MANY[word] ?? (/(s|x|z|ch|sh)$/.test(word) ? `${word}es` : /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`);

/** A name without the number that tells it from others of its kind: "wheel 2" is a wheel. */
export const kindOf = (name: string): string => name.replace(/[\s_-]+\d+$/, "") || name;

/** Where a name's group ends and its own begins: a "/" that is not a fraction's, as a 1/4-20 screw's is. */
const PATH = /(?<!\d)\/|\/(?!\d)/;

/** Each part by its own name, without the groups the program keeps it in ("bottom/base" is the base), and with as much of them as tells apart those that would read the same. What is in `whole` is no path: a thing to buy goes by all of its name. */
export function ownNames(paths: readonly string[], whole: readonly string[] = []): Map<string, string> {
  const all = [...new Set(paths)].map((path) => ({ path, parts: whole.includes(path) ? [path] : path.split(PATH), shown: 1 }));
  const own = ({ parts, shown }: { parts: string[]; shown: number }) => parts.slice(-shown).join("/");
  const kind = (p: { parts: string[]; shown: number }) => kindOf(own(p)).toLowerCase();
  for (let more = true; more; ) {
    more = false;
    for (const p of all) {
      // Those of a kind get as much of their path each, so that a left wheel 1 and 2 are still two of a kind.
      const alike = all.filter((o) => kind(o) === kind(p));
      if (new Set(alike.map((o) => own(o).toLowerCase())).size === alike.length) continue;
      for (const o of alike) if (o.shown < o.parts.length) [o.shown, more] = [o.shown + 1, true];
    }
  }
  return new Map(all.map((p) => [p.path, own(p)]));
}

/** A name as it is read: "front_wheel" is a front wheel, and "left/clip" the left clip. */
export const wordsOf = (name: string): string => name.replace(/_/g, " ").split(PATH).join(" ");

/** A plain name: words of small letters, short ones of capitals among them ("TPU mount"). */
const PLAIN = /^(?:(?:[a-z][a-z-]*|[A-Z]{2,5}) )*[a-z][a-z-]*$/;

/** Some things of one kind as a sentence names them: a program's own plain word takes an article ("the lid", "the 4 wheels"), a name of its own does not ("Lid", "4 × M3x8 SHCS"). */
export function named(name: string, count = 1): string {
  const said = wordsOf(name);
  if (!PLAIN.test(said)) return count > 1 ? `${count} × ${said}` : said;
  if (count === 1) return `the ${said}`;
  const words = said.split(" ");
  return `the ${count} ${[...words.slice(0, -1), many(words.at(-1)!)].join(" ")}`;
}

/** A name up to what a list of things to buy adds to it: "M3x8 button head screw, ISO 7380, A2 stainless" is an M3x8 button head screw. */
const brief = (name: string): string => /^(.*?\p{L}.*?)(?:, | \()/u.exec(name)?.[1] ?? name;

/** Several kinds of things as a sentence lists them, each once, with its count, and no longer than tells them apart: "the body and the 4 wheels". */
export function listed(names: readonly string[]): string {
  const kinds = new Map<string, string[]>();
  for (const n of names) kinds.set(kindOf(n), [...(kinds.get(kindOf(n)) ?? []), n]);
  const short = [...kinds.keys()].map((kind) => brief(kind).toLowerCase());
  const said = [...kinds].map(([kind, of], k) => named((short.indexOf(short[k]!) === short.lastIndexOf(short[k]!) ? brief : String)(of.length > 1 ? kind : of[0]!), of.length));
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said.at(-1)!}` : (said[0] ?? "");
}

/** Some things as a heading names them: the first of them, and how many come with it where a list would run on: "the body and 5 more". */
export function headed(names: readonly string[]): string {
  if (new Set(names.map(kindOf)).size <= 2) return listed(names);
  const first = names.filter((n) => kindOf(n) === kindOf(names[0]!));
  return `${listed(first)} and ${names.length - first.length} more`;
}

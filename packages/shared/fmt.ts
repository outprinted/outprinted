/** A number for a label: rounded, trailing zeros dropped. */
export const fmt = (x: number, digits = 2) => String(Number(x.toFixed(digits)));

/** A count with its noun: "1 stroke", "3 strokes"; `many` for a noun that does not take an s. */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A number shown the way a person reads it: no float noise, no trailing zeros, four decimals at most, or under a thousandth its first four significant digits. */
export function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Number(Math.abs(n) < 0.001 ? n.toPrecision(4) : n.toFixed(4)));
}

/** A number on a card's one line: whole, with separators, from 100 up ("1,234"), else to one decimal ("42.3"). */
export const figure = (x: number) => (Math.abs(x) >= 100 ? Math.round(x).toLocaleString() : fmt(x, 1));

/** A time of day as the person's locale writes it: "9:46 AM", or "09:46" where the clock runs to 24. */
export const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** A timestamp for history rows: time alone today, month and day for earlier days this year, plus year for older ones. */
export function datedClock(at: number, now = Date.now()): string {
  const d = new Date(at);
  const cur = new Date(now);
  if (d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()) return clock(at);
  const date = d.toLocaleDateString([], d.getFullYear() === cur.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  return `${date}, ${clock(at)}`;
}

/** A word as a sentence starts with it: "model" → "Model". */
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A name with the article a sentence puts before it, by how it is written: "an Exact", "a Stand-in". */
export const withArticle = (name: string) => `${/^[aeiou]/i.test(name) ? "an" : "a"} ${name}`;

/** A number of bytes for a label, in the thousands storage is sold in: 5 GB, 1.2 GB, 340 MB, 12 kB. */
export function size(bytes: number): string {
  const units = ["B", "kB", "MB", "GB"];
  const unit = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log10(Math.max(bytes, 1)) / 3)));
  return `${fmt(bytes / 1000 ** unit, unit > 1 && bytes < 10 * 1000 ** unit ? 1 : 0)} ${units[unit]}`;
}

/** Default character ceiling for `shortened` so oversized logs or output do not flood replies. */
const LONGEST_SAID = 2000;

/** Text cut to `most` characters, a character of two halves never split, an ellipsis after what is cut. */
export function shortened(text: string, most = LONGEST_SAID): string {
  if (text.length <= most) return text;
  const end = /[\uD800-\uDBFF]/.test(text[most - 1]) ? most - 1 : most;
  return `${text.slice(0, end)}…`;
}

/** Names on one line as far as `most` characters go, then how many more there are: "a, b, … 12 more". */
export function within(names: readonly string[], most: number): string {
  let long = 0;
  const left = names.findIndex((name) => (long += name.length + 2) > most);
  return left < 0 ? names.join(", ") : [...names.slice(0, left), `… ${names.length - left} more`].join(", ");
}

/** Things in a sentence: "a", "a or b", "a, b or c" (`or`); "a and b", "a, b, and c" (`and`, the gate's list). */
export function listed(items: readonly string[], word: "or" | "and"): string {
  if (items.length < 2) return items.join("");
  if (items.length === 2 || word === "or") return `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}`;
  return `${items.slice(0, -1).join(", ")}, ${word} ${items.at(-1)}`;
}

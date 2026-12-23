import { listPrice, shortName } from "./effort";
import type { Usage } from "./usage";

/** A cache kept for an hour costs twice the input price to write; the catalog's cache_write is the five-minute rate. */
const HOUR_WRITE = 2;

export interface Spent {
  model: string;
  usage: Usage;
}

/**
 * Compute list-price cost breakdown for a turn's token usage across one or more
 * models. Every token belongs to exactly one row (cache reads/writes are
 * subtracted from plain input; reasoning from plain output). Returns undefined
 * when nothing ran or any model has no published list price.
 */
export function priced(spent: Spent[]) {
  const each = spent.map((s) => ({ name: shortName(s.model), rows: kinds(s) }));
  if (!each.length || each.some((m) => !m.rows)) return undefined;
  const all = each.map((m) => m.rows!);
  const rows = all[0].map(({ label }, i) => ({ label, tokens: all.reduce((a, r) => a + r[i].tokens, 0), usd: all.reduce((a, r) => a + r[i].usd, 0) }));
  const models = each.map((m) => ({ name: m.name, usd: m.rows!.reduce((a, r) => a + r.usd, 0) }));
  return { rows, models, usd: models.reduce((a, m) => a + m.usd, 0) };
}

function kinds({ model, usage: u }: Spent) {
  const hour = Math.min(u.cacheWrite1hTokens ?? 0, u.cacheWriteTokens);
  const per = listPrice(model);
  if (per?.input === undefined || per.output === undefined) return undefined;
  return [
    { label: "Input", tokens: Math.max(0, u.inputTokens - u.cacheReadTokens - u.cacheWriteTokens), rate: per.input },
    { label: "Cache read", tokens: u.cacheReadTokens, rate: per.cache_read ?? per.input },
    { label: "Cache write", tokens: u.cacheWriteTokens - hour, rate: per.cache_write ?? per.input },
    { label: "Cache write, 1 h", tokens: hour, rate: per.input * HOUR_WRITE },
    { label: "Output", tokens: Math.max(0, u.outputTokens - u.reasoningTokens), rate: per.output },
    { label: "Reasoning", tokens: u.reasoningTokens, rate: per.reasoning ?? per.output },
  ].map(({ label, tokens, rate }) => ({ label, tokens, usd: (tokens / 1e6) * rate }));
}

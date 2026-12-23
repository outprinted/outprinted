import type * as acp from "@agentclientprotocol/sdk";

/**
 * A model call the agent tries again by itself, as it says one: opencode
 * puts each try in a `session_info_update` whose `_meta["opencode/retry"]`
 * holds the attempt, when the next is (`nextRetryAt`) and the provider's
 * error (`error.message`) — a quota used up, a model cooling down, an
 * outage. Nothing else of the turn moves meanwhile, for as long as the
 * provider refuses, an hour and more for a quota; so the turn says why it
 * waits (the app's turn), once for each reason. The other agents say nothing of
 * theirs here.
 */
export interface Retrying {
  /** The provider's words: their first line, without a body it opens there, cut where it runs long. */
  why: string;
  /** When the agent tries again, epoch milliseconds, where it says. */
  next?: number;
}

const LONG = 240;

/** The try again an update says, where it says one. */
export function retryingOf(update: acp.SessionUpdate): Retrying | undefined {
  const meta = (update as { _meta?: Record<string, unknown> | null })._meta;
  const retry = meta?.["opencode/retry"] as { nextRetryAt?: unknown; error?: { message?: unknown } } | undefined;
  if (!retry || typeof retry !== "object") return undefined;
  // Its first line, which ends where a body the provider quoted opens and is not closed there ("… (last error: {").
  const said = typeof retry.error?.message === "string" ? retry.error.message.split("\n")[0].replace(/\s*\([^()]*[{[]$/, "").trim() : "";
  const why = said.length > LONG ? `${said.slice(0, LONG).trimEnd()}…` : said;
  const next = typeof retry.nextRetryAt === "string" ? Date.parse(retry.nextRetryAt) : typeof retry.nextRetryAt === "number" ? retry.nextRetryAt : Number.NaN;
  return { why, ...(Number.isFinite(next) ? { next } : {}) };
}

/** What the person is told of it: whose model refuses, the provider's words, and that the agent goes on trying until Stop. */
export function retryingWords(agent: string, r: Retrying, now = Date.now()): string {
  const wait = r.next === undefined ? undefined : Math.max(0, Math.round((r.next - now) / 1000));
  const when = wait === undefined ? "" : wait < 90 ? ` (next in ${wait} s)` : ` (next in ${Math.round(wait / 60)} min)`;
  return `The model refused ${agent}'s call${r.why ? `: ${r.why.replace(/[.\s]+$/, "")}.` : "."} ${agent} keeps trying again by itself${when}; Stop ends the turn.`;
}

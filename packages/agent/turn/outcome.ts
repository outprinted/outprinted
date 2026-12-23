import type { Usage } from "../models/usage";
import type { NoticeLevel, TurnOutcome, TurnRecord } from "../protocol";
import type { Bookkeeping } from "./bookkeeping";
import type { ChatDoc } from "./conversations";
import type { Run } from "./run";
import type { TurnResult } from "./types";

export interface OutcomeWords {
  stopped: string;
  timeout: (limit: string) => string;
  incomplete: (unmet: string) => string;
  /** Ahead of what a completed turn's checks could not check, a line each (TurnOutcome `details`). */
  unchecked: string;
}

export function endTurn<D extends ChatDoc>(
  book: Bookkeeping<D>,
  ended: { doc: D; turn: string; model: string; run: Run; stop?: AbortSignal; began: number; outcome: TurnOutcome; reply: string; toolCalls: number },
  kept: Pick<TurnRecord, "byModel" | "context" | "answered" | "unsent"> & { usage: Usage },
): TurnResult {
  const { doc, turn, model, run, reply, toolCalls } = ended;
  const outcome: TurnOutcome = ended.stop?.aborted && ended.outcome.status === "completed" ? { status: "stopped" } : ended.outcome;
  book.finishTurn(doc, turn, {
    state: outcome.status,
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...(outcome.message ? { error: outcome.message } : {}),
    ...(outcome.details ? { details: outcome.details } : {}),
    ...(outcome.status === "timeout" ? { limitMs: run.timeoutMs } : {}),
    ...kept,
  });
  return { turn, model, outcome, reply, usage: kept.usage, steps: 0, toolCalls, builds: doc.turns.find((t) => t.turn === turn)?.builds ?? 0, ms: Date.now() - ended.began, timeoutMs: run.timeoutMs };
}

function describeOutcome(words: OutcomeWords, o: TurnOutcome, run: { timeoutMs: number }): string | undefined {
  const limit = run.timeoutMs % 60_000 === 0 ? `${run.timeoutMs / 60_000}-minute` : `${Math.round(run.timeoutMs / 1000)}-second`;
  switch (o.status) {
    case "completed":
      return o.details && words.unchecked;
    case "stopped":
      return words.stopped;
    case "timeout":
      return words.timeout(limit);
    case "incomplete":
      return words.incomplete(o.message ?? "see below");
    default:
      return o.message;
  }
}

export function outcomeNotice(words: OutcomeWords, o: TurnOutcome, run: { timeoutMs: number }): { level: NoticeLevel; text: string } | undefined {
  const said = describeOutcome(words, o, run);
  if (!said) return undefined;
  const lines = o.details && (o.status === "incomplete" || o.status === "completed") ? `\n${o.details.split("\n").map((l) => `- ${l}`).join("\n")}` : "";
  const level = o.status === "completed" ? "info" : o.status === "stopped" || o.status === "timeout" ? "stopped" : "error";
  return { level, text: `${said}${lines}` };
}

export function recordNotice(words: OutcomeWords, t: TurnRecord): { level: NoticeLevel; text: string } | undefined {
  if (t.state === "running" || t.state === "interrupted" || (t.state === "timeout" && !t.limitMs)) return undefined;
  return outcomeNotice(words, { status: t.state, reason: t.reason, message: t.error, details: t.details }, { timeoutMs: t.limitMs ?? 0 });
}

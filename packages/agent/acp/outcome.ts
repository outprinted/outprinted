import type * as acp from "@agentclientprotocol/sdk";
import { addUsage } from "../models/usage";
import type { TurnOutcome, TurnRecord, TurnUsage } from "../protocol";
import { type AcpAgent, AcpUnavailable } from "./agents";

/** How a turn on a coding agent came out, as the protocol says it: how it ended, or why it failed, and what it used. */

export function failure(e: unknown, name: string, bin: string | undefined, said: string): TurnOutcome {
  if (e instanceof AcpUnavailable) return { status: "error", reason: "provider", message: e.message, ...(said ? { details: said } : {}) };
  const err = e as { message?: string; code?: number; data?: unknown };
  const text = err?.message ?? String(e);
  if (/connection closed/i.test(text)) return { status: "error", reason: "provider", message: `${name} stopped before the turn ended.`, details: [text, said].filter(Boolean).join("\n") };
  if (err?.code === -32000 || /auth(entication)? required|not (logged|signed) in|login/i.test(text)) {
    return { status: "error", reason: "provider", message: `${name} is not signed in on this computer: sign in to it (Settings' Coding agents, or ${bin ?? name} in a terminal), then send again.`, details: text };
  }
  const details = [text, err?.data === undefined ? "" : JSON.stringify(err.data), said].filter(Boolean).join("\n");
  return { status: "error", reason: "provider", message: `${name}: ${text.split("\n")[0].slice(0, 400)}`, details };
}

export function ended(reason: acp.StopReason, name: string, cut: () => TurnOutcome): TurnOutcome {
  switch (reason) {
    case "end_turn":
      return { status: "completed" };
    case "cancelled":
      return cut();
    case "max_tokens":
      return { status: "error", reason: "output-limit", message: `${name} stopped: its reply reached the model's output limit before it finished.` };
    case "max_turn_requests":
      return { status: "incomplete", message: `${name} reached its limit of requests for one turn` };
    case "refusal":
      return { status: "error", reason: "provider", message: `${name} refused to carry on with this request.` };
    default:
      return { status: "completed" };
  }
}

export function counted(u: acp.Usage, agent: AcpAgent): TurnUsage {
  const read = u.cachedReadTokens ?? 0;
  const write = u.cachedWriteTokens ?? 0;
  const thought = u.thoughtTokens ?? 0;
  const apart = thought > 0 && u.totalTokens >= u.inputTokens + read + write + u.outputTokens + thought;
  return { inputTokens: u.inputTokens + read + write, outputTokens: u.outputTokens + (apart ? thought : 0), cacheReadTokens: read, cacheWriteTokens: write, ...(agent.cacheHour ? { cacheWrite1hTokens: write } : {}), reasoningTokens: thought };
}

export function modelRows(meta: Record<string, unknown> | null | undefined, agent: AcpAgent): TurnRecord["byModel"] {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const listed = (meta?.quota as { model_usage?: unknown } | undefined)?.model_usage;
  const rows = new Map<string, TurnUsage>();
  for (const row of Array.isArray(listed) ? (listed as Array<{ model?: unknown; token_count?: Record<string, unknown> } | null>) : []) {
    const c = row?.token_count;
    if (typeof row?.model !== "string" || !c) continue;
    const usage = counted({ totalTokens: num(c.totalTokens), inputTokens: num(c.inputTokens), outputTokens: num(c.outputTokens), thoughtTokens: num(c.reasoningOutputTokens), cachedReadTokens: num(c.cachedInputTokens), cachedWriteTokens: num(c.cachedWriteTokens) || num(c.cacheWriteInputTokens) }, agent);
    if (usage.inputTokens + usage.outputTokens === 0) continue;
    const model = row.model.replace(/\[[^\]]*\]$/, "");
    rows.set(model, rows.has(model) ? addUsage(rows.get(model)!, usage) : usage);
  }
  return rows.size ? [...rows].map(([model, usage]) => ({ model, usage })) : undefined;
}

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { perProcess } from "@platform/shared/process.ts";
import { atomicWrite } from "@platform/shared/files.ts";
import type { AgentLimit } from "../protocol";
import { agentsDir } from "./session";

/**
 * How much of the subscription a coding agent runs on is used, window by
 * window, and when each starts again: what the agent itself says as a turn
 * runs, never asked of anyone on the person's behalf. The picker shows an
 * agent's windows, a running turn's line those its turn heard, and the page
 * says so before a message would run into one that is used up or nearly.
 *
 * Claude Code says it (its adapter, @agentclientprotocol/claude-agent-acp):
 * each change of a window, the SDK's `rate_limit_event`, arrives as a
 * `usage_update` whose `_meta["_claude/rateLimit"]` is the SDK's
 * SDKRateLimitInfo: the window (`rateLimitType`), whether a request is
 * allowed, allowed with a warning or refused (`status`), the share used
 * (`utilization`) and the reset (`resetsAt`, epoch seconds). One window an
 * event, so the agent's windows are kept as each was last said, by its id.
 * Codex keeps its rate limits in its adapter and says them only in its
 * /status text; opencode's `usage_update` holds the context and the
 * session's cost alone; Antigravity's says nothing of a quota here. So none
 * of theirs is shown, rather than read from words meant for a person.
 *
 * Kept beside the agents' folders (`limits.json`), as what each agent offers
 * is (session.ts), so a server started again shows what the last turn heard;
 * a window past its reset is dropped, its use unknown until the agent says.
 */

/** The windows as the person reads them, by the agent's own names. */
const LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly, Opus",
  seven_day_sonnet: "Weekly, Sonnet",
  seven_day_overage_included: "Weekly",
  overage: "Extra usage",
};

/** A share used at or past this is near, where the agent does not warn. */
const NEAR = 0.9;

/** The windows each agent said last, by the agent's id and the window's. */
const kept = perProcess("acp-limits", () => ({ read: false, byAgent: {} as Record<string, Record<string, AgentLimit>> }));

const keptAt = () => (agentsDir() ? join(agentsDir(), "limits.json") : null);

/** The windows an update says, where it says any: Claude Code's `_claude/rateLimit`. */
export function limitsFrom(update: acp.SessionUpdate, now = Date.now()): AgentLimit[] {
  const meta = (update as { _meta?: Record<string, unknown> | null })._meta;
  const info = meta?.["_claude/rateLimit"] as { status?: unknown; rateLimitType?: unknown; utilization?: unknown; resetsAt?: unknown } | undefined;
  if (!info || typeof info !== "object") return [];
  const id = typeof info.rateLimitType === "string" ? info.rateLimitType : "five_hour";
  // A share, 0 to 1, as the SDK's thresholds are; a percentage where one is given.
  const share = typeof info.utilization === "number" && Number.isFinite(info.utilization) ? Math.min(1, Math.max(0, info.utilization > 1 ? info.utilization / 100 : info.utilization)) : undefined;
  // Epoch seconds, as the SDK says it; milliseconds where they are given.
  const reset = typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) ? (info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt) : undefined;
  const state = info.status === "rejected" ? "reached" : info.status === "allowed_warning" || (share ?? 0) >= NEAR ? "near" : "ok";
  return [{ id, label: LABELS[id] ?? id.replaceAll("_", " "), ...(share === undefined ? {} : { used: share }), ...(reset === undefined ? {} : { resetsAt: reset }), state, at: now }];
}

function readKept(): void {
  if (kept.read) return;
  const at = keptAt();
  if (!at) return;
  kept.read = true;
  try {
    const was = JSON.parse(readFileSync(at, "utf8")) as unknown;
    if (was && typeof was === "object") kept.byAgent = { ...(was as typeof kept.byAgent), ...kept.byAgent };
  } catch {
    // None kept yet, or a file this did not write.
  }
}

/** What `agent` said of its windows now, kept over what it said before of each, and written down whole. */
export function noteLimits(agent: string, said: AgentLimit[]): void {
  if (!said.length) return;
  readKept();
  kept.byAgent[agent] = { ...kept.byAgent[agent], ...Object.fromEntries(said.map((l) => [l.id, l])) };
  const at = keptAt();
  if (!at) return;
  try {
    mkdirSync(agentsDir(), { recursive: true });
    atomicWrite(at, JSON.stringify(kept.byAgent));
  } catch {
    // Not kept past this process: the next turn says them again.
  }
}

/** `agent`'s windows as last said, the five-hour first, none past its reset. */
export function limitsOf(agent: string, now = Date.now()): AgentLimit[] {
  readKept();
  const order = Object.keys(LABELS);
  return Object.values(kept.byAgent[agent] ?? {})
    .filter((l) => !(l.resetsAt !== undefined && l.resetsAt <= now))
    .sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99));
}

import type { Bag, Driver } from "../document/driver";
import type { Session } from "../document/session";
import { brand } from "../shared/built";
import { shortName } from "@platform/agent/models/effort.ts";
import { type AcpState, isPermissionMode, type PermissionMode, type QueuedMessage, type TurnRecord as HarnessRecord } from "@platform/agent/protocol.ts";
import type { KeptConversation } from "@platform/agent/turn/conversations.ts";
import { onTurn, runningTurn, turnRunsOn } from "./turns";

/**
 * The document as the agent reads it, and the agent as the document's
 * driver (`src/document/driver.ts`). Agent-owned fields live in `Session.bag`
 * and are exposed as enumerable properties on `AgentDoc`.
 */

interface TurnRecord extends HarnessRecord {
  renderMs?: number;
  sweepMs?: number;
}

interface Kept {
  turns: TurnRecord[];
  conversation?: string;
  conversations?: KeptConversation[];
  queued?: QueuedMessage[];
  acp?: AcpState;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  builder?: string;
}

export type AgentDoc = Session & Kept;

const KEPT = ["turns", "queued", "acp", "model", "effort", "permissionMode", "builder", "conversation", "conversations"] as const satisfies ReadonlyArray<keyof Kept>;

export function agentDoc(s: Session): AgentDoc {
  if (!Object.getOwnPropertyDescriptor(s, "turns")) {
    Object.assign(s.bag, checked(s.bag));
    for (const key of KEPT) Object.defineProperty(s, key, { get: () => s.bag[key], set: (value) => (s.bag[key] = value), configurable: true, enumerable: true });
  }
  return s as AgentDoc;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function checked(bag: Bag): Kept {
  const { queued, conversations } = bag as Partial<Record<keyof Kept, any>>;
  return {
    turns: Array.isArray(bag.turns) ? bag.turns.filter((t: Partial<TurnRecord>) => typeof t?.turn === "string" && typeof t.startedAt === "number") : [],
    ...readConversation(bag),
    queued: Array.isArray(queued) && queued.length ? queued.filter((q: Partial<QueuedMessage>) => typeof q?.id === "string" && typeof q.text === "string" && typeof q.at === "number") : undefined,
    permissionMode: isPermissionMode(bag.permissionMode) ? bag.permissionMode : undefined,
    conversation: str(bag.conversation),
    conversations: Array.isArray(conversations) && conversations.length ? conversations.filter((c: Partial<KeptConversation>) => typeof c?.id === "string" && typeof c.startedAt === "number").map((c: KeptConversation) => ({ id: c.id, startedAt: c.startedAt, ...readConversation(c as unknown as Bag) })) : undefined,
  };
}

function readConversation(x: Bag): Pick<Kept, "acp" | "model" | "effort" | "builder"> {
  return {
    acp: readAcp(x.acp),
    model: typeof x.model === "string" ? x.model : undefined,
    effort: typeof x.effort === "string" ? x.effort : undefined,
    builder: str(x.builder),
  };
}

function readAcp(x: unknown): AcpState | undefined {
  if (!x || typeof x !== "object") return undefined;
  const a = x as Record<string, unknown>;
  const agent = str(a.agent);
  const session = str(a.session);
  if (!agent || !session) return undefined;
  const server = str(a.server);
  return { agent, session, ...(typeof a.lostAt === "number" ? { lostAt: a.lostAt } : {}), ...(server ? { server } : {}) };
}

export const agentDriver: Driver = {
  holder(s) {
    if (!turnRunsOn(s.id)) return undefined;
    const t = runningTurn(agentDoc(s));
    return t && { work: t.turn, since: t.startedAt };
  },
  held: turnRunsOn,
  listen: onTurn,
  work(s, id) {
    const t = agentDoc(s).turns.find((r) => r.turn === id);
    return t && { by: { harness: t.agent ?? brand().name, model: t.model, ...(t.effort ? { effort: t.effort } : {}) }, ended: t.state !== "running", ...(t.asked ? { asked: t.asked } : {}), ...(t.answered ? { answered: t.answered } : {}), ...(t.received?.length ? { from: t.received.map((r) => r.from) } : {}) };
  },
  counted(s, id, { renderMs, build, sweepMs }) {
    const t = agentDoc(s).turns.find((r) => r.turn === id);
    if (!t) return;
    if (renderMs !== undefined) t.renderMs = (t.renderMs ?? 0) + renderMs;
    if (build) t.builds = (t.builds ?? 0) + 1;
    if (sweepMs !== undefined) t.sweepMs = (t.sweepMs ?? 0) + sweepMs;
  },
  modelName: shortName,
  copy: (bag) => ({ ...(typeof bag.model === "string" ? { model: bag.model } : {}), ...(typeof bag.effort === "string" ? { effort: bag.effort } : {}) }),
  keys: KEPT,
};

import { randomBytes } from "node:crypto";
import { type AcpState, builderOfModel, type ConversationEntry, type PermissionMode, type QueuedMessage, type TurnRecord } from "../protocol";

/** One of a document's non-active conversations as it was left. */
export interface KeptConversation {
  id: string;
  startedAt: number;
  model?: string;
  effort?: string;
  builder?: string;
  acp?: AcpState;
}

/** Minimal document fields used by conversation bookkeeping and ACP sessions. */
export interface ChatDoc {
  id: string;
  title?: string;
  turns: TurnRecord[];
  conversation?: string;
  conversations?: KeptConversation[];
  queued?: QueuedMessage[];
  acp?: AcpState;
  model?: string;
  effort?: string;
  /** The person's last pick, which every turn the app starts itself runs under: a brief, a report, a sheet's answers. */
  permissionMode?: PermissionMode;
  builder?: string;
}

const OWN = ["model", "effort", "builder", "acp"] as const satisfies ReadonlyArray<keyof KeptConversation>;
const isIn = (id: string) => (t: TurnRecord) => (t.conversation ?? "") === id;

/** The turns of the conversation going on, oldest first. */
export const turnsNow = (doc: ChatDoc): TurnRecord[] => doc.turns.filter(isIn(doc.conversation ?? ""));

/** The coding agent locked to a conversation (an ACP agent id), or undefined while empty. */
export function conversationBuilder(doc: ChatDoc, id = doc.conversation ?? ""): string | undefined {
  const active = id === (doc.conversation ?? "");
  const stored = active ? doc.builder : (doc.conversations ?? []).find((c) => c.id === id)?.builder;
  if (stored) return stored;
  const first = doc.turns.find(isIn(id));
  if (first) return builderOfModel(first.model) || undefined;
  const acp = active ? doc.acp : (doc.conversations ?? []).find((c) => c.id === id)?.acp;
  return acp?.agent;
}

function leaving(doc: ChatDoc): KeptConversation {
  const kept: KeptConversation = { id: doc.conversation ?? "", startedAt: turnsNow(doc)[0]?.startedAt ?? Date.now() };
  for (const key of OWN) if (doc[key] !== undefined) Object.assign(kept, { [key]: doc[key] });
  return kept;
}

function setBy(doc: ChatDoc) {
  if (turnsNow(doc).length || doc.acp) doc.conversations = [...(doc.conversations ?? []), leaving(doc)];
  for (const key of OWN) doc[key] = undefined;
}

const newId = () => `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

/** Start a new conversation on the current model/effort, archiving the active one if its agent has a thread. */
export function startConversation(doc: ChatDoc): boolean {
  if (!turnsNow(doc).length && !doc.acp) return false;
  const { model, effort } = doc;
  setBy(doc);
  Object.assign(doc, model !== undefined ? { model } : {}, effort !== undefined ? { effort } : {});
  doc.conversation = newId();
  return true;
}

/** Reopen an archived conversation by `id`. */
export function openConversation(doc: ChatDoc, id: string): boolean {
  const target = (doc.conversations ?? []).find((c) => c.id === id);
  if (!target || id === (doc.conversation ?? "")) return false;
  setBy(doc);
  doc.conversations = doc.conversations!.filter((c) => c !== target);
  if (!doc.conversations.length) doc.conversations = undefined;
  for (const key of OWN) if (target[key] !== undefined) Object.assign(doc, { [key]: target[key] });
  doc.conversation = target.id || undefined;
  return true;
}

/** List all conversations of `doc`, newest first. */
export function conversationsOf(doc: ChatDoc): ConversationEntry[] {
  const entry = (id: string, startedAt: number, current: boolean): ConversationEntry => {
    const turns = doc.turns.filter(isIn(id));
    const asked = turns.find((t) => t.asked)?.asked;
    const builder = conversationBuilder(doc, id);
    return { id, current, startedAt: turns[0]?.startedAt ?? startedAt, ...(builder ? { builder } : {}), ...(asked ? { asked } : {}), turns: turns.length };
  };
  const now = entry(doc.conversation ?? "", Date.now(), true);
  return [now, ...(doc.conversations ?? []).map((c) => entry(c.id, c.startedAt, false))].sort((a, b) => b.startedAt - a.startedAt);
}

import type { Usage } from "../models/usage";
import type { Attached, PermissionMode, Received, TurnOutcome, UIMessageChunk } from "../protocol";
import type { ChatDoc } from "./conversations";

export interface TurnResult {
  turn: string;
  model: string;
  outcome: TurnOutcome;
  reply: string;
  usage: Usage;
  steps: number;
  toolCalls: number;
  builds: number;
  ms: number;
  timeoutMs: number;
}

export interface TurnInput<D extends ChatDoc = ChatDoc> {
  doc: D;
  turn?: string;
  text: string;
  files?: Attached[];
  display?: string;
  /** Messages of other documents' the turn's message carries ahead of the person's words (`display`), as the chat shows them. */
  received?: Received[];
  firstRequest?: string;
  /** Asked to finish what the turn before left: held to the checks though it changes nothing. */
  resumes?: boolean;
  model?: string;
  effort?: string;
  /** Server-internal tool disable list (used by benchmark isolation/ablations, never exposed in UI). */
  toolsOff?: readonly string[];
  permissionMode?: PermissionMode;
  page?: string;
  stop?: AbortSignal;
  timeoutMs?: number;
  onChunk?: (chunk: UIMessageChunk) => void;
}

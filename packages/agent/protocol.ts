import { randomUuid } from "@platform/shared/uuid.ts";
import type { Usage } from "./models/usage";

/**
 * Shared types and browser-safe helpers for the chat protocol: message parts,
 * SSE stream framing, turn records, attachments, and conversation routes.
 */

export type ChatStatus = "submitted" | "streaming" | "ready" | "error";

/** How hard a model thinks: the levels a coding agent offers for a model, as the model picker lists them. */
export type Effort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

type ToolState = "input-streaming" | "input-available" | "output-available" | "output-error";

export interface ToolUIPart {
  type: "dynamic-tool" | `tool-${string}`;
  toolCallId: string;
  toolName?: string;
  /** What a coding agent says of a call of a tool of its own (acp/history.ts `described`): what it is doing, in the agent's words for a person ("ls -la", "File work/note.txt"), and the kind of thing the tool does ("execute", "read", "edit"). */
  title?: string;
  kind?: string;
  state: ToolState;
  input?: unknown;
  output?: unknown;
  errorText?: string;
}

type TextUIPart = { type: "text"; text: string; state?: "streaming" | "done" };
type ReasoningUIPart = { type: "reasoning"; text: string; state?: "streaming" | "done" };
type FileUIPart = { type: "file"; mediaType: string; url: string; filename?: string };
type DataUIPart<Data extends Record<string, unknown> = Record<string, unknown>> = {
  [K in keyof Data & string]: { type: `data-${K}`; id?: string; data: Data[K] };
}[keyof Data & string];

type UIMessagePart<Data extends Record<string, unknown> = Record<string, unknown>> =
  | TextUIPart
  | ReasoningUIPart
  | FileUIPart
  | ToolUIPart
  | DataUIPart<Data>;

export interface UIMessage<Metadata = unknown, Data extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  role: "system" | "user" | "assistant";
  parts: Array<UIMessagePart<Data>>;
  metadata?: Metadata;
}

export type UIMessageChunk =
  | { type: "start"; messageId?: string; messageMetadata?: Record<string, unknown> }
  | { type: "finish"; messageMetadata?: Record<string, unknown> }
  | { type: "message-metadata"; messageMetadata: Record<string, unknown> }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string }
  | { type: "tool-input-start"; toolCallId: string; toolName: string; title?: string; kind?: string; dynamic?: boolean }
  | { type: "tool-input-available"; toolCallId: string; toolName: string; title?: string; kind?: string; input: unknown; dynamic?: boolean }
  | { type: "tool-output-available"; toolCallId: string; output: unknown; dynamic?: boolean }
  | { type: "tool-output-error"; toolCallId: string; errorText: string; dynamic?: boolean }
  | { type: "error"; errorText: string }
  | { type: `data-${string}`; id?: string; data: unknown };

export function isToolUIPart(part: { type: string }): part is ToolUIPart {
  return part.type === "dynamic-tool" || part.type.startsWith("tool-");
}

/** What a chunk of a tool call carries of what its agent says of the call, for its part. */
const described = ({ title, kind }: { title?: string; kind?: string }): { title?: string; kind?: string } => ({ ...(title ? { title } : {}), ...(kind ? { kind } : {}) });

export function getToolName(part: ToolUIPart): string {
  return part.type === "dynamic-tool" ? (part.toolName ?? "tool") : part.type.slice(5);
}

const SSE_ENCODER = new TextEncoder();

function sseResponse<T>(stream: ReadableStream<T>): Response {
  const sse = stream.pipeThrough(
    new TransformStream<T, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(SSE_ENCODER.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      },
      flush(controller) {
        controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
      },
    }),
  );
  return new Response(sse, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

export function streamResponse(stream: ReadableStream<UIMessageChunk>): Response {
  return sseResponse(stream);
}

export function voiceStreamResponse(stream: ReadableStream<VoiceEvent>): Response {
  return sseResponse(stream);
}

/** Mutable accumulator for folding streamed UIMessageChunks into one assistant UIMessage. */
export interface StreamState {
  message: UIMessage<Record<string, unknown>, Record<string, unknown>> | null;
  textIndex: Map<string, number>;
  reasoningIndex: Map<string, number>;
  toolIndex: Map<string, number>;
}

export function createStreamState(): StreamState {
  return { message: null, textIndex: new Map(), reasoningIndex: new Map(), toolIndex: new Map() };
}

/** Apply one streamed chunk to `state`, returning the updated immutable assistant message or null if unchanged. */
export function applyStreamChunk(state: StreamState, chunk: UIMessageChunk): UIMessage<Record<string, unknown>, Record<string, unknown>> | null {
  const ensure = (id?: string) =>
    (state.message ??= { id: id ?? randomUuid(), role: "assistant", parts: [] });
  const replace = (parts: UIMessagePart[], idx: number, part: UIMessagePart) => {
    const next = parts.slice();
    next[idx] = part;
    return next;
  };
  const commit = (next: UIMessage<Record<string, unknown>, Record<string, unknown>>) => ((state.message = next), next);

  switch (chunk.type) {
    case "start": {
      state.textIndex.clear();
      state.reasoningIndex.clear();
      state.toolIndex.clear();
      return commit({
        id: chunk.messageId ?? randomUuid(),
        role: "assistant",
        parts: [],
        ...(chunk.messageMetadata ? { metadata: { ...chunk.messageMetadata } } : {}),
      });
    }
    case "message-metadata": {
      const m = ensure();
      return commit({ ...m, metadata: { ...m.metadata, ...chunk.messageMetadata } });
    }
    case "finish": {
      if (!state.message) return null;
      const m = state.message;
      const parts = m.parts.map((p) => ((p.type === "text" || p.type === "reasoning") && p.state === "streaming" ? { ...p, state: "done" as const } : p));
      return commit({
        ...m,
        parts,
        ...(chunk.messageMetadata ? { metadata: { ...m.metadata, ...chunk.messageMetadata } } : {}),
      });
    }
    case "text-start":
    case "reasoning-start": {
      const kind = chunk.type === "text-start" ? "text" : "reasoning";
      const index = kind === "text" ? state.textIndex : state.reasoningIndex;
      const m = ensure();
      index.set(chunk.id, m.parts.length);
      return commit({ ...m, parts: [...m.parts, { type: kind, text: "", state: "streaming" }] });
    }
    case "text-delta":
    case "reasoning-delta": {
      const kind = chunk.type === "text-delta" ? "text" : "reasoning";
      const index = kind === "text" ? state.textIndex : state.reasoningIndex;
      const m = ensure();
      const idx = index.get(chunk.id);
      if (idx === undefined) {
        index.set(chunk.id, m.parts.length);
        return commit({ ...m, parts: [...m.parts, { type: kind, text: chunk.delta, state: "streaming" }] });
      }
      const prev = m.parts[idx] as TextUIPart | ReasoningUIPart;
      return commit({ ...m, parts: replace(m.parts, idx, { ...prev, text: prev.text + chunk.delta }) });
    }
    case "text-end":
    case "reasoning-end": {
      const index = chunk.type === "text-end" ? state.textIndex : state.reasoningIndex;
      const m = state.message;
      const idx = index.get(chunk.id);
      if (!m || idx === undefined) return null;
      const prev = m.parts[idx] as TextUIPart | ReasoningUIPart;
      return commit({ ...m, parts: replace(m.parts, idx, { ...prev, state: "done" }) });
    }
    case "tool-input-start": {
      const m = ensure();
      state.toolIndex.set(chunk.toolCallId, m.parts.length);
      const part: ToolUIPart = { type: "dynamic-tool", toolCallId: chunk.toolCallId, toolName: chunk.toolName, ...described(chunk), state: "input-streaming", input: undefined };
      return commit({ ...m, parts: [...m.parts, part] });
    }
    case "tool-input-available": {
      const m = ensure();
      const part: ToolUIPart = { type: "dynamic-tool", toolCallId: chunk.toolCallId, toolName: chunk.toolName, ...described(chunk), state: "input-available", input: chunk.input };
      const idx = state.toolIndex.get(chunk.toolCallId);
      if (idx === undefined) {
        state.toolIndex.set(chunk.toolCallId, m.parts.length);
        return commit({ ...m, parts: [...m.parts, part] });
      }
      return commit({ ...m, parts: replace(m.parts, idx, part) });
    }
    case "tool-output-available": {
      const m = state.message;
      const idx = state.toolIndex.get(chunk.toolCallId);
      if (!m || idx === undefined) return null;
      const prev = m.parts[idx] as ToolUIPart;
      return commit({ ...m, parts: replace(m.parts, idx, { ...prev, state: "output-available", output: chunk.output }) });
    }
    case "tool-output-error": {
      const m = state.message;
      const idx = state.toolIndex.get(chunk.toolCallId);
      if (!m || idx === undefined) return null;
      const prev = m.parts[idx] as ToolUIPart;
      return commit({ ...m, parts: replace(m.parts, idx, { ...prev, state: "output-error", errorText: chunk.errorText }) });
    }
    case "error":
      throw new Error(chunk.errorText);
    default: {
      if (!chunk.type.startsWith("data-")) return null;
      const m = ensure();
      const dataPart = { type: chunk.type, data: chunk.data, ...(chunk.id ? { id: chunk.id } : {}) } as UIMessagePart;
      if (chunk.id) {
        const idx = m.parts.findIndex((p) => p.type === chunk.type && "id" in p && p.id === chunk.id);
        if (idx >= 0) return commit({ ...m, parts: replace(m.parts, idx, dataPart) });
      }
      return commit({ ...m, parts: [...m.parts, dataPart] });
    }
  }
}

/** Read JSON SSE `data:` chunks from a response body until EOF, `[DONE]`, or abort, optionally flushing once per network read. */
async function readSseJson<T>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onChunk: (chunk: T) => void,
  onFlush?: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dirty = false;
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  const flush = () => {
    if (!dirty) return;
    dirty = false;
    onFlush?.();
  };
  const dispatch = (block: string) => {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      onChunk(JSON.parse(payload) as T);
      dirty = true;
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop()!;
      for (const event of events) dispatch(event);
      flush();
    }
    buffer += decoder.decode();
    if (buffer.trim()) dispatch(buffer);
    flush();
  } finally {
    try {
      flush();
    } finally {
      signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
  }
}

/** Read JSON SSE `data:` chunks from a response body until EOF, `[DONE]`, or abort. */
export function readSseChunks(body: ReadableStream<Uint8Array>, signal: AbortSignal, onChunk: (chunk: UIMessageChunk) => void, onFlush?: () => void): Promise<void> {
  return readSseJson(body, signal, onChunk, onFlush);
}

/** Read realtime voice SSE events from a response body until EOF, `[DONE]`, or abort. */
export function readVoiceEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal, onEvent: (event: VoiceEvent) => void): Promise<void> {
  return readSseJson(body, signal, onEvent);
}

/** A model offered by a coding agent over ACP, as the model picker lists it. */
export interface ModelInfo {
  id: string;
  name: string;
  label: string;
  levels: Effort[];
  group?: string;
}

/** Permission mode for in-app ACP coding agents. */
export type PermissionMode = "ask" | "auto-edits" | "full-access";

export const DEFAULT_PERMISSION_MODE: PermissionMode = "full-access";

export const isPermissionMode = (v: unknown): v is PermissionMode => v === "ask" || v === "auto-edits" || v === "full-access";

/** User decision on an interactive ACP permission prompt. */
export type PermissionDecision = "allow" | "allow-session" | "deny";

/** Pending ACP tool permission prompt streamed inline in the conversation. */
export interface PermissionRequest {
  id: string;
  toolCallId: string;
  title: string;
  kind: string;
  input?: unknown;
}

/** Resolution of an inline ACP permission prompt. */
export interface PermissionResolution {
  id: string;
  decision: PermissionDecision | "cancelled";
}

/** One thing an agent's question asks, in the order its form has them: a pick among options (several where `multiple`), words, a number, or yes or no. */
export type QuestionField = { key: string; title?: string; description?: string; required?: boolean } & (
  | { kind: "choice"; options: Array<{ value: string; label: string; description?: string }>; multiple?: boolean }
  | { kind: "text" }
  | { kind: "number"; integer?: boolean; min?: number; max?: number }
  | { kind: "yes-no" }
);

/** The person's answer to a question, by field key. */
export type QuestionAnswers = Record<string, string | number | boolean | string[]>;

/** A question an ACP agent asks the person during a turn (an ACP form elicitation), streamed inline in the conversation. */
export interface QuestionRequest {
  id: string;
  toolCallId?: string;
  message: string;
  fields: QuestionField[];
}

/** How a question was settled: answered, skipped by the person, or cancelled with its turn. */
export type QuestionOutcome = { answers: QuestionAnswers } | { skipped: true } | { cancelled: true };

export type QuestionSettled = { id: string } & QuestionOutcome;

/**
 * Who sent a message into a document's chat that no person typed: another
 * document reporting to the one that leads it, the lead briefing one, or
 * the app telling the lead what became of one. The app shows such a
 * message as that document's, with a link that opens it.
 */
export interface Sender {
  /** The document it is from, or about: what its card opens. */
  doc: string;
  /** A document's report, the lead's brief, or the app's word on a document. */
  kind: "report" | "brief" | "notice";
  /** What its card calls the document. */
  name: string;
  /** What the card says beside the name, where there is more to say. */
  about?: string;
}

/**
 * A message another document put into this one's chat, as the chat shows
 * it: who sent it, and its words without what only the receiving agent is
 * told (the bracketed line that says who it is from, what to report back).
 */
export interface Received {
  from: Sender;
  text: string;
}

export type NoticeLevel = "error" | "warning" | "info" | "stopped";

/** Built-in agent events inside a turn. */
interface HarnessData {
  notice: { level: NoticeLevel; text: string };
  /** Transient live-turn status (e.g. post-reply handover checks); empty `text` clears it. */
  status: { text: string };
  /** A queued message the running turn's agent was handed: its words as the agent read them, and who sent it where no person did. */
  queued: { text: string; received?: Received };
  permission: PermissionRequest;
  "permission-resolved": PermissionResolution;
  question: QuestionRequest;
  "question-settled": QuestionSettled;
}

/** A message queued while a turn ran, handed to the running turn or carried into the next. */
export interface QueuedMessage {
  id: string;
  /** What the agent reads. */
  text: string;
  /** When it was queued, epoch ms. */
  at: number;
  /** Sent by another document of the project, not typed by the person: as the chat shows it. */
  received?: Received;
}

/** Queued messages and what is written after them, joined as paragraphs. */
export function queuedText(texts: string[]): string {
  return texts.map((t) => t.trim()).filter(Boolean).join("\n\n");
}

/** Metadata carried alongside a message's parts. */
interface ChatMetadata {
  turn?: string;
  model?: string;
  effort?: string;
  /** Shown in place of the expanded prompt text for app-generated requests; the person's own words alone where the message carries others' (`received`). */
  display?: string;
  /** Messages of other documents' it carries ahead of the person's own words, each shown as that document's. */
  received?: Received[];
  /** What the user had pointed at when they sent this. */
  reference?: string;
  /** System note kept in history, never rendered. */
  note?: boolean;
  /** Message queued while a turn ran and folded into that turn's answer on reload. */
  queued?: boolean;
  /** Timestamp on stored messages; absent while streaming. */
  createdAt?: string | number;
}

export type ChatMessage<Data extends Record<string, unknown> = Record<never, never>> = UIMessage<ChatMetadata, HarnessData & Data>;

/** How a turn ended (`incomplete` means the agent finished with unmet completion checks). */
type TurnStatus = "completed" | "stopped" | "timeout" | "error" | "interrupted" | "incomplete";

/** Why a turn did not complete cleanly: core harness reasons plus any app-specific reason string. */
type TurnReason = "output-limit" | "provider" | "persistence" | (string & {});

/** How a turn came out: its status, why where it did not end well, and what to tell the person of it. */
export interface TurnOutcome {
  status: TurnStatus;
  reason?: TurnReason;
  message?: string;
  details?: string;
}

/** Turn token counts (`inputTokens` includes cache reads/writes; `outputTokens` includes reasoning). */
export type TurnUsage = Usage;

/** ACP agent id for `acp/<agent>/<model>`, or empty otherwise. */
export function builderOfModel(model: string | undefined): string {
  return /^acp\/([^/]+)\//.exec(model ?? "")?.[1] ?? "";
}

/** One of a document's conversations; the first has id `""`. */
export interface ConversationEntry {
  id: string;
  current: boolean;
  startedAt: number;
  /** ACP agent id this conversation is locked to once it has turns. */
  builder?: string;
  asked?: string;
  turns: number;
}

/** A conversation's session with an ACP coding agent. */
export interface AcpState {
  agent?: string;
  session?: string;
  /** When a previous session could not be loaded (epoch ms), so the notice persists on reload. */
  lostAt?: number;
  /** The name its session has the app's server under, where not the app's own: the person's own entry's, which it takes the place of (acp/agents.ts `serverName`). */
  server?: string;
}

/** Extra app-side knowledge of an ACP tool call preserved for session replays. */
export interface AcpCall {
  card?: Record<string, unknown>;
  interrupted?: true;
}

/** One turn on record: model, usage, outcome, and ACP replay metadata. */
export interface TurnRecord {
  turn: string;
  model: string;
  /** Display name of the ACP coding agent that ran the turn (e.g. "Claude Code"). */
  agent?: string;
  /** Document conversation id when started; absent for the first conversation. */
  conversation?: string;
  effort?: string;
  startedAt: number;
  endedAt?: number;
  asked?: string;
  answered?: string;
  /** Original user text when the ACP prompt included opening instructions or attachments; the person's own words alone where the message carried others' (`received`). */
  typed?: string;
  /** Messages of other documents' the turn's message carried, each as the chat shows it. */
  received?: Received[];
  state: "running" | TurnStatus;
  reason?: TurnReason;
  error?: string;
  details?: string;
  usage?: TurnUsage;
  /** Per-model usage breakdown when an ACP turn used multiple models. */
  byModel?: Array<{ model: string; usage: TurnUsage }>;
  /** Follow-ups sent within the turn: messages queued for it, the handover gate's prompts, and the system's notes put into the running prompt (acp/refused.ts); a queued one another document sent with who sent it. */
  sent?: Array<{ kind: "queued" | "gate" | "note"; text: string; received?: Received }>;
  /** Set when a turn ended before the ACP agent received the user message. */
  unsent?: true;
  /** App-side metadata for ACP tool calls, keyed by toolCallId. */
  calls?: Record<string, AcpCall>;
  builds?: number;
  context?: { last: number; peak: number; window?: number };
  limitMs?: number;
  limits?: AgentLimit[];
}

/** Pictures returned by a tool call, stored in conversation media (`media.ts`) by SHA-256 hash. */
export interface Shown {
  pictures: Array<{ hash: string; mediaType: string }>;
  page?: { url: string; title?: string };
}

export type MediaLink = (hash: string, mediaType: string) => string;

/** Conversation route path under `/api/session/<id>/<route>`. */
export const conversationPath = (id: string, route: "conversation" | "stream" | "stop" | "queue" | "messages" | "turns" | "conversations" | "media" | "permission" | "question") => `/api/session/${encodeURIComponent(id)}/${route}`;

/** Realtime voice route path under `/api/session/<id>/voice/<route>`. */
export const voicePath = (id: string, route: "start" | "stream" | "stop") => `/api/session/${encodeURIComponent(id)}/voice/${route}`;

export type VoiceRole = "user" | "assistant";
export type VoiceStatus = "connecting" | "listening" | "thinking" | "speaking" | "closed";

/** Realtime voice event streamed from server to browser over SSE. */
export type VoiceEvent =
  | { type: "status"; status: VoiceStatus; sessionId?: string; threadId?: string; version?: string }
  | { type: "work"; active: boolean; error?: string }
  | { type: "transcript-delta"; role: VoiceRole; delta: string; itemId?: string }
  | { type: "transcript-done"; role: VoiceRole; text: string; itemId?: string }
  | { type: "barge-in"; itemId?: string }
  | { type: "error"; message: string }
  | { type: "closed"; reason?: string };

/** Response from `POST /api/session/<id>/voice/start`. */
export interface VoiceStartResponse {
  ok: true;
  sessionId: string;
  threadId: string;
  sdp: string;
}

/** One utterance line in a live realtime voice transcript. */
export interface VoiceTranscriptLine {
  id: string;
  role: VoiceRole;
  text: string;
  final: boolean;
}

/** Fold one live transcript event into the ordered list of voice utterances. */
export function applyVoiceTranscript(
  lines: VoiceTranscriptLine[],
  event: Extract<VoiceEvent, { type: "transcript-delta" | "transcript-done" }>,
): VoiceTranscriptLine[] {
  const { role, itemId } = event;
  const idx = itemId
    ? lines.findIndex((l) => l.id === itemId)
    : (() => {
        const last = lines.at(-1);
        return last && last.role === role && !last.final ? lines.length - 1 : -1;
      })();

  if (event.type === "transcript-delta") {
    if (idx >= 0) {
      const prev = lines[idx]!;
      return [...lines.slice(0, idx), { ...prev, text: prev.text + event.delta, final: false }, ...lines.slice(idx + 1)];
    }
    return [...lines, { id: itemId ?? randomUuid(), role, text: event.delta, final: false }];
  }

  if (idx >= 0) {
    const prev = lines[idx]!;
    return [...lines.slice(0, idx), { ...prev, text: event.text, final: true }, ...lines.slice(idx + 1)];
  }
  return [...lines, { id: itemId ?? randomUuid(), role, text: event.text, final: true }];
}

/** Media URL for a blob hash in a document's conversation. */
export const mediaLink =
  (id: string): MediaLink =>
  (hash, mediaType) =>
    `${conversationPath(id, "media")}/${hash}?type=${encodeURIComponent(mediaType)}`;

/** Return `output` as `Shown` when it contains validated stored media references. */
export function shownBy(output: unknown): Shown | undefined {
  const raw = (output as Partial<Shown> | null | undefined)?.pictures;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const valid = raw.every(
    (p) => !!p && typeof p === "object" && typeof p.hash === "string" && /^[0-9a-f]{64}$/.test(p.hash) && typeof p.mediaType === "string" && /^image\/[a-z0-9.+-]+$/i.test(p.mediaType),
  );
  return valid ? (output as Shown) : undefined;
}

/** Settings carried with a turn and reused for queued follow-up turns. */
export interface TurnSettings {
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  /** Page origin from the HTTP Origin header, used for links returned by the agent. */
  page?: string;
}

/** Payload sent to `POST /api/chat`. */
export interface ChatBody extends TurnSettings {
  sessionId: string;
  messages: ChatMessage[];
  queued?: string[];
  conversation?: string;
  /** Browser-extracted JPEG keyframes for attached videos, keyed by attachment label (e.g. "[Video #1]"). */
  videoFrames?: Record<string, VideoFrame[]>;
  [field: string]: unknown;
}

/** Coding agent tab and model list for the model picker. */
export interface AgentInfo {
  id: string;
  name: string;
  mark?: Mark;
  about: string;
  models: ModelInfo[];
  problem?: string;
  signIn?: true;
  limits?: AgentLimit[];
  /** Whether this coding agent supports full-duplex live voice conversations. */
  realtimeVoice?: true;
}

/** Inline SVG mark (`viewBox` and inner markup) for an agent. */
export interface Mark {
  viewBox: string;
  body: string;
}

/** One subscription usage window reported by an ACP coding agent. */
export interface AgentLimit {
  id: string;
  label: string;
  used?: number;
  resetsAt?: number;
  state: "ok" | "near" | "reached";
  at: number;
}

/** Read-only status and copyable setup commands for a coding agent. */
export interface AgentSetup {
  id: string;
  name: string;
  mark?: Mark;
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  account?: string;
  tooOld?: string;
  installCmd: string;
  loginCmd: string;
  free?: string;
  /** The person's own ACP agent, not one of the built-in ones. */
  custom?: true;
}

/**
 * Prepare stored thread messages for display: strip internal notes, fold queued
 * user messages into their turn's assistant answer, attach turn metadata by
 * timestamp, and append turn outcome notices.
 */
export function attachTurns<M extends { role: string; parts: unknown[]; metadata?: unknown }>(
  messages: M[],
  turns: ReadonlyArray<{ turn: string; model?: string; effort?: string; startedAt: number; endedAt?: number; notice?: { level: NoticeLevel; text: string } }>,
): M[] {
  const SLACK = 5000;
  const out: M[] = [];
  for (const m of messages) {
    const meta = (m.metadata ?? {}) as { turn?: string; createdAt?: string | number; note?: boolean; queued?: boolean; received?: Received[] };
    if (meta.note) continue;
    const before = out.at(-1);
    if (m.role === "user" && meta.queued && before?.role === "assistant") {
      const received = meta.received?.[0];
      out[out.length - 1] = { ...before, parts: [...before.parts, { type: "data-queued", data: { text: messageText(m as unknown as Parts), ...(received ? { received } : {}) } }] };
      continue;
    }
    let tagged = m;
    if (tagged.role === "assistant" && !meta.turn && meta.createdAt !== undefined) {
      const at = new Date(meta.createdAt).getTime();
      const within = (slack: number) => turns.find((t) => at >= t.startedAt - slack && at <= (t.endedAt ?? Date.now()) + slack);
      const owner = within(0) ?? within(SLACK);
      if (owner) tagged = { ...tagged, metadata: { ...(tagged.metadata as object), turn: owner.turn, ...(owner.model ? { model: owner.model } : {}), ...(owner.effort ? { effort: owner.effort } : {}) } };
    }
    const last = out.at(-1);
    const turn = (x: M | undefined) => (x?.metadata as { turn?: string } | undefined)?.turn;
    if (last && tagged.role === "assistant" && last.role === "assistant" && turn(tagged) && turn(tagged) === turn(last)) out[out.length - 1] = { ...last, parts: [...last.parts, ...tagged.parts] };
    else out.push(tagged);
  }
  const last = (is: (x: M) => boolean): number => {
    for (let i = out.length - 1; i >= 0; i--) if (is(out[i])) return i;
    return -1;
  };
  const of = (x: M) => (x.metadata as { turn?: string; createdAt?: string | number } | undefined) ?? {};
  for (const t of turns) {
    if (!t.notice) continue;
    const said = { type: "data-notice", data: t.notice };
    const answer = last((x) => x.role === "assistant" && of(x).turn === t.turn);
    if (answer >= 0) out[answer] = { ...out[answer], parts: [...out[answer].parts, said] };
    else {
      const ended = t.endedAt ?? Date.now();
      const after = last((x) => new Date(of(x).createdAt ?? 0).getTime() <= ended);
      out.splice(after + 1, 0, { id: `ended-${t.turn}`, role: "assistant", parts: [said], metadata: { turn: t.turn, createdAt: new Date(ended).toISOString(), ...(t.model ? { model: t.model } : {}), ...(t.effort ? { effort: t.effort } : {}) } } as unknown as M);
    }
  }
  return out;
}

type Parts = { parts: ReadonlyArray<{ type: string }> };

export type AttachmentKind = "image" | "video" | "file";

/** "[Image #2]": the name of the `n`th attachment of its kind in a message. */
export function attachmentLabel(kind: AttachmentKind, n: number): string {
  return `[${kind[0].toUpperCase()}${kind.slice(1)} #${n}]`;
}

/** An attachment's name in a message's words, as `attachmentLabel` writes it. */
const NAMED = String.raw`\[(Image|Video|File) #(\d+)\]`;
const LABEL = new RegExp(`^${NAMED}$`);
const FRAME_LABEL = /^\[Video #\d+ — frame \d+\/\d+ at [\d.]+s\]$/;
const kindOf = (mediaType: string): AttachmentKind => (mediaType.startsWith("video/") ? "video" : mediaType.startsWith("image/") ? "image" : "file");
const mediaTypeOf = (dataUrl: string) => /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? "image/png";

/** A JPEG keyframe extracted from an attached video. */
export interface VideoFrame {
  timeSec: number;
  dataUrl: string;
}

/** A picture or clip attached to a message: its data URL, its name, and optional video metadata/keyframes. */
export interface Attached {
  url: string;
  label: string;
  name?: string;
  frames?: VideoFrame[];
}

/** The parts of a user message: the text, then each attachment as its name and the file. */
export function userParts(text: string, files: Attached[]) {
  return [
    { type: "text" as const, text },
    ...files.flatMap((f) => [
      { type: "text" as const, text: f.label },
      { type: "file" as const, mediaType: mediaTypeOf(f.url), url: f.url, ...(f.name ? { filename: f.name } : {}) },
    ]),
  ];
}

type Part = { type: string; text?: string; url?: string; mediaType?: string; filename?: string };

/** Whether `text` is an attachment's name (or video frame label) and nothing else. */
export const namesAttachment = (text: string): boolean => LABEL.test(text) || FRAME_LABEL.test(text);

/** Whether part `i` is the name of the file after it rather than words of the message. */
export function isLabel(parts: ReadonlyArray<{ type: string }>, i: number): boolean {
  const p = parts[i] as Part | undefined;
  return p?.type === "text" && namesAttachment(p.text ?? "") && parts[i + 1]?.type === "file";
}

/** The name the message gives the file at part `i`, if it gives one. */
export function labelOf(parts: ReadonlyArray<{ type: string }>, i: number): string | undefined {
  return isLabel(parts, i - 1) ? (parts[i - 1] as Part).text : undefined;
}

/** The words of a request without attachment labels. */
export function withoutLabels(text: string): string {
  return text.replace(new RegExp(`${NAMED} ?`, "g"), "").trim();
}

/** Concatenated text parts of a message, excluding attachment label parts. */
export function messageText(message: Parts): string {
  return message.parts
    .filter((p, i): p is { type: "text"; text: string } => p.type === "text" && !isLabel(message.parts, i))
    .map((p) => p.text)
    .join("");
}

/** Attached pictures and clips of a message, each paired with its label and optional video frames. */
export function messageFiles(message: Parts, videoFrames?: Readonly<Record<string, VideoFrame[]>>): Attached[] {
  const used: Record<AttachmentKind, number> = { image: 0, video: 0, file: 0 };
  return message.parts.flatMap((p, i) => {
    if (p.type !== "file") return [];
    const part = p as Part;
    const url = part.url ?? "";
    const kind = kindOf(part.mediaType ?? mediaTypeOf(url));
    const label = labelOf(message.parts, i);
    const match = label ? LABEL.exec(label) : null;
    const n = match ? Number(match[2]) : used[kind] + 1;
    used[kind] = Math.max(used[kind], n);
    const resolvedLabel = label ?? attachmentLabel(kind, n);
    const frames = videoFrames?.[resolvedLabel];
    return [
      {
        url,
        label: resolvedLabel,
        ...(part.filename ? { name: part.filename } : {}),
        ...(frames?.length ? { frames } : {}),
      },
    ];
  });
}

/** How voice input stands on the machine the server runs on, and the model it would use, as the composer's mic is told it. */
export type SpeechState = { model: string } & (
  | { state: "unsupported"; why: string }
  | { state: "absent"; bytes: number }
  | { state: "fetching"; got: number; of: number }
  | { state: "failed"; error: string }
  | { state: "ready" }
);

/** The longest dictation taken, seconds: ten minutes of 16 kHz float samples is 38 MB. */
export const MOST_SPEECH_SECONDS = 600;

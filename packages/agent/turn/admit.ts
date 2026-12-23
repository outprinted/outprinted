import { perProcess } from "@platform/shared/process.ts";
import { json } from "@platform/shared/response.ts";
import { acpModelId, agentName as acpAgentName } from "../acp/session";
import { type Blobs, keepMediaNow } from "../media";
import { builderOfModel, type ChatBody, type ChatMessage, isPermissionMode, mediaLink, messageFiles, messageText, type NoticeLevel, queuedText, type Received, streamResponse, type TurnSettings, type UIMessage, type VideoFrame } from "../protocol";
import { type Bookkeeping, runningTurn } from "./bookkeeping";
import { type ChatDoc, conversationBuilder } from "./conversations";
import { follow, liveTurn, openTurn } from "./live";
import { outcomeNotice, type OutcomeWords } from "./outcome";
import { abandonOnAbort } from "./run";
import { titleFromRequest } from "./title";
import type { TurnInput, TurnResult } from "./types";

const MAX_TURNS = 4;
const slots = perProcess("turnSlots", () => ({ taken: 0 }));
const admitting = perProcess("turnsAdmitted", () => new Map<string, { stop: AbortController; settled: Promise<void> }>());

export async function stopAdmission(doc: string): Promise<boolean> {
  const under = admitting.get(doc);
  if (!under) return false;
  under.stop.abort();
  await under.settled;
  return true;
}

const stoppedBefore = () => json({ error: "Stopped before the turn started: nothing was done.", stopped: true }, 409);

export function notGoingOn(doc: ChatDoc, written: unknown, noun = "document"): Response | undefined {
  const now = doc.conversation ?? "";
  if (typeof written !== "string" || written === now) return undefined;
  return json({ error: `Not sent: another tab changed this ${noun}'s conversation while you wrote. Your message is back in the box.`, conversation: now }, 409);
}

export const turnsRunning = () => slots.taken;
export const turnPending = (id: string) => admitting.has(id) || !!liveTurn(id);

function claimTurn(cap: number): (() => void) | Response {
  if (cap > 0 && slots.taken >= cap) return json({ error: `too many turns at once (${cap}); try again in a moment` }, 429, { "retry-after": "5" });
  slots.taken++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slots.taken = Math.max(0, slots.taken - 1);
  };
}

export const settingsOf = ({ model, effort, permissionMode, page }: TurnSettings): TurnSettings => ({ model, effort, permissionMode, page });
const readVideoFrames = (map: unknown): Record<string, VideoFrame[]> | undefined => {
  if (!map || typeof map !== "object" || Array.isArray(map)) return undefined;
  const entries = Object.entries(map as Record<string, unknown>).flatMap(([label, list]) => {
    if (!Array.isArray(list)) return [];
    const valid = list.filter((f): f is VideoFrame => !!f && typeof f === "object" && typeof (f as VideoFrame).timeSec === "number" && Number.isFinite((f as VideoFrame).timeSec) && typeof (f as VideoFrame).dataUrl === "string" && (f as VideoFrame).dataUrl.startsWith("data:image/"));
    return valid.length ? [[label, valid.slice(0, 8)] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
};

export function admission<D extends ChatDoc>(h: {
  book: Bookkeeping<D>;
  open: (id: string) => Promise<D>;
  inUse: <T>(doc: D, fn: () => Promise<T>) => Promise<T>;
  blobs: Blobs;
  words: OutcomeWords;
  prepare: (doc: D, body: ChatBody, context: { words: string; first?: ChatMessage }) => Promise<{ text: string; request?: string; resumes?: boolean } | Response>;
  messages: (id: string) => Promise<UIMessage[]>;
  runTurn: (input: TurnInput<D>) => Promise<TurnResult>;
  noun?: string;
  blocked?: (id: string) => Response | undefined;
}) {
  const { book, open, inUse } = h;

  /** Start a turn on `body`'s message; `received`, when the app forwards another document's message, never from a request's body, says who sent it. */
  async function send(body: ChatBody, { received = [] }: { received?: Received[] } = {}): Promise<Response> {
    return start(body, received);
  }

  async function start(body: ChatBody, sent: Received[] = []): Promise<Response> {
    const claimed = claimTurn(MAX_TURNS);
    if (claimed instanceof Response) return claimed;
    const slot: () => void = claimed;
    let started = false;
    try {
      return await admit();
    } finally {
      if (!started) slot();
    }

    async function admit(): Promise<Response> {
      const { sessionId, messages } = body;
      if (typeof sessionId !== "string" || !sessionId || !Array.isArray(messages)) return json({ error: "sessionId and messages are required" }, 400);
      const blocked = h.blocked?.(sessionId);
      if (blocked) return blocked;
      const another = turnPending(sessionId);
      let settle = () => {};
      const mine = { stop: new AbortController(), settled: new Promise<void>((done) => (settle = done)) };
      if (!another) admitting.set(sessionId, mine);
      try {
        const doc = await open(sessionId);
        return await inUse(doc, async () => {
          const running = runningTurn(doc);
          if (another || running || liveTurn(sessionId)) return json({ error: `A turn started at ${new Date(running?.startedAt ?? Date.now()).toLocaleTimeString()} is still running on this document. Wait for it, or stop it.`, running: true }, 409);
          if (mine.stop.signal.aborted) return stoppedBefore();
          const gone = notGoingOn(doc, body.conversation, h.noun);
          if (gone) return gone;
          const requestedModel = typeof body.model === "string" && body.model.includes("/") ? body.model : doc.model;
          if (acpModelId(requestedModel) === undefined) {
            return json({ error: "Choose an installed coding agent first: set one up in Settings → Coding agents, then pick its model beside the message box." }, 400);
          }
          const locked = conversationBuilder(doc);
          const requested = builderOfModel(requestedModel);
          if (locked && requested !== locked) {
            return json({ error: `This conversation is on ${acpAgentName(locked)}. Start a new conversation to switch to ${acpAgentName(requested)}.` }, 409);
          }
          return await admitted(doc, sessionId, requestedModel!, mine.stop.signal);
        });
      } finally {
        if (admitting.get(sessionId) === mine) admitting.delete(sessionId);
        settle();
      }
    }

    function linked(message: ChatMessage, id: string): ChatMessage {
      const link = mediaLink(id);
      const parts = message.parts.map((p) => {
        const kept = p.type === "file" ? keepMediaNow(h.blobs, id, p.url) : null;
        return kept ? { ...p, url: link(kept.hash, kept.mediaType) } : p;
      });
      return { ...message, parts };
    }

    async function admitted(doc: D, sessionId: string, model: string, stop: AbortSignal): Promise<Response> {
      const { messages, effort, permissionMode, videoFrames, page } = body;
      const asked = [...messages].reverse().find((m) => m.role === "user");
      // Avoid opening an uncached ACP session during admission when the first request is already known.
      const recordedFirst = doc.turns.find((t) => !t.unsent && t.asked)?.asked;
      let first: ChatMessage | undefined;
      if (recordedFirst) {
        first = { id: "first", role: "user", parts: [{ type: "text", text: recordedFirst }] };
      } else if (!doc.acp?.session) {
        first = asked;
      } else {
        const thread = await abandonOnAbort(h.messages(sessionId), stop).catch((e: unknown) => (stop.aborted ? [] : Promise.reject(e)));
        if (stop.aborted) return stoppedBefore();
        first = (thread.find((m) => m.role === "user") as ChatMessage | undefined) ?? asked;
      }
      const words = asked ? messageText(asked) : "";
      const prepared = await h.prepare(doc, body, { words, ...(first ? { first } : {}) });
      if (prepared instanceof Response) return prepared;
      if (stop.aborted) return stoppedBefore();
      const { text } = prepared;
      const taken = Array.isArray(body.queued) ? book.unqueue(doc, body.queued.filter((id) => typeof id === "string")) : [];
      // Who sent what the message carries is the app's word, from the queue it kept: a page's message says only what the person wrote.
      const received = [...sent, ...taken.flatMap((q) => (q.received ? [q.received] : []))];
      const shown = asked && { ...asked, metadata: { ...asked.metadata, received: received.length ? received : undefined } };

      const turn = crypto.randomUUID();
      const live = openTurn(sessionId, turn, shown && linked(shown, sessionId));
      const reader = follow(sessionId)!;
      const notice = (level: NoticeLevel, said: string) => live.write({ type: "data-notice", data: { level, text: said } });
      started = true;
      void (async () => {
        try {
          live.write({ type: "start", messageMetadata: { turn, model, effort } });
          const result = await inUse(doc, () =>
            h.runTurn({
              doc,
              turn,
              text,
              files: asked ? messageFiles(asked, readVideoFrames(videoFrames)) : [],
              display: asked?.metadata?.display ?? (text !== words ? words : undefined),
              ...(received.length ? { received } : {}),
              firstRequest: prepared.request,
              ...(prepared.resumes ? { resumes: true } : {}),
              model,
              effort,
              // None named, as on a turn the app starts itself: the document's own, never the widest.
              ...(isPermissionMode(permissionMode) ? { permissionMode } : {}),
              ...(typeof page === "string" ? { page } : {}),
              stop: live.signal,
              onChunk: (chunk) => live.write(chunk),
            }),
          );
          const named = !doc.title && prepared.request ? titleFromRequest(prepared.request) : null;
          if (named && !doc.title) book.setTitle(doc, named);
          const said = outcomeNotice(h.words, result.outcome, { timeoutMs: result.timeoutMs });
          if (said) notice(said.level, said.text);
          live.write({ type: "finish", messageMetadata: { turn, model: result.model, effort } });
        } catch (err) {
          live.write({ type: "error", errorText: err instanceof Error ? err.message : String(err) });
        } finally {
          live.end();
          slot();
          if (!live.signal.aborted) void sendQueued(doc.id, settingsOf(body));
        }
      })();

      return streamResponse(reader);
    }
  }

  async function sendQueued(id: string, settings: TurnSettings): Promise<void> {
    const doc = await open(id).catch(() => undefined);
    const queued = doc?.queued ?? [];
    if (!doc || !queued.length || runningTurn(doc) || liveTurn(id)) return;
    // The person's own words are what the chat shows as theirs; the others' messages show as their senders' (`received`).
    const own = queued.filter((q) => !q.received).map((q) => q.text);
    const r = await start(
      {
        ...settings,
        sessionId: id,
        queued: queued.map((q) => q.id),
        messages: [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: queuedText(queued.map((q) => q.text)) }], ...(own.length < queued.length ? { metadata: { display: queuedText(own) } } : {}) }],
      },
    );
    if (r.ok) void r.body?.cancel();
  }

  return { send, sendQueued };
}

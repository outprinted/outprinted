import { json } from "@platform/shared/response.ts";
import { contextWindow, shortName } from "./models/effort";
import { priced, type Spent } from "./models/price";
import {
  attachTurns,
  type ChatBody,
  type PermissionDecision,
  isPermissionMode,
  streamResponse,
  type TurnSettings,
  type TurnUsage,
  type UIMessage,
  type VoiceEvent,
  type VoiceStartResponse,
  voiceStreamResponse,
} from "./protocol";
import { type admission, notGoingOn, settingsOf, stopAdmission, turnsRunning } from "./turn/admit";
import { type Bookkeeping, runningTurn } from "./turn/bookkeeping";
import { type ChatDoc, conversationBuilder, conversationsOf, openConversation, startConversation, turnsNow } from "./turn/conversations";
import { follow, liveTurn, stopTurn } from "./turn/live";
import { type OutcomeWords, recordNotice } from "./turn/outcome";

const pageOrigin = (request: Request) => {
  const origin = request.headers.get("origin");
  return origin && /^https?:\/\/[^/\s]+$/i.test(origin) ? origin : undefined;
};

interface VoiceHandlers<D> {
  inUse: (docId: string) => boolean;
  start: (doc: D, opts: TurnSettings & { sdp: string }) => Promise<VoiceStartResponse>;
  stream: (docId: string, sessionId?: string, signal?: AbortSignal) => ReadableStream<VoiceEvent> | null;
  stop: (docId: string, reason?: string, sessionId?: string) => Promise<boolean>;
}

const voiceFailure = (err: unknown): Response => {
  const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
  const message = err instanceof Error ? err.message : String(err);
  return json({ ok: false, error: message }, status);
};

export function conversationRoutes<D extends ChatDoc>(h: {
  book: Bookkeeping<D>;
  open: (id: string) => Promise<D>;
  exists: (id: string) => Promise<boolean>;
  validId: RegExp;
  words: OutcomeWords;
  messages: (id: string) => Promise<UIMessage[]>;
  media: (id: string, hash: string) => Promise<Uint8Array | null>;
  admission: ReturnType<typeof admission<D>>;
  rest: (doc: D) => void;
  resolvePermission: (docId: string, id: string, decision: PermissionDecision) => boolean;
  answerQuestion: (docId: string, id: string, said: { answers: unknown } | { skipped: true }) => { ok: true } | { missing: true } | { refused: string };
  noun?: string;
  voice: VoiceHandlers<D>;
}) {
  const { book, open: getDoc, exists: documentExists } = h;

  return {
    chat: {
      POST: async (request: Request) => {
        let body: ChatBody;
        try {
          body = (await request.json()) as ChatBody;
        } catch {
          return json({ error: "invalid JSON" }, 400);
        }
        const page = pageOrigin(request);
        return h.admission.send({ ...body, page });
      },
    },

    busy: {
      GET: () => json({ turns: turnsRunning() }),
    },

    conversation: {
      GET: async (_request: Request, id: string) => {
        const doc = await getDoc(id);
        return json({ model: doc.model ?? null, effort: doc.effort ?? null, queued: doc.queued ?? [], builder: conversationBuilder(doc) ?? null });
      },
    },

    queue: {
      POST: async (request: Request, id: string) => {
        if (!(await documentExists(id))) return json({ error: "no such document" }, 404);
        const body = (await request.json().catch(() => null)) as (TurnSettings & { text?: unknown; turn?: unknown; conversation?: unknown }) | null;
        const text = typeof body?.text === "string" ? body.text.trim() : "";
        if (!body || !text) return json({ error: "text is required" }, 400);
        const doc = await getDoc(id);
        const gone = notGoingOn(doc, body.conversation, h.noun);
        if (gone) return gone;
        const queued = book.queueMessage(doc, text);
        const missed = typeof body.turn === "string" && !liveTurn(doc.id) ? book.turnRecords(doc).find((t) => t.turn === body.turn) : undefined;
        if (missed && missed.state !== "running" && missed.state !== "stopped") {
          void h.admission.sendQueued(doc.id, settingsOf({ ...body, page: pageOrigin(request) }));
        }
        return json({ ok: true, queued });
      },
      DELETE: async (request: Request, id: string) => {
        if (!(await documentExists(id))) return json({ error: "no such document" }, 404);
        const message = new URL(request.url).searchParams.get("message") ?? "";
        const [removed] = book.unqueue(await getDoc(id), [message]);
        return removed ? json({ ok: true, removed }) : json({ error: "That message is no longer queued: the model has it." }, 409);
      },
    },

    stream: {
      GET: (_request: Request, id: string) => {
        const reader = follow(id);
        return reader ? streamResponse(reader) : new Response(null, { status: 204 });
      },
    },

    stop: {
      POST: async (_request: Request, id: string) => {
        const admitted = await stopAdmission(id);
        const ran = await stopTurn(id);
        if (!admitted && !ran) {
          if (await documentExists(id)) {
            const doc = await getDoc(id);
            const stuck = doc.turns.find((t) => t.state === "running");
            if (stuck) {
              book.finishTurn(doc, stuck.turn, { state: "stopped" });
              return json({ ok: true, stopped: "turn", queued: doc.queued ?? [] });
            }
          }
          return json({ error: "no turn is running on this document" }, 404);
        }
        const queued = (await documentExists(id)) ? ((await getDoc(id)).queued ?? []) : [];
        return json({ ok: true, stopped: ran ? "turn" : "admission", queued });
      },
    },

    messages: {
      GET: async (_request: Request, id: string) => {
        if (h.voice.inUse(id)) return new Response(null, { status: 409 });
        const ui = await h.messages(id);
        const doc = await getDoc(id);
        book.turnRecords(doc);
        const turns = turnsNow(doc);
        const live = liveTurn(id);
        const since = live && turns.find((t) => t.turn === live.turn)?.startedAt;
        const kept = since ? ui.filter((m) => new Date((m.metadata as { createdAt?: string | number } | undefined)?.createdAt ?? 0).getTime() < since) : ui;
        const ended = turns.map((t) => ({ ...t, notice: recordNotice(h.words, t) }));
        const attached = attachTurns(kept, ended);
        book.fillGists(doc, attached);
        const messages = [...attached, ...(since && live.asked ? [live.asked] : [])];
        return json({ messages, conversation: doc.conversation ?? "" });
      },
    },

    media: {
      GET: async (request: Request, id: string, hash: string) => {
        if (!h.validId.test(id)) return json({ error: "no such document" }, 404);
        const bytes = await h.media(id, hash);
        if (!bytes) return json({ error: "no such picture in this conversation" }, 404);
        const asked = new URL(request.url).searchParams.get("type") ?? "";
        const shown = /^(image\/(png|jpeg|gif|webp)|video\/[\w.+-]+)$/.test(asked);
        const headers: Record<string, string> = {
          "content-type": shown ? asked : "application/octet-stream",
          "content-disposition": shown ? "inline" : "attachment",
          "content-security-policy": "default-src 'none'",
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=31536000, immutable",
          "accept-ranges": "bytes",
        };
        const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
        if (!range || (!range[1] && !range[2])) return new Response(bytes as BodyInit, { headers: { ...headers, "content-length": String(bytes.length) } });
        const start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
        if (start > end || start >= bytes.length) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${bytes.length}` } });
        return new Response(bytes.subarray(start, end + 1) as BodyInit, {
          status: 206,
          headers: { ...headers, "content-range": `bytes ${start}-${end}/${bytes.length}`, "content-length": String(end - start + 1) },
        });
      },
    },

    turns: {
      GET: async (_request: Request, id: string) => {
        const doc = await getDoc(id);
        return json({
          turns: book.turnRecords(doc).map((t) => {
            const ran: Spent[] = t.byModel ?? (t.usage ? [{ model: t.model, usage: t.usage }] : []);
            const spent = (u: TurnUsage) => u.inputTokens + u.outputTokens;
            const main = ran.length ? ran.reduce((a, r) => (spent(r.usage) > spent(a.usage) ? r : a)).model : t.model;
            const window = t.context?.window ?? contextWindow(main);
            return { ...t, name: shortName(main), window, price: priced(ran) };
          }),
        });
      },
    },

    permission: {
      POST: async (request: Request, id: string) => {
        const body = (await request.json().catch(() => null)) as { id?: unknown; decision?: unknown } | null;
        const permId = typeof body?.id === "string" ? body.id : "";
        const decision = body?.decision;
        if (!permId || (decision !== "allow" && decision !== "allow-session" && decision !== "deny")) {
          return json({ ok: false, error: 'id and decision ("allow" | "allow-session" | "deny") are required' }, 400);
        }
        return h.resolvePermission(id, permId, decision) ? json({ ok: true }) : json({ ok: false, error: "no such pending permission request" }, 404);
      },
    },

    question: {
      POST: async (request: Request, id: string) => {
        const body = (await request.json().catch(() => null)) as { id?: unknown; answers?: unknown; skip?: unknown } | null;
        const questionId = typeof body?.id === "string" ? body.id : "";
        if (!questionId || (body?.skip !== true && body?.answers === undefined)) return json({ ok: false, error: "id and answers (or skip: true) are required" }, 400);
        const got = h.answerQuestion(id, questionId, body.skip === true ? { skipped: true } : { answers: body.answers });
        if ("missing" in got) return json({ ok: false, error: "no such question waiting for an answer" }, 404);
        return "refused" in got ? json({ ok: false, error: got.refused }, 400) : json({ ok: true });
      },
    },

    conversations: {
      GET: async (_request: Request, id: string) => {
        const doc = await getDoc(id);
        return json({ conversations: conversationsOf(doc) });
      },
      POST: async (request: Request, id: string) => {
        if (!(await documentExists(id))) return json({ ok: false, error: "no such document" }, 404);
        const body = (await request.json().catch(() => ({}))) as { do?: unknown; id?: unknown };
        if (body.do !== "new" && !(body.do === "open" && typeof body.id === "string")) return json({ ok: false, error: 'say what to do: { "do": "new" }, or { "do": "open", "id": … }' }, 400);
        const doc = await getDoc(id);
        const running = runningTurn(doc);
        if (running) return json({ ok: false, error: `The agent is working on this document: a turn started at ${new Date(running.startedAt).toLocaleTimeString()} is changing this document; wait for it, or stop it.` }, 409);
        if (h.voice.inUse(id)) return json({ ok: false, error: "End live voice mode before switching conversations." }, 409);
        const left = { ...doc };
        const changed = body.do === "new" ? startConversation(doc) : openConversation(doc, body.id as string);
        if (changed) h.rest(left);
        if (body.do === "open" && !changed && body.id !== (doc.conversation ?? "")) return json({ ok: false, error: "no such conversation of this document" }, 404);
        if (changed) await book.saveConversations(doc);
        return json({ ok: true, conversations: conversationsOf(doc), model: doc.model, effort: doc.effort, builder: conversationBuilder(doc) });
      },
    },

    voiceStart: {
      POST: async (request: Request, id: string) => {
        if (!(await documentExists(id))) return json({ ok: false, error: "no such document" }, 404);
        const body = (await request.json().catch(() => null)) as { sdp?: unknown; model?: unknown; effort?: unknown; permissionMode?: unknown; conversation?: unknown } | null;
        if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "invalid JSON" }, 400);
        const doc = await getDoc(id);
        const gone = notGoingOn(doc, body.conversation, h.noun);
        if (gone) return gone;
        const sdp = body.sdp;
        if (typeof sdp !== "string" || sdp.length > 64 * 1024 || !sdp.startsWith("v=0") || !/^m=audio /m.test(sdp)) {
          return json({ ok: false, error: "A WebRTC audio offer is required to start voice mode." }, 400);
        }
        const model = typeof body.model === "string" && body.model ? body.model : undefined;
        const effort = typeof body.effort === "string" && body.effort ? body.effort : undefined;
        const permissionMode = isPermissionMode(body.permissionMode) ? body.permissionMode : undefined;
        try {
          return json(await h.voice.start(doc, { sdp, model, effort, permissionMode, page: pageOrigin(request) }));
        } catch (err) {
          return voiceFailure(err);
        }
      },
    },

    voiceStream: {
      GET: (request: Request, id: string) => {
        const sessionId = new URL(request.url).searchParams.get("voice") ?? undefined;
        const stream = h.voice.stream(id, sessionId, request.signal);
        return stream ? voiceStreamResponse(stream) : new Response(null, { status: 204 });
      },
    },

    voiceStop: {
      POST: async (request: Request, id: string) => {
        const body = (await request.json().catch(() => ({}))) as { sessionId?: unknown } | null;
        const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
        const stopped = await h.voice.stop(id, "stopped", sessionId);
        return json({ ok: true, stopped });
      },
    },
  };
}

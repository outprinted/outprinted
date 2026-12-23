import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyStreamChunk,
  type Attached,
  type ChatMessage,
  type ChatStatus,
  type ConversationEntry,
  conversationPath,
  createStreamState,
  type Effort,
  type QueuedMessage,
  readSseChunks,
  type Received,
  type TurnRecord,
  userParts,
} from "@platform/agent/protocol.ts";
import { randomUuid } from "@platform/shared/uuid.ts";
import { answered, sendJson } from "@platform/ui/fetch.ts";
import { type Catalog, catalogModels } from "./ModelPicker";

type Message = ChatMessage<Record<string, unknown>>;

interface SendOptions {
  display?: string;
  reference?: string;
  queued?: string[];
  /** The queued messages it carries that other documents sent, shown as theirs while it is sent; the server says so again from its queue. */
  received?: Received[];
  /** What the person wrote for it, apart from the queued messages it carries (`queued`): all that goes onto the queue, after them, where a turn started elsewhere first. */
  written?: string;
  body?: Record<string, unknown>;
}

/**
 * Browser state for a document's conversation: model/effort selection, SSE turn
 * streaming, live-stream resume across reloads/tabs, stopping, queuing, and
 * switching between a document's conversations.
 */
export function useConversation<M extends Message, T extends TurnRecord>(
  sessionId: string | null,
  opts: {
    catalog: Catalog | null;
    saved: { model?: string; effort?: string };
    queued: QueuedMessage[];
    turns: { list: T[]; refetch: () => void };
    extraBody: () => Record<string, unknown>;
    words: { stopped: string };
    stored: string;
  },
) {
  const { catalog, saved, turns } = opts;

  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const chosen = useRef({ model: false, effort: false });
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const remembered = (key: string) => {
      try {
        return localStorage.getItem(`${opts.stored}.${key}`);
      } catch {
        return null;
      }
    };
    const m = q.get("model");
    if (m?.includes("/")) chosen.current.model = true;
    const pickedModel = m ?? remembered("model");
    if (pickedModel?.includes("/")) setModel(pickedModel);
    const e = q.get("effort");
    if (e) chosen.current.effort = true;
    const pickedEffort = e ?? remembered("effort");
    if (pickedEffort) setEffort(pickedEffort);
  }, []);

  const remember = (key: "model" | "effort", value: string) => {
    try {
      localStorage.setItem(`${opts.stored}.${key}`, value);
    } catch {
      // Storage blocked; still used for this session.
    }
    const url = new URL(window.location.href);
    url.searchParams.set(key, value);
    window.history.replaceState(window.history.state, "", url.toString());
  };
  const chooseModel = (next: string) => {
    chosen.current.model = true;
    setModel(next);
    remember("model", next);
  };
  const chooseEffort = (next: Effort) => {
    chosen.current.effort = true;
    setEffort(next);
    remember("effort", next);
  };
  // Reopen on the document's saved model unless overridden locally or via URL.
  useEffect(() => {
    if (saved.model && !chosen.current.model) setModel(saved.model);
    if (saved.effort && !chosen.current.effort) setEffort(saved.effort);
  }, [saved.model, saved.effort]);

  const answering = model || catalog?.default || "";
  const answerer = catalogModels(catalog).find((m) => m.id === answering);
  const levels = answerer?.levels ?? [];
  const effortShown = levels.find((l) => l === effort) ?? levels.find((l) => l === catalog?.effort) ?? levels.at(-1);

  const live = useRef({ sessionId, model, answering, effort: effortShown, extraBody: opts.extraBody });
  live.current = { sessionId, model, answering, effort: effortShown, extraBody: opts.extraBody };
  const settings = () => {
    const l = live.current;
    return { model: l.answering || undefined, effort: l.effort, ...l.extraBody() };
  };
  const writtenIn = () => (shownConversation.current !== null ? { conversation: shownConversation.current } : {});

  const [messages, setMessages] = useState<M[]>([]);
  const [status, setStatus] = useState<ChatStatus>("ready");
  const [error, setError] = useState<Error | undefined>(undefined);
  const [sendTick, setSendTick] = useState(0);
  const activeStream = useRef<{ run: number; controller: AbortController } | null>(null);
  const runSeq = useRef(0);
  const chooseModelRef = useRef(chooseModel);
  chooseModelRef.current = chooseModel;

  const clearError = useCallback(() => {
    setError(undefined);
    setStatus((s) => (s === "error" ? "ready" : s));
  }, []);

  const stopReading = useCallback(async () => {
    const cur = activeStream.current;
    activeStream.current = null;
    cur?.controller.abort();
    setStatus((s) => (s === "submitted" || s === "streaming" ? "ready" : s));
  }, []);

  useEffect(
    () => () => {
      activeStream.current?.controller.abort();
      activeStream.current = null;
    },
    [],
  );

  const consumeResponse = useCallback(async (run: number, controller: AbortController, res: Response) => {
    if (controller.signal.aborted || activeStream.current?.run !== run) return;
    if (res.status === 204 || !res.body) {
      activeStream.current = null;
      setError(undefined);
      setStatus("ready");
      return;
    }
    if (!res.ok) {
      const responseBody = await res.text().catch(() => "");
      if (controller.signal.aborted || activeStream.current?.run !== run) return;
      activeStream.current = null;
      const err = Object.assign(new Error(responseBody || res.statusText || `HTTP ${res.status}`), { statusCode: res.status, responseBody });
      setError(err);
      setStatus("error");
      return;
    }
    setError(undefined);
    setStatus("streaming");
    const streamState = createStreamState();
    let pendingMessage: M | null = null;
    const flushPending = () => {
      if (!pendingMessage || controller.signal.aborted || activeStream.current?.run !== run) return;
      const msg = pendingMessage;
      pendingMessage = null;
      setMessages((prev) => {
        const lastIdx = prev.length - 1;
        if (lastIdx >= 0 && prev[lastIdx]!.id === msg.id) {
          const next = prev.slice();
          next[lastIdx] = msg;
          return next;
        }
        const idx = prev.findIndex((x) => x.id === msg.id);
        return idx >= 0 ? [...prev.slice(0, idx), msg, ...prev.slice(idx + 1)] : [...prev, msg];
      });
    };
    await readSseChunks(
      res.body,
      controller.signal,
      (chunk) => {
        if (controller.signal.aborted || activeStream.current?.run !== run) return;
        const updated = applyStreamChunk(streamState, chunk);
        if (!updated) return;
        const msg = updated as unknown as M;
        if (pendingMessage && pendingMessage.id !== msg.id) flushPending();
        pendingMessage = msg;
      },
      flushPending,
    );
    if (controller.signal.aborted || activeStream.current?.run !== run) return;
    activeStream.current = null;
    setStatus("ready");
    const answered = (streamState.message?.metadata as { model?: string } | undefined)?.model;
    if (answered && answered !== live.current.model) chooseModelRef.current(answered);
  }, []);

  const sendMessage = useCallback(
    async (userMessage: M, extra: Record<string, unknown>) => {
      activeStream.current?.controller.abort();
      const controller = new AbortController();
      const run = ++runSeq.current;
      activeStream.current = { run, controller };
      setMessages((m) => [...m, userMessage]);
      setError(undefined);
      setStatus("submitted");
      try {
        const res = await sendJson("/api/chat", { ...extra, sessionId: live.current.sessionId, ...settings(), ...writtenIn(), messages: [userMessage] }, { signal: controller.signal });
        setSendTick((n) => n + 1);
        await consumeResponse(run, controller, res);
      } catch (err) {
        if (controller.signal.aborted || activeStream.current?.run !== run) return;
        activeStream.current = null;
        setError(err instanceof Error ? err : new Error(String(err)));
        setStatus("error");
        setSendTick((n) => n + 1);
      }
    },
    [consumeResponse],
  );

  const resumeStream = useCallback(async () => {
    const id = live.current.sessionId;
    if (!id) return;
    activeStream.current?.controller.abort();
    const controller = new AbortController();
    const run = ++runSeq.current;
    activeStream.current = { run, controller };
    try {
      const res = await fetch(conversationPath(id, "stream"), { signal: controller.signal });
      await consumeResponse(run, controller, res);
    } catch (err) {
      if (controller.signal.aborted || activeStream.current?.run !== run) return;
      activeStream.current = null;
      setError(err instanceof Error ? err : new Error(String(err)));
      setStatus("error");
    }
  }, [consumeResponse]);

  /** Pending pre-send work (a file upload) that Stop can cancel. */
  const pending = useRef<{ done: Promise<unknown>; stop: () => void } | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const messagesRef = useRef<M[]>([]);
  messagesRef.current = messages;
  const [conversations, setConversations] = useState<ConversationEntry[]>([]);
  const shownConversation = useRef<string | null>(null);

  const restore = useCallback((stored: Stored<M> | null) => {
    if (!stored) return;
    setMessages(stored.messages);
    shownConversation.current = stored.conversation;
  }, []);

  /** Guard against stale rereads overwriting a message sent in the meantime. */
  const sends = useRef(0);
  const reread = useCallback(async () => {
    if (!sessionId) return;
    const before = sends.current;
    const stored = await storedMessages<M>(sessionId);
    if (sends.current === before) restore(stored);
  }, [sessionId, restore]);

  const listConversations = useCallback(async () => {
    if (!sessionId) return;
    const r = await answered<{ conversations?: ConversationEntry[] }>(fetch(conversationPath(sessionId, "conversations")), {});
    if (!Array.isArray(r.conversations)) return;
    setConversations(r.conversations);
    const now = r.conversations.find((c) => c.current)?.id;
    if (now !== undefined && shownConversation.current !== null && now !== shownConversation.current) {
      shownConversation.current = now;
      await reread();
    }
  }, [sessionId, reread]);

  const restored = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionId) {
      restored.current = null;
      shownConversation.current = null;
      followed.current = null;
      activeStream.current?.controller.abort();
      activeStream.current = null;
      setMessages([]);
      setConversations([]);
      setError(undefined);
      setStatus("ready");
      return;
    }
    if (restored.current === sessionId) return;
    restored.current = sessionId;
    void storedMessages<M>(sessionId).then((stored) => {
      if (restored.current !== sessionId || !stored) return;
      if (stored.messages.length) restore(stored);
      else shownConversation.current = stored.conversation;
    });
    void listConversations();
  }, [sessionId, restore, listConversations]);

  const notice = useCallback(
    (text: string, level: "error" | "info" = "error") => setMessages((m) => [...m, { id: randomUuid(), role: "assistant", parts: [{ type: "data-notice", data: { level, text } }] } as unknown as M]),
    [],
  );

  const changeConversation = async (to: { do: "new" } | { do: "open"; id: string }): Promise<boolean> => {
    if (!sessionId) return false;
    const r = await answered<{ ok: boolean; error?: string; conversations?: ConversationEntry[]; model?: string; effort?: string }>(sendJson(conversationPath(sessionId, "conversations"), to), { ok: false });
    if (!r.ok) {
      notice(r.error ?? "The conversation could not be changed: the server did not answer.");
      return false;
    }
    if (r.conversations) setConversations(r.conversations);
    const now = r.conversations?.find((c) => c.current)?.id;
    if (now !== undefined) shownConversation.current = now;
    if (to.do === "open" && r.model) (chosen.current.model = true), setModel(r.model);
    if (to.do === "open" && r.effort) (chosen.current.effort = true), setEffort(r.effort);
    await reread();
    turns.refetch();
    return true;
  };

  const stopAsked = useRef<Promise<Stopped> | null>(null);
  const statusNow = useRef(status);
  statusNow.current = status;

  /** Stop the in-flight turn (or cancel pre-send work), waiting briefly for final SSE chunks. */
  const stop = (): Promise<Stopped> => {
    if (pending.current) {
      pending.current.stop();
      return Promise.resolve({ ended: true });
    }
    stopAsked.current ??= (async (): Promise<Stopped> => {
      setStopping(true);
      try {
        const answer = sessionId
          ? await fetch(conversationPath(sessionId, "stop"), { method: "POST" })
              .then(async (r) => ({ status: r.status, said: (await r.json().catch(() => ({}))) as { stopped?: "turn" | "admission"; queued?: QueuedMessage[] } }))
              .catch(() => null)
          : null;
        if (!answer || (answer.status !== 200 && answer.status !== 404)) {
          notice("Stop did not reach the server, so the turn may still be running: press Stop again.");
          return { ended: false, failed: true };
        }
        for (let waited = 0; waited < STREAM_END_MS && (statusNow.current === "submitted" || statusNow.current === "streaming"); waited += 50) await new Promise((soon) => setTimeout(soon, 50));
        await stopReading();
        if (answer.status === 404) return { ended: false, failed: false };
        if (answer.said.stopped === "turn")
          setMessages((m) => {
            const last = m[m.length - 1];
            if (last?.role !== "assistant" || last.parts.some((p) => p.type === "data-notice" && (p.data as { level?: string }).level === "stopped")) return m;
            return [...m.slice(0, -1), { ...last, parts: [...last.parts, { type: "data-notice" as const, data: { level: "stopped" as const, text: opts.words.stopped } }] } as unknown as M];
          });
        return { ended: true, ...(answer.said.queued ? { queued: answer.said.queued } : {}) };
      } finally {
        stopAsked.current = null;
        setStopping(false);
      }
    })();
    return stopAsked.current;
  };

  const running = turns.list.find((t) => t.state === "running");
  // Network/stream drops produce TypeError ("Load failed" in Safari); reconnect rather than surfacing a turn error.
  const lost = status === "error" && error instanceof TypeError && (!!running || turns.list.some((t) => t.turn === messages.at(-1)?.metadata?.turn));
  const phase = turnPhase({ status, preparing, stopping, lost, other: !!running && running.turn !== messages.at(-1)?.metadata?.turn });
  const busy = phase === "preparing" || phase === "sending" || phase === "streaming" || phase === "stopping";
  const elsewhere = !!running && (phase === "following" || phase === "lost");
  const followed = useRef<string | null>(null);
  const [follows, setFollows] = useState(0);
  useEffect(() => {
    const follow = async () => {
      restore(await storedMessages<M>(sessionId!));
      await resumeStream();
      turns.refetch();
      setFollows((n) => n + 1);
    };
    if (elsewhere && running && followed.current !== running.turn) {
      followed.current = running.turn;
      void follow();
      return;
    }
    if (!lost) return;
    const again = setTimeout(() => void follow(), 3000);
    return () => clearTimeout(again);
  }, [elsewhere, lost, follows, running?.turn, sessionId, restore, resumeStream]);

  const runningNow = useRef<string | null>(null);
  const onEvent = (ev: { running?: string | null }) => {
    const was = runningNow.current;
    runningNow.current = ev.running ?? null;
    if (was !== runningNow.current || ev.running) turns.refetch();
    if (!ev.running) void listConversations();
    if (busy || !was || ev.running || messagesRef.current.at(-1)?.metadata?.turn === was) return;
    void storedMessages<M>(sessionId!).then(restore);
  };

  const send = async (text: string, files: Attached[], o: SendOptions = {}, ready?: (stop: AbortSignal) => Promise<SendOptions>): Promise<boolean> => {
    if (!sessionId) return false;
    sends.current++;
    const id = randomUuid();
    const message = (x: SendOptions) => ({ id, role: "user", parts: userParts(text, files), metadata: { display: x.display, reference: x.reference, ...(x.received?.length ? { received: x.received } : {}) } }) as unknown as M;
    const go = (x: SendOptions) => {
      const went = new Promise<boolean>((settle) => (admitted.current = { id, settle }));
      written.current = { id, ...(x.written !== undefined ? { text: x.written } : {}) };
      void sendMessage(message(x), { ...x.body, queued: x.queued });
      return went;
    };
    if (!ready) return go(o);
    const halt = new AbortController();
    const stopped = new Promise<"stopped">((taken) => halt.signal.addEventListener("abort", () => taken("stopped"), { once: true }));
    let settle = () => {};
    pending.current = { done: new Promise<void>((settled) => (settle = settled)), stop: () => halt.abort() };
    setPreparing(true);
    setMessages((m) => [...m, message(o)]);
    const got = await Promise.race([ready(halt.signal), stopped]).catch(() => "stopped" as const);
    pending.current = null;
    setPreparing(false);
    setMessages((m) => m.filter((x) => x.id !== id));
    const went = got === "stopped" ? Promise.resolve(false) : go({ ...o, ...got });
    settle();
    return went;
  };

  /** Settles `send()` once the server admits or rejects the message; 409 stopped/conversation takes it back into the box. */
  const admitted = useRef<{ id: string; settle: (went: boolean) => void } | null>(null);
  useEffect(() => {
    const sent = admitted.current;
    if (!sent || status === "submitted") return;
    admitted.current = null;
    const refused = error as { statusCode?: number; responseBody?: string } | undefined;
    const switched = refused?.statusCode === 409 && /"conversation":/.test(refused.responseBody ?? "");
    if (refused?.statusCode !== 409 || (!switched && !/"stopped":true/.test(refused.responseBody ?? ""))) return sent.settle(true);
    clearError();
    setMessages((m) => m.filter((x) => x.id !== sent.id));
    sent.settle(false);
    if (switched) void refusedElsewhere(refused.responseBody);
  }, [status, error, sendTick, clearError]);

  const refusedElsewhere = async (said: string | undefined) => {
    if (!sessionId) return;
    const why = (() => {
      try {
        return (JSON.parse(said ?? "") as { error?: string }).error;
      } catch {
        return undefined;
      }
    })();
    restore(await storedMessages<M>(sessionId));
    void listConversations();
    notice(why ?? "Not sent: another tab changed this conversation.", "info");
  };

  /** What the person wrote for the message sent last (SendOptions `written`), by its id. */
  const written = useRef<{ id: string; text?: string } | null>(null);

  // If a text-only send races with a turn started elsewhere (409 running), move it onto the queue: what the person wrote
  // for it alone, as the queued messages it carried are on the queue still, the server having let none of them go.
  useEffect(() => {
    const refused = error as { statusCode?: number; responseBody?: string } | undefined;
    if (refused?.statusCode !== 409 || !/"running":true/.test(refused.responseBody ?? "")) return;
    const last = messagesRef.current.at(-1);
    if (last?.role !== "user") return;
    const parts = last.parts as Array<{ type: string; text?: string }>;
    if (parts.some((p) => p.type !== "text")) return;
    const own = written.current?.id === last.id ? written.current.text : undefined;
    const text = own ?? parts.map((p) => p.text ?? "").join("\n");
    clearError();
    setMessages((m) => m.filter((x) => x.id !== last.id));
    void queue(text);
  }, [error, clearError]);

  const queue = async (text: string): Promise<boolean> => {
    if (!text || !sessionId) return false;
    const r = await answered<{ ok: boolean; error?: string; conversation?: string }>(sendJson(conversationPath(sessionId, "queue"), { text, turn: messagesRef.current.at(-1)?.metadata?.turn, ...settings(), ...writtenIn() }), { ok: false });
    if (!r.ok && typeof r.conversation === "string") void refusedElsewhere(JSON.stringify({ error: r.error }));
    else if (!r.ok) notice(`Could not queue that: ${r.error ?? "the server did not answer"}`);
    return r.ok;
  };

  const unqueue = async (id: string): Promise<string | undefined> => {
    if (!sessionId) return undefined;
    const r = await answered<{ removed?: QueuedMessage }>(fetch(`${conversationPath(sessionId, "queue")}?message=${encodeURIComponent(id)}`, { method: "DELETE" }), {});
    return r.removed?.text;
  };

  const queuedNow = useRef(opts.queued);
  queuedNow.current = opts.queued;
  const interrupt = async (): Promise<QueuedMessage[]> => {
    await pending.current?.done;
    const stopped = await stop();
    return (stopped.ended && stopped.queued) || queuedNow.current;
  };

  return {
    model,
    answering,
    chooseModel,
    effort: effortShown,
    chooseEffort,
    levels,
    messages,
    conversations,
    listConversations,
    newConversation: () => changeConversation({ do: "new" }),
    openConversation: (id: string) => changeConversation({ do: "open", id }),
    shown: phase === "preparing" ? ("submitted" as const) : phase === "lost" ? ("ready" as const) : status,
    error,
    busy,
    stopping,
    running,
    lost,
    elsewhere,
    send,
    stop,
    interrupt,
    notice,
    queue,
    unqueue,
    refresh: reread,
    onEvent,
  };
}

const STREAM_END_MS = 2000;

type Stopped = { ended: true; queued?: QueuedMessage[] } | { ended: false; failed: boolean };

type TurnPhase = "idle" | "preparing" | "sending" | "streaming" | "stopping" | "following" | "lost";

function turnPhase(s: { status: ChatStatus; preparing: boolean; stopping: boolean; lost: boolean; other: boolean }): TurnPhase {
  if (s.stopping) return "stopping";
  if (s.preparing) return "preparing";
  if (s.status === "submitted") return "sending";
  if (s.status === "streaming") return "streaming";
  if (s.lost) return "lost";
  if (s.other) return "following";
  return "idle";
}

interface Stored<M> {
  messages: M[];
  conversation: string;
}

async function storedMessages<M extends Message>(sessionId: string): Promise<Stored<M> | null> {
  const r = await answered<{ messages?: M[]; conversation?: string } | null>(fetch(conversationPath(sessionId, "messages")), null);
  return r && Array.isArray(r.messages) ? { messages: r.messages.filter((m) => Array.isArray(m?.parts)), conversation: typeof r.conversation === "string" ? r.conversation : "" } : null;
}

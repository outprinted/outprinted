import { randomUUID } from "node:crypto";
import { perProcess } from "@platform/shared/process.ts";
import { builderOfModel, messageText, type QueuedMessage, type Received, type TurnRecord, withoutLabels } from "../protocol";
import type { ChatDoc } from "./conversations";

const GIST_MAX = 300;
const ANSWER_READ = 10 * GIST_MAX;

function gist(text: string | undefined): string | undefined {
  const one = text && withoutLabels(text).replace(/\s+/g, " ");
  if (!one) return undefined;
  return one.length > GIST_MAX ? `${one.slice(0, GIST_MAX).replace(/\s+\S*$/, "")}…` : one;
}

const answerGist = (markdown: string | undefined): string | undefined => {
  const code: string[] = [];
  return gist(
    markdown
      ?.slice(0, ANSWER_READ)
      .replace(/(`+)(.+?)\1/g, (_, _ticks: string, inner: string) => `\u0000${code.push(inner.trim()) - 1}\u0000`)
      .replace(/!?\[([^\]]*)\]\([^)\s]*\)?/g, "$1")
      .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
      .replace(/(\*\*|__|~~|\*)(?=\S)(.+?)(?<=\S)\1/g, "$2")
      .replace(/(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/g, "$1")
      .replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*$/gm, (_, heading: string) => (/[.:!?]$/.test(heading) ? heading : `${heading}:`))
      .replace(/^[ \t]*(?:>|[-*+]|\d+[.)])[ \t]+/gm, "")
      .replace(/\u0000(\d+)\u0000/g, (_, i: string) => code[Number(i)]),
  );
};

const keptAsMarkdown = (answered: string | undefined) => !!answered && /\]\(|<https?:\/\/|^\s*#{1,6}\s/.test(answered);

const live = perProcess("liveTurns", () => new Map<string, string>());
const listeners = perProcess("turnListeners", () => new Set<(id: string, running: boolean) => void>());

export function onTurn(fn: (id: string, running: boolean) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function announce(id: string, running: boolean) {
  for (const fn of listeners) {
    try {
      fn(id, running);
    } catch {
      // A listener's failure is its own.
    }
  }
}

export function runningTurn<R extends TurnRecord>(doc: { turns: R[] }): R | undefined {
  return doc.turns.find((t) => t.state === "running" && live.has(t.turn));
}

export function turnRunsOn(id: string): boolean {
  return [...live.values()].includes(id);
}

export function bookkeeping<D extends ChatDoc>(save: (doc: D) => Promise<void>) {
  const write = (doc: D) => {
    const written = save(doc);
    written.catch((e) => console.error(`[agent] the turns of document ${doc.id} were not written down: ${e instanceof Error ? e.message : e}`));
    return written;
  };
  const setQueue = (doc: D, queued: QueuedMessage[]) => {
    doc.queued = queued.length ? queued : undefined;
    void write(doc);
  };
  return {
    startTurn(doc: D, turn: string, model: string, more: Pick<TurnRecord, "effort" | "asked" | "received"> = {}): TurnRecord {
      const { effort, received } = more;
      // A message of others' alone is asked in their words: the person wrote none.
      const asked = gist(more.asked) ?? gist(received?.map((r) => r.text).join(" "));
      doc.builder ||= builderOfModel(model) || undefined;
      const record: TurnRecord = { turn, model, ...(doc.conversation ? { conversation: doc.conversation } : {}), ...(effort ? { effort } : {}), ...(asked ? { asked } : {}), ...(received?.length ? { received } : {}), startedAt: Date.now(), state: "running" };
      live.set(turn, doc.id);
      doc.turns.push(record);
      void write(doc);
      announce(doc.id, true);
      return record;
    },

    recordProgress(doc: D, turn: string, patch: Pick<TurnRecord, "usage" | "context" | "limits">) {
      const record = doc.turns.find((t) => t.turn === turn);
      if (!record || record.state !== "running") return;
      Object.assign(record, patch);
      void write(doc);
    },

    finishTurn(doc: D, turn: string, patch: Partial<Omit<TurnRecord, "turn" | "startedAt">>) {
      live.delete(turn);
      const record = doc.turns.find((t) => t.turn === turn);
      if (!record) return;
      const { answered, ...rest } = patch;
      const said = answerGist(answered);
      Object.assign(record, rest, said ? { answered: said } : {}, { endedAt: Date.now() });
      if (record.state === "running") record.state = "completed";
      void write(doc);
      announce(doc.id, false);
    },

    fillGists(doc: D, messages: ReadonlyArray<{ role: string; parts: unknown[]; metadata?: unknown }>) {
      const turnOf = (m: { metadata?: unknown }) => (m.metadata as { turn?: string } | undefined)?.turn;
      let given = false;
      for (const t of doc.turns) {
        if (t.state === "running") continue;
        if (keptAsMarkdown(t.answered)) {
          t.answered = answerGist(t.answered);
          given = true;
        }
        if (t.asked && t.answered) continue;
        const first = messages.findIndex((m) => m.role === "assistant" && turnOf(m) === t.turn);
        if (first < 0) continue;
        const before = messages[first - 1];
        const asked = !t.asked && before?.role === "user" ? gist((before.metadata as { display?: string } | undefined)?.display ?? messageText(before as Parameters<typeof messageText>[0])) : undefined;
        const answer = [...messages].reverse().find((m) => m.role === "assistant" && turnOf(m) === t.turn)!;
        const answered = !t.answered ? answerGist([...(answer.parts as Array<{ type: string; text?: string }>)].reverse().find((p) => p.type === "text" && p.text?.trim())?.text) : undefined;
        if (asked) t.asked = asked;
        if (answered) t.answered = answered;
        given ||= !!(asked || answered);
      }
      if (given) void write(doc);
    },

    turnRecords(doc: D): D["turns"] {
      let changed = false;
      for (const t of doc.turns) {
        if (t.state === "running" && !live.has(t.turn)) {
          t.state = "interrupted";
          t.error ??= "The server stopped before this turn finished.";
          changed = true;
        }
      }
      if (changed) void write(doc);
      return doc.turns;
    },

    setTitle(doc: D, title: string) {
      doc.title = title;
      void write(doc);
    },

    saveConversations(doc: D): Promise<void> {
      return write(doc);
    },

    queueMessage(doc: D, text: string, received?: Received): QueuedMessage {
      const queued = { id: randomUUID(), text, at: Date.now(), ...(received ? { received } : {}) };
      setQueue(doc, [...(doc.queued ?? []), queued]);
      return queued;
    },

    unqueue(doc: D, ids: readonly string[]): QueuedMessage[] {
      const taken = (doc.queued ?? []).filter((q) => ids.includes(q.id));
      if (taken.length) setQueue(doc, doc.queued!.filter((q) => !ids.includes(q.id)));
      return taken;
    },
  };
}

export type Bookkeeping<D extends ChatDoc = ChatDoc> = ReturnType<typeof bookkeeping<D>>;

import { perProcess } from "@platform/shared/process.ts";
import type { UIMessage, UIMessageChunk } from "../protocol";

/**
 * The turn running on each document, as the page reads it: its Stop, the
 * question it answers, and its stream so far.
 *
 * A turn does not belong to the request that started it. It runs to its end
 * or its deadline whether or not anyone is reading, and every tab — the one
 * that sent the message, one opened on another machine, the same tab after a
 * reload — reads it through `follow`: the chunks so far, then the rest as they
 * come. Closing a tab stops only that tab's reading; Stop is a request of its
 * own (`stopTurn`), from any tab, answered once the turn has ended.
 *
 * Kept in memory for the length of the turn and dropped when it ends; the
 * conversation after that is read back from the coding agent's session, and a turn
 * cut off by a restart is on the document's record as interrupted.
 */

type Chunk = UIMessageChunk;

interface LiveTurn {
  turn: string;
  /** The user message the turn answers, until the thread has it. */
  asked?: UIMessage;
  stop: AbortController;
  /** Settled once the turn has ended (`end`): what Stop waits for. */
  ended: Promise<void>;
  chunks: Chunk[];
  readers: Set<ReadableStreamDefaultController<Chunk>>;
}

/** Kept per process (@platform/shared/process.ts), so Stop reaches a turn opened before a Vite HMR reload. */
const live = perProcess("turnStreams", () => new Map<string, LiveTurn>());

export interface TurnStream {
  /** The turn's Stop: aborted by `stopTurn`, from any tab. */
  signal: AbortSignal;
  write(chunk: Chunk): void;
  /** The turn has ended: every reader's stream closes, and the document has no live turn. */
  end(): void;
}

/** Open a document's live turn; there is at most one, which the chat route has already made sure of. */
export function openTurn(doc: string, turn: string, asked?: UIMessage): TurnStream {
  let ended = () => {};
  const t: LiveTurn = { turn, ...(asked ? { asked } : {}), stop: new AbortController(), ended: new Promise((resolve) => (ended = resolve)), chunks: [], readers: new Set() };
  live.set(doc, t);
  return {
    signal: t.stop.signal,
    write(chunk) {
      keepChunk(t.chunks, chunk);
      for (const r of t.readers) send(t, r, chunk);
    },
    end() {
      if (live.get(doc) === t) live.delete(doc);
      for (const r of t.readers) close(r);
      t.readers.clear();
      ended();
    },
  };
}

/**
 * The live turn's stream from its start, then as it goes on; null when the
 * document has none. Canceling it — a closed tab — stops only this reader.
 */
export function follow(doc: string): ReadableStream<Chunk> | null {
  const t = live.get(doc);
  if (!t) return null;
  let reader: ReadableStreamDefaultController<Chunk>;
  return new ReadableStream<Chunk>({
    start(controller) {
      reader = controller;
      for (const c of t.chunks) controller.enqueue(c);
      t.readers.add(controller);
    },
    cancel() {
      t.readers.delete(reader);
    },
  });
}

/**
 * Stop the document's live turn: true once it has ended, so a message sent
 * right after is not refused as a second turn; false at once when none runs.
 * What it built stays.
 */
export async function stopTurn(doc: string): Promise<boolean> {
  const t = live.get(doc);
  if (!t) return false;
  t.stop.abort();
  await t.ended;
  return true;
}

/** The document's live turn: its id and the message it answers. */
export function liveTurn(doc: string): { turn: string; asked?: UIMessage } | undefined {
  const t = live.get(doc);
  return t && { turn: t.turn, ...(t.asked ? { asked: t.asked } : {}) };
}

function send(t: LiveTurn, r: ReadableStreamDefaultController<Chunk>, chunk: Chunk) {
  try {
    r.enqueue(chunk);
  } catch {
    // Closed underneath us: that reader is gone.
    t.readers.delete(r);
  }
}

function close(r: ReadableStreamDefaultController<Chunk>) {
  try {
    r.close();
  } catch {
    // Already closed.
  }
}

/**
 * Keep a chunk for later readers. A run of deltas to one text or reasoning
 * part is kept as one chunk, and transient `data-status` updates replace their
 * previous entry by `id`, so late readers see the current state compactly.
 * @public the benchmark keeps its transcripts so.
 */
export function keepChunk(chunks: Chunk[], chunk: Chunk) {
  if (chunk.type === "data-status" && chunk.id) {
    const idx = chunks.findIndex((c) => c.type === "data-status" && c.id === chunk.id);
    if (idx >= 0) {
      chunks[idx] = chunk;
      return;
    }
  }
  const last = chunks.at(-1);
  if (last && (chunk.type === "text-delta" || chunk.type === "reasoning-delta") && last.type === chunk.type && last.id === chunk.id) {
    chunks[chunks.length - 1] = { ...last, delta: last.delta + chunk.delta };
    return;
  }
  chunks.push(chunk);
}

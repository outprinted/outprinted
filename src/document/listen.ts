import { onStop } from "@platform/shared/process.ts";
import { driver } from "./driver";
import { changeLine, onChange, onStateMoved, stateOf } from "./session";

/**
 * Local SSE listener for `/api/session/<id>/events`: sends the initial event
 * on open, streams document changes and document state moves, emits periodic
 * keepalive pings, and closes cleanly on server stop (`onStop`).
 */

/** Interval between server keepalive pings, ms (client treats 60 s of silence as lost). */
const HEARTBEAT_MS = 25_000;

export interface Peer {
  send(message: string): void;
  ping?(): void;
  close(): void;
}

/** Attach an event stream `peer` for document `id`, sending `first` and streaming changes. */
export function listen(id: string, first: string, peer: Peer): { close(): void } {
  const send = (line: string) => {
    try {
      peer.send(line);
    } catch {
      // Closed by the page.
    }
  };
  send(first);
  const unChange = onChange(id, (change) => send(changeLine(change)));
  // Each document's last state said, so a write that moves nothing of it says nothing.
  const said = new Map<string, string | undefined>();
  const tellState = (doc: string) => {
    const state = stateOf(doc);
    if (said.has(doc) && said.get(doc) === state) return;
    said.set(doc, state);
    send(JSON.stringify({ doc: { id: doc, state: state ?? null } }));
  };
  const unHeld = driver().listen((doc) => tellState(doc));
  const unMoved = onStateMoved((doc) => tellState(doc));
  const unStop = onStop(() => peer.close());
  const beat = peer.ping
    ? setInterval(() => {
        try {
          peer.ping!();
        } catch {
          // Closed by the page.
        }
      }, HEARTBEAT_MS)
    : undefined;
  beat?.unref?.();
  let closed = false;
  return {
    close() {
      if (closed) return;
      closed = true;
      if (beat) clearInterval(beat);
      unChange();
      unHeld();
      unMoved();
      unStop();
    },
  };
}

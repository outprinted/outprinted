import { useEffect, useRef, useState } from "react";
import type { DocumentView, DocState } from "../../shared/types";

/** What the document hook fetched for the build on screen alongside the view. */
export interface Shown<S = unknown> {
  build: string;
  of: S;
}

/** Fetches the build's stage payload (e.g. CAD mesh) alongside a document view. */
export type FetchShown<S = unknown> = (sessionId: string, view: DocumentView) => Promise<S | undefined>;

/**
 * The page's one copy of the document: the view (types.ts DocumentView,
 * with what its kind adds) and what is on screen of its builds, which the
 * stage draws (src/ui/cad/stage.tsx). It learns of every change the
 * same way, whoever made it — this page's panel, its own agent's turn,
 * Claude Code over MCP, another tab: the document's socket
 * (routes/api/session/$id/events.ts) sends each change with the document's
 * write count, and a count other than the one this copy has means a
 * refresh. What the stage draws a build with (stage.tsx `fetchMesh`: the
 * mesh, by the name its build's mesh is kept under, which the browser
 * keeps for good, so a build seen before, an Undo's, is not downloaded
 * again) is fetched only when the build changed, with the view that names
 * it, and both are taken together. The page's first read, opening the
 * document, is answered from what is kept with it, wherever the request
 * arrives, and is started, with the stage's fetch, as soon as the router
 * knows the address, before the workbench is drawn, where the frames around
 * the page let it (`readAhead`).
 *
 * One EventSource stream (document/listen.ts). A connection can die without
 * closing — a laptop asleep, a network changed — so the server sends a `ping`
 * event every 25 s, and the page treats a stream that has said nothing for
 * `SILENT_FOR` as lost. A lost stream is said in the app bar ("Reconnecting")
 * and opened again, after a wait that grows with each failure (`RETRY`).
 *
 * A page out of sight holds nothing open but for what it waits on: what it
 * is told is seen when it is shown again, but for its tab's title, and a
 * socket opened then brings all of it in. So a page hidden for `HIDDEN_FOR`
 * closes its socket, unless something of the person's is at work
 * (`atWork`: a turn or a build running on one of their documents, whose end
 * the tab's title says, src/ui/state/states.ts), and opens it again when it
 * is shown; the socket's first message is the document as it stands
 * (events.ts), which brings in whatever changed meanwhile as any change is
 * brought in, and the document lists are read again for what they missed. A socket closed on purpose is no connection lost, and the app bar
 * does not say "Reconnecting" for it. The minute is for the tab opened
 * beside it: the server hands a page with no document open that asks for
 * one, as it does once the person does something there that needs one
 * (src/routes/index.tsx `useOpened`), the person's untouched one that no
 * page holds the socket of (session.ts `emptyDocument`), and a new tab
 * hides the one it was opened from.
 *
 * Where people sign in, the id a page was opened with may be no document of
 * the person's: deleted, never made, or somebody else's, which the server
 * answers alike. The page is told (`missing`) and stops asking. So is a page
 * whose document is removed while it has it open, from another tab: its
 * socket tells it, and it reads the document again; where that socket was
 * let go meanwhile, the one it opens again is refused, and the read that
 * asks why says so (`stillThere`).
 */

/** How long a hidden page keeps its stream before it lets it go. */
const HIDDEN_FOR = 60_000;
/** How often the page checks whether the stream has gone silent. */
const CHECK_EVERY = 25_000;
/** How long a stream may say nothing, server pings included, before it is taken for lost. */
const SILENT_FOR = 60_000;
/** The wait before a lost socket is opened again, doubled with each failure in a row, up to `RETRY.most`. */
const RETRY = { first: 1_000, most: 15_000 };

/** Where one of the person's documents stands, as their socket tells it moved (document/listen.ts): none, nothing to say. */
export interface StateMoved {
  id: string;
  state: DocState | null;
}

/** One change event: the document's write count, and the turn running on it. */
export interface DocumentEvent {
  rev: number;
  running: string | null;
}

/**
 * At most one load in flight. A request made while one runs asks for one more
 * after it, however many are made, so answers arrive in order and the last
 * one is of the latest state. A load that fails is dropped; the next event or
 * reconnection asks again.
 */
export function oneAtATime(load: () => Promise<void>): () => void {
  let running = false;
  let again = false;
  return function request() {
    if (running) {
      again = true;
      return;
    }
    running = true;
    void (async () => {
      do {
        again = false;
        await load().catch(() => undefined);
      } while (again);
      running = false;
    })();
  };
}

/**
 * The document as the page holds it, from /api/session/$id/document. `have`
 * is the build the page holds, "" for a document with nothing built:
 * undefined for its first read, which starts no work on the server and is
 * answered from what is kept with the document (document.ts). Null when the
 * person has no such document (404).
 */
async function fetchView(sessionId: string, have?: string): Promise<DocumentView | null> {
  const res = await fetch(`/api/session/${sessionId}/document${have === undefined ? "" : `?have=${encodeURIComponent(have)}`}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the document answered ${res.status}`);
  return ((await res.json()) as { view: DocumentView }).view;
}

/** A first read started before the workbench is drawn: the view, and what the stage that draws it fetched of its build, with that fetch. */
interface ReadAhead {
  read: Promise<{ view: DocumentView | null; fetchShown?: FetchShown; of?: unknown }>;
  at: number;
}
const ahead = new Map<string, ReadAhead>();
/** How long a read ahead waits for the workbench to take it: one older is of a document as it was, and read again. */
const AHEAD_FOR = 10_000;
const waiting = (a: ReadAhead | undefined): a is ReadAhead => !!a && Date.now() - a.at < AHEAD_FOR;

/**
 * The page's first read of a document, started as soon as the address names
 * it, before anything around the page has answered (src/routes/index.tsx):
 * the view and its stage fetch (CAD mesh), claimed by `useDocument`.
 */
export function readAhead(sessionId: string, stageOf: (view: DocumentView) => Promise<FetchShown | undefined>): void {
  if (waiting(ahead.get(sessionId))) return;
  const read = fetchView(sessionId).then(async (view) => {
    if (!view?.build) return { view };
    const fetchShown = await stageOf(view);
    return { view, fetchShown, of: fetchShown ? await fetchShown(sessionId, view) : undefined };
  });
  read.catch(() => undefined);
  ahead.set(sessionId, { read, at: Date.now() });
}

/** The read ahead of a document, while it is fresh and no workbench has shown it. */
function aheadOf(sessionId: string): ReadAhead["read"] | undefined {
  const a = ahead.get(sessionId);
  return waiting(a) ? a.read : undefined;
}

/** Close an EventSource without firing reconnect handlers. */
function release(es: EventSource) {
  es.onopen = null;
  es.onmessage = null;
  es.onerror = null;
  es.close();
}

/**
 * The document open in the page, and what its stage draws the build on
 * screen with (`fetchShown`, the stage's `fetch`, fixed for the hook's
 * life as the workbench's stage is). `onEvent` hears every change event,
 * `onTurns` a turn starting or ending on any document; the latest ones
 * passed are called.
 */
export function useDocument<S>(sessionId: string | null, fetchShown: FetchShown<S> | undefined, onEvent?: (ev: DocumentEvent) => void, onState?: (moved?: StateMoved) => void, atWork?: () => boolean): { view: DocumentView | null; shown: Shown<S> | null; offline: boolean; missing: boolean } {
  const [view, setView] = useState<DocumentView | null>(null);
  const [shown, setShown] = useState<Shown<S> | null>(null);
  const [offline, setOffline] = useState(false);
  const [missing, setMissing] = useState(false);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  const atWorkRef = useRef(atWork);
  atWorkRef.current = atWork;

  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    let rev: number | undefined;
    /** The write count the socket last told: the document as it stood then, which a load under way when it was told may already bring. */
    let told: number | undefined;
    /** The build this copy holds, "" for the document with nothing built; undefined until the first read, which says nothing of it (fetchView). */
    let have: string | undefined;
    /** The stream while the page holds one: none while it is out of sight, or once there is no document to follow. */
    let stream: EventSource | null = null;
    let gone = false;
    /** The stream has been open before: an opening after it is a return, after a drop or a spell hidden. */
    let opened = false;
    /** When the stream last said anything, and the failures in a row since it last opened. */
    let heard = 0;
    let failures = 0;
    let reopen: ReturnType<typeof setTimeout> | undefined;
    let checking: ReturnType<typeof setInterval> | undefined;

    const open = () => {
      clearTimeout(reopen);
      const es = new EventSource(`/api/session/${sessionId}/events`);
      stream = es;
      let up = false;
      es.onopen = () => {
        up = true;
        heard = Date.now();
        failures = 0;
        setOffline(false);
        // Back: where the person's documents stand moved meanwhile unheard.
        if (opened) onStateRef.current?.();
        opened = true;
        clearInterval(checking);
        checking = setInterval(() => {
          if (Date.now() - heard > SILENT_FOR) return lost(es);
        }, CHECK_EVERY);
      };
      es.addEventListener("ping", () => {
        heard = Date.now();
      });
      // The first event is the document as it stands, and every one after a change: whatever changed is fetched.
      es.onmessage = (e) => {
        heard = Date.now();
        const said = JSON.parse(e.data as string) as DocumentEvent | { doc: StateMoved };
        // Where one of the person's documents stands moved, this one or another.
        if ("doc" in said) return onStateRef.current?.(said.doc);
        onEventRef.current?.(said);
        told = said.rev;
        // Different, not higher: a restarted server counts from zero again.
        if (said.rev !== rev) refresh();
      };
      es.onerror = () => {
        // Refused, not dropped: where it is refused because there is no such document any more — removed from another
        // tab while this one was out of sight, its stream let go — a read says so, and the page stops asking.
        if (stream === es && !up) void stillThere();
        lost(es);
      };
    };
    /** Whether the document is still there to follow, asked where its stream was refused: one that is not is no connection lost. */
    const stillThere = async () => {
      const there = await fetchView(sessionId).catch(() => undefined);
      if (there === null && alive) vanish();
    };
    /** No such document: the page stops asking, and says so. */
    const vanish = () => {
      gone = true;
      close();
      setView(null);
      setShown(null);
      setMissing(true);
    };
    /** The stream `es` dropped, or went silent: said in the app bar, and opened again after a wait. */
    const lost = (es: EventSource) => {
      // Closed on purpose already, or one opened since.
      if (stream !== es) return;
      stream = null;
      clearInterval(checking);
      release(es);
      setOffline(true);
      reopen = setTimeout(open, Math.min(RETRY.first * 2 ** failures++, RETRY.most));
    };
    /** Closed on purpose, which is no connection lost. */
    const close = () => {
      clearTimeout(reopen);
      clearInterval(checking);
      const es = stream;
      stream = null;
      if (es) release(es);
      setOffline(false);
    };

    const refresh = oneAtATime(async () => {
      // What the socket told while the last load was on its way, that load brought: nothing more to read. So it goes
      // with its first word, which comes while the page's first read is on its way.
      if (rev !== undefined && told === rev) return;
      // The first read, where the page started it ahead with this stage's fetch.
      const early = have === undefined ? await aheadOf(sessionId)?.catch(() => undefined) : undefined;
      const taken = early && (!early.view?.build || early.fetchShown === fetchShown) ? early : undefined;
      const loaded = taken ? taken.view : await fetchView(sessionId, have);
      // What the stage draws the build with, where the build on screen is another: a view and what shows it are taken together.
      const fresh = !!loaded?.build && loaded.build !== have;
      const of = taken ? taken.of : fresh && fetchShown ? await fetchShown(sessionId, loaded!) : undefined;
      if (!alive) return;
      if (taken) ahead.delete(sessionId);
      // No such document: its socket was refused too, which is not a connection lost.
      if (!loaded) return vanish();
      rev = loaded.rev;
      const build = loaded.build;
      // Nothing from the stage's fetch keeps what is shown: the view names nothing to draw the build with.
      if (build && fresh && (of !== undefined || !fetchShown)) setShown({ build, of: of as S });
      else if (!build) setShown(null);
      have = build ?? "";
      setView(loaded);
    });
    refresh();

    /** In sight, the socket is held, and opened anew where it was let go or lost, without waiting out a retry; out of sight, let go after HIDDEN_FOR. */
    let letGo: ReturnType<typeof setTimeout> | undefined;
    const sight = () => {
      clearTimeout(letGo);
      if (document.visibilityState === "hidden") letGo = setTimeout(function later() {
        if (atWorkRef.current?.()) letGo = setTimeout(later, HIDDEN_FOR);
        else close();
      }, HIDDEN_FOR);
      else if (!gone && !stream) open();
    };
    open();
    sight();
    document.addEventListener("visibilitychange", sight);
    // Leaving the page — a reload, another page, the tab closed — runs no
    // effect cleanup; a socket left behind would hold the document as an
    // open page's until the browser gave it up. A page kept for Back and
    // shown again from there opens it anew.
    window.addEventListener("pagehide", close);
    window.addEventListener("pageshow", sight);
    // Back on the network, or the server back (NotRunning.tsx says so): a socket lost is opened at once, not at its next retry.
    window.addEventListener("online", sight);
    return () => {
      alive = false;
      clearTimeout(letGo);
      document.removeEventListener("visibilitychange", sight);
      window.removeEventListener("pagehide", close);
      window.removeEventListener("pageshow", sight);
      window.removeEventListener("online", sight);
      close();
    };
  }, [sessionId]);

  return { view, shown, offline, missing };
}

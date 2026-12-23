import { useEffect, useRef, useState } from "react";
import { brand } from "@platform/shared/built.ts";
import { EVENTS, type Told, type UpdateState, UPDATING_HEADER } from "./protocol.ts";
import { startWhere } from "./tray.ts";

/** Why the page's connection to its server is gone: the server is not there, or the app is switching to a new version. */
type Gone = "stopped" | "updating";

/** How long the server answers nothing before the page says it is not running. */
const STOPPED_AFTER_MS = 3_000;

/** How often the server is asked again while it is gone. */
const EVERY_MS = 2_000;

/** How long after the stand-in last answered a server not there is still the update's: a new version's first start may be long. */
const UPDATING_FOR_MS = 5 * 60_000;

/** At most one word a minute that a person used the page, for the desktop app's quiet moment (`quiet.ts`). */
const INPUT_EVERY_MS = 60_000;

/**
 * Full-screen overlay for a web app hosted by `@platform/desktop`: shows
 * when the local server is stopped (with OS-specific restart hint) or
 * updating (`UPDATING_HEADER`), polls `/favicon.svg` until it answers again,
 * reports user activity to `/api/quiet`, and tracks launcher SSE events
 * (`EVENTS`) during environment moves (e.g. Windows ↔ WSL), handing on what
 * they say of the app's updates, which the app's page draws.
 */
export function DesktopOverlay({
  lost,
  desktop,
  currentPlace,
  onMoved,
  onUpdate,
}: {
  lost: boolean;
  /** Whether the page is served through the desktop launcher (enables SSE status and `/api/quiet` heartbeats). */
  desktop: boolean;
  /** Name of the current environment shown if a switch fails. */
  currentPlace?: string;
  /** Called once a launcher move finishes; defaults to reloading the page. */
  onMoved?: () => void | Promise<void>;
  /** Called with where the app's updates stand each time the launcher says; none in an app that takes none. */
  onUpdate?: (update: UpdateState | undefined) => void;
}) {
  const [gone, setGone] = useState<Gone | null>(null);
  const movedRef = useRef(onMoved);
  movedRef.current = onMoved;
  const told = useDesktopTold(desktop, () => movedRef.current?.() ?? window.location.reload(), onUpdate);
  const moving = told.moving || told.moved || told.failed ? told : null;
  useInputSeen(desktop);
  useEffect(() => {
    if (!lost) return setGone(null);
    let alive = true;
    let was: Gone | null = null;
    let updatingAt: number | undefined;
    /** When the server first answered nothing, of the asks in a row that found none. */
    let refusedSince: number | undefined;
    let again: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const said = await fetch("/favicon.svg", { method: "HEAD", cache: "no-store" }).then(
        (r) => (r.headers.has(UPDATING_HEADER) ? "updating" : "answers"),
        () => "stopped" as const,
      );
      if (!alive) return;
      refusedSince = said === "stopped" ? (refusedSince ?? Date.now()) : undefined;
      if (said === "stopped" && updatingAt === undefined && Date.now() - refusedSince! < STOPPED_AFTER_MS) {
        clearTimeout(again);
        again = setTimeout(() => void ask(), 1_000);
        return;
      }
      if (said === "updating") updatingAt = Date.now();
      const now = said === "answers" ? null : said === "stopped" && updatingAt !== undefined && Date.now() - updatingAt < UPDATING_FOR_MS ? "updating" : said;
      if (was !== null && now === null) {
        if (updatingAt !== undefined) return window.location.reload();
        window.dispatchEvent(new Event("online"));
      }
      was = now;
      setGone(now);
    };
    void ask();
    const timer = setInterval(() => void ask(), EVERY_MS);
    return () => {
      alive = false;
      clearTimeout(again);
      clearInterval(timer);
    };
  }, [lost]);
  if (moving) return <MovingSaid told={moving} currentPlace={currentPlace} />;
  if (!gone) return null;
  const name = brand().name;
  return (
    <div role="alertdialog" aria-live="assertive" className="fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-6 backdrop-blur-sm">
      <div className="flex max-w-md flex-col gap-3 rounded-lg border border-border bg-card p-6 text-center shadow-lg">
        {gone === "updating" ? (
          <>
            <h1 className="font-semibold text-doc text-foreground">Updating {name}…</h1>
            {told.starting && <Step step={told.starting.step} percent={told.starting.percent} />}
            <p className="text-body text-muted-foreground">This page comes back by itself in a moment, as you left it.</p>
          </>
        ) : (
          <>
            <h1 className="font-semibold text-doc text-foreground">{name} isn't running.</h1>
            <p className="text-body text-muted-foreground">Start {name} again {startWhere(navigator.userAgent)}.</p>
            <p className="text-body text-muted-foreground">This page comes back by itself once it is running, as you left it.</p>
          </>
        )}
      </div>
    </div>
  );
}

/** Subscribe to launcher SSE status updates at `EVENTS` while running under the desktop shell. */
function useDesktopTold(desktop: boolean, onMoved: () => void | Promise<void>, onUpdate?: (update: UpdateState | undefined) => void): Omit<Told, "update"> {
  const [told, setTold] = useState<Omit<Told, "update">>({});
  const onMovedRef = useRef(onMoved);
  onMovedRef.current = onMoved;
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  useEffect(() => {
    if (!desktop) return;
    let events: EventSource | undefined;
    let heard = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    const listen = () => {
      events = new EventSource(EVENTS);
      events.onmessage = (event) => {
        heard = true;
        const { update, ...now } = JSON.parse(String(event.data)) as Told;
        onUpdateRef.current?.(update);
        // A move that failed is said for its time, whatever the updates come to meanwhile.
        setTold((was) => (was.failed && !Object.keys(now).length ? was : now));
        if (now.moved) void onMovedRef.current();
      };
      events.onerror = () => {
        if (events?.readyState !== EventSource.CLOSED) return;
        if (heard) again = setTimeout(listen, 3_000);
      };
    };
    listen();
    return () => {
      clearTimeout(again);
      events?.close();
    };
  }, [desktop]);
  useEffect(() => {
    if (!told.failed) return;
    const t = setTimeout(() => setTold({}), 8_000);
    return () => clearTimeout(t);
  }, [told.failed]);
  return told;
}

/** A step of the launcher's, and its bar: filled to its share where it is known, moving where not. */
function Step({ step, percent }: { step: string; percent?: number }) {
  return (
    <>
      {step && <p className="text-body text-muted-foreground">{step}</p>}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} {...(percent !== undefined ? { "aria-valuenow": percent } : {})}>
        <div className={percent !== undefined ? "h-full rounded-full bg-primary transition-[width]" : "h-full w-1/3 animate-pulse rounded-full bg-primary"} style={percent !== undefined ? { width: `${percent}%` } : undefined} />
      </div>
    </>
  );
}

/** A move, as the page says it over everything: where to, the step, its bar where its share is known; or why it did not. */
function MovingSaid({ told, currentPlace }: { told: Omit<Told, "update">; currentPlace?: string }) {
  const title = told.moving?.title ?? told.moved?.title ?? told.failed?.title ?? "";
  const percent = told.moving?.percent;
  return (
    <div role="alertdialog" aria-live="assertive" className="fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-6 backdrop-blur-sm">
      <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-border bg-card p-6 text-center shadow-lg">
        {told.failed ? (
          <>
            <h1 className="font-semibold text-doc text-foreground">Could not switch to {title}.</h1>
            <p className="text-body text-muted-foreground">{told.failed.error}. Still running on {currentPlace ?? "the previous environment"}.</p>
          </>
        ) : (
          <>
            <h1 className="font-semibold text-doc text-foreground">Moving to {title}…</h1>
            {told.moving && !told.moved ? <Step step={told.moving.step} percent={percent} /> : <Step step="" />}
            <p className="text-meta text-muted-foreground">Each place keeps its own library: this page opens on it once it is there.</p>
          </>
        )}
      </div>
    </div>
  );
}

/** Tell `/api/quiet` at most once a minute that the person interacted with the page. */
function useInputSeen(desktop: boolean) {
  useEffect(() => {
    if (!desktop) return;
    let last = 0;
    let off = false;
    const seen = () => {
      if (off || Date.now() - last < INPUT_EVERY_MS) return;
      last = Date.now();
      void fetch("/api/quiet", { method: "POST" }).then(
        (r) => void (r.status !== 204 && (off = true)),
        () => undefined,
      );
    };
    const events = ["keydown", "pointerdown", "wheel"] as const;
    for (const event of events) window.addEventListener(event, seen, { passive: true, capture: true });
    return () => {
      for (const event of events) window.removeEventListener(event, seen, { capture: true });
    };
  }, [desktop]);
}

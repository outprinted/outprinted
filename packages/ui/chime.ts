import { useEffect, useState } from "react";
import { brand } from "@platform/shared/built.ts";
import { keptSwitch, useKeptSwitch } from "./keptSwitch";

/**
 * A short sound, and a notice of the system's where the browser lets the
 * page show one, when a long job ends while the person is in another window
 * or tab. Quick work stays quiet, as does a job that ends while the person
 * looks at the page. Every tab of the app hears a job end; the first that is
 * out of view says it, the others hear that it did (`tabs`), and none does
 * where one is in view. Settings turns it off for this browser (`useChime`).
 */

/** How long a job runs before its end is worth a sound. */
const LONG_MS = 30_000;
/** The switch's key in the browser's storage, and the tabs' channel's name. */
const KEY = () => `${brand().id}.chime`;

const on = () => keptSwitch(KEY(), true);

/** Whether the person may be looking at this page now. */
const inView = () => document.visibilityState === "visible" && document.hasFocus();

/** The tabs' word to each other: that a job's end was seen, or said, by one of them. */
let channel: BroadcastChannel | undefined;
const heard = new Map<string, number>();
function tabs(): BroadcastChannel | undefined {
  if (channel || typeof BroadcastChannel === "undefined") return channel;
  channel = new BroadcastChannel(KEY());
  channel.onmessage = (e: MessageEvent<{ id?: string }>) => void (typeof e.data?.id === "string" && heard.set(e.data.id, Date.now()));
  return channel;
}

export interface JobEnded {
  readonly id: string;
  /** Notification heading (e.g. `"Item is ready"`). */
  readonly heading: string;
  /** Subject of the body sentence (e.g. `"The agent's turn"`). */
  readonly what: string;
  /** Relative URL to open when the notification is clicked, when not already there. */
  readonly url?: string;
  /** How long it ran, as far as this page saw it start; none where it ran before the page was opened. */
  readonly ms?: number;
}

/** A job on one of the person's documents ended: said, where it was long and they are elsewhere. */
export function jobEnded(job: JobEnded): void {
  const other = tabs();
  if (inView()) return void other?.postMessage({ id: job.id });
  if (!on() || (job.ms !== undefined && job.ms < LONG_MS)) return;
  // A moment for another tab, one in view or one quicker, to say it saw it first.
  setTimeout(() => {
    if (Date.now() - (heard.get(job.id) ?? 0) < 2_000) return;
    other?.postMessage({ id: job.id });
    chime();
    notice(job);
  }, 50 + Math.random() * 200);
}

/** Two soft notes, made by the page: no file to fetch, and as quiet as a chat's. */
function chime() {
  try {
    const audio = new AudioContext();
    for (const [at, hz] of [
      [0, 660],
      [0.14, 990],
    ] as const) {
      const tone = audio.createOscillator();
      const level = audio.createGain();
      tone.frequency.value = hz;
      level.gain.setValueAtTime(0.0001, audio.currentTime + at);
      level.gain.exponentialRampToValueAtTime(0.12, audio.currentTime + at + 0.02);
      level.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + at + 0.35);
      tone.connect(level).connect(audio.destination);
      tone.start(audio.currentTime + at);
      tone.stop(audio.currentTime + at + 0.4);
    }
    setTimeout(() => void audio.close(), 1_000);
  } catch {
    // No sound here: the notice says it, where there is one.
  }
}

const took = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

function notice(job: JobEnded) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const shown = new Notification(job.heading, { body: `${job.what} ended${job.ms === undefined ? "" : ` after ${took(job.ms)}`}.`, tag: `${brand().id}-${job.id}` });
  shown.onclick = () => {
    window.focus();
    shown.close();
    if (job.url && `${location.pathname}${location.search}` !== job.url) location.assign(job.url);
  };
}

/** Settings' switch for this browser, and whether the system's notices are let in: asked by `allow`, from a click. */
export function useChime(): { on: boolean; set: (on: boolean) => void; notices: NotificationPermission | "none"; allow: () => void } {
  const [now, set] = useKeptSwitch(KEY(), true);
  const [notices, setNotices] = useState<NotificationPermission | "none">("none");
  useEffect(() => setNotices(typeof Notification === "undefined" ? "none" : Notification.permission), []);
  return {
    on: now,
    set,
    notices,
    allow: () => void Notification.requestPermission().then(setNotices),
  };
}

/**
 * What leaves the person's computer where an app counts how it is used: how
 * often each thing was done on a day, each by the app's own name for it,
 * under a random id of the install's. Nothing of the person's is in it: no
 * file, path, title, word or address.
 */

/** How often each thing was done, by the app's name for it (`COUNTED`). */
export type Counts = Readonly<Record<string, number>>;

/** What a thing's name is made of: nothing a person writes gets through as one. */
export const COUNTED = /^[a-z0-9_.-]{1,64}$/;

/** A day's counts as they are sent: all of that day so far, so the same day sent again takes the place of what was sent of it before. */
export interface DayCounts {
  /** The install's random id. */
  readonly id: string;
  /** The day in UTC, as YYYY-MM-DD. */
  readonly day: string;
  /** The app's version. */
  readonly version: string;
  /** The system it runs on, as Node names it (`win32-x64`). */
  readonly system: string;
  readonly counts: Counts;
}

/** What the person is told of it, once, before anything is counted. */
export const countsSaid = (name: string): string =>
  `${name} counts how often its tools are used (daily tool, agent, page, build, slice, export, and print counts, build times, version, and OS under a random install ID), to see what to improve. It never sends your parts, your files or your words.`;

const asked = async (to: string, how: RequestInit): Promise<boolean> => (await fetch(to, { ...how, signal: AbortSignal.timeout(10_000) }).catch(() => undefined))?.ok === true;

/** Sends a day's counts to the receiver at `to`: whether it took them. */
export const sendCounts = (to: string, counts: DayCounts): Promise<boolean> => asked(to, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(counts) });

/** Has the receiver at `to` delete all it holds under `id`: whether it no longer holds them (2xx or 404). */
export const forgetCounts = async (to: string, id: string): Promise<boolean> => {
  const answer = await fetch(`${to}/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  return answer?.ok === true || answer?.status === 404;
};

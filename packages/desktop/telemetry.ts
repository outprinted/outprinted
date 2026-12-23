import * as NodePath from "node:path";

import { COUNTED, type Counts, forgetCounts, sendCounts } from "@platform/shared/telemetry.ts";
import { randomUuid } from "@platform/shared/uuid.ts";
import { envName, envValue, readJson, runtimePaths, writeJson } from "./home.ts";

/**
 * Whether the app counts how it is used (@platform/shared/telemetry.ts says
 * what of that is sent), and the counts, kept in its home: on, unless the
 * person turned it off, and nothing is counted before they were `told` of it
 * once. The server says what was done (`count`) and this adds it to the
 * day's. Turned off, the counts and the install's id go, here and at the
 * receiver, which is asked again until it answers; turned on again, the
 * install has another id, and nothing links the two. Where the environment
 * says no (`holds`), it is off whatever the person chose.
 */

export interface Telemetry {
  /** Whether it counts now, once the person was told. */
  readonly on: boolean;
  readonly told: boolean;
  /** What keeps it off here whatever the person chose: a variable of the environment, by its name. */
  readonly held?: string;
}

/** What the server says of it: the person turned it on or off, or was told of it, or things were done. */
export type TelemetryAsked = { readonly on: boolean } | { readonly told: true } | { readonly counts: Counts };

/** What `said` asks, where it is something the server can say of it. */
export function telemetryAsked(said: unknown): TelemetryAsked | undefined {
  const { on, told, counts } = (said ?? {}) as { on?: unknown; told?: unknown; counts?: unknown };
  if (typeof on === "boolean") return { on };
  if (told === true) return { told };
  return isCounts(counts) ? { counts } : undefined;
}

const isCounts = (counts: unknown): counts is Counts =>
  typeof counts === "object" && counts !== null && !Array.isArray(counts) && Object.entries(counts).every(([name, n]) => COUNTED.test(name) && Number.isSafeInteger(n) && (n as number) >= 0);

type Env = Readonly<Record<string, string | undefined>>;

const NO = /^(?:0|false|no|off)?$/i;

/** The variable of `env` that keeps it off, where one does: the app's own (`<ID>_TELEMETRY`), whose yes outweighs the two that speak for every program. */
function holds(env: Env): string | undefined {
  const own = envValue(env, "TELEMETRY");
  if (own !== undefined) return NO.test(own) ? envName("TELEMETRY") : undefined;
  return ["DO_NOT_TRACK", "CI"].find((name) => !NO.test(env[name]?.trim() ?? ""));
}

/** How long a day that could not be sent is kept. */
const KEPT_DAYS = 7;

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** What a home keeps of it. */
interface Kept {
  off?: true;
  told?: true;
  id?: string;
  /** Each day's counts, and whether the receiver took them as they stand, until it did and the day is over. */
  days?: Record<string, { counts: Counts; sent?: true }>;
  /** The ids turned off that the receiver has not deleted yet. */
  forget?: string[];
}

export function telemetryOf(home: string, env: Env = process.env) {
  const file = NodePath.join(runtimePaths(home).userData, "telemetry.json");
  const read = () => readJson(file) as Kept;
  const now = (): Telemetry => {
    const held = holds(env);
    const kept = read();
    return { on: !held && !kept.off, told: kept.told === true, ...(held ? { held } : {}) };
  };

  function count(counts: Counts) {
    const { on, told } = now();
    if (!on || !told) return;
    const kept = read();
    const today = dayOf(Date.now());
    const oldest = dayOf(Date.now() - KEPT_DAYS * 86_400_000);
    const days = Object.fromEntries(Object.entries(kept.days ?? {}).filter(([day]) => day >= oldest));
    const sums = { ...days[today]?.counts };
    for (const [name, n] of Object.entries(counts)) sums[name] = (sums[name] ?? 0) + n;
    writeJson(file, { ...kept, id: kept.id ?? randomUuid(), days: { ...days, [today]: { counts: sums } } });
  }

  function turn(on: boolean) {
    const { off: _, id, days, forget = [], ...kept } = read();
    // Whoever turns it either way knows of it.
    if (on) return writeJson(file, { ...kept, told: true, ...(id ? { id, days } : {}), ...(forget.length ? { forget } : {}) });
    const ids = id ? [...forget, id] : forget;
    writeJson(file, { ...kept, off: true, told: true, ...(ids.length ? { forget: ids } : {}) });
  }

  /** Have the receiver delete what was turned off, then take what it has not; what it does not answer stays for the next time. */
  async function send(to: string, as: { readonly version: string; readonly system: string }) {
    for (const id of read().forget ?? []) {
      if (!(await forgetCounts(to, id))) return;
      const { forget = [], ...kept } = read();
      const left = forget.filter((one) => one !== id);
      writeJson(file, { ...kept, ...(left.length ? { forget: left } : {}) });
    }
    const { id, days = {} } = read();
    const state = now();
    if (!id || !state.on || !state.told) return;
    for (const [day, { counts, sent }] of Object.entries(days)) {
      const over = day < dayOf(Date.now());
      if (sent && !over) continue;
      if (!sent && !(await sendCounts(to, { id, day, ...as, counts }))) return;
      const kept = read();
      // Turned off, or more was counted, while it was sent.
      if (kept.id !== id || JSON.stringify(kept.days?.[day]?.counts) !== JSON.stringify(counts)) continue;
      const { [day]: _, ...others } = kept.days ?? {};
      writeJson(file, { ...kept, days: over ? others : { ...others, [day]: { counts, sent: true } } });
    }
  }

  let sending = Promise.resolve();
  return {
    now,
    /** Keep what the server says. Throws where it cannot be kept: a no that is not kept is no answer. */
    ask: (asked: TelemetryAsked) => {
      if ("counts" in asked) count(asked.counts);
      else if ("on" in asked) turn(asked.on);
      else writeJson(file, { ...read(), told: true });
    },
    /** Tell the receiver at `to` what it has not heard, one call after another, so that nothing sent comes after its deletion. */
    send: (to: string, as: { readonly version: string; readonly system: string }): Promise<void> => (sending = sending.catch(() => undefined).then(() => send(to, as))),
  };
}

import type { DesktopRuns } from "./protocol.ts";
import type { Telemetry, TelemetryAsked } from "./telemetry.ts";

/**
 * Server-side client for the desktop launcher's local status endpoint
 * (`APP_DESKTOP`, `runtime.ts`): reads the app version, run environments,
 * and the crash-report and usage-count switches, and sends move or switch
 * updates.
 */
export interface DesktopApp {
  readonly app?: string;
  readonly system?: string;
  readonly runs?: DesktopRuns;
  /** Where a build that sends reports sends them, and Settings' switch for it (`reports.ts`); none on a build that sends nothing. */
  readonly reports?: { readonly on: boolean; readonly to: string };
  /** Whether the app counts how it is used, on a build that may (`telemetry.ts`). */
  readonly telemetry?: Telemetry;
}

/** Read current launcher status from `address`, or undefined when unset or unreachable. */
export async function readDesktopApp(address: string | undefined): Promise<DesktopApp | undefined> {
  if (!address) return undefined;
  try {
    const answer = await fetch(address, { signal: AbortSignal.timeout(3000) });
    return answer.ok ? ((await answer.json()) as DesktopApp) : undefined;
  } catch {
    return undefined;
  }
}

/** Ask the launcher at `address` to move the server to `on` (one of `runs.places`). */
export async function moveDesktopAt(address: string | undefined, on: string): Promise<void> {
  await tellDesktop(address, { runOn: on }, "did not move");
}

/** Flip the launcher's crash-report switch at `address`. */
export async function turnDesktopReportsAt(address: string | undefined, on: boolean): Promise<void> {
  await tellDesktop(address, { reports: on }, "did not take the switch");
}

/** Tell the launcher at `address` what the person said of the usage counts, or what is to be counted. */
export async function askTelemetryAt(address: string | undefined, asked: TelemetryAsked): Promise<void> {
  await tellDesktop(address, { telemetry: asked }, "did not keep that");
}

async function tellDesktop(address: string | undefined, what: Record<string, unknown>, not: string): Promise<void> {
  if (!address) throw new Error("this server was not started by the desktop app");
  const answer = await fetch(address, { method: "POST", body: JSON.stringify(what), signal: AbortSignal.timeout(3000) });
  if (!answer.ok) throw new Error(`the desktop app ${not} (${answer.status})`);
}

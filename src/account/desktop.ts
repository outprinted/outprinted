import { askTelemetryAt, type DesktopApp, moveDesktopAt, readDesktopApp, turnDesktopReportsAt } from "@platform/desktop/client.ts";
import type { TelemetryAsked } from "@platform/desktop/telemetry.ts";

export type { DesktopApp };

/**
 * Desktop launcher status queried at `APP_DESKTOP`, delegating transport to
 * `@platform/desktop/client.ts`.
 */
const at = () => process.env.APP_DESKTOP?.trim() || undefined;

/** Whether this server was started by the desktop app launcher. */
export const isDesktop = (): boolean => Boolean(at());

/** The launcher's answer, where the server was started by the desktop app; none elsewhere, or where it does not answer. */
export const desktopApp = (): Promise<DesktopApp | undefined> => readDesktopApp(at());

/** Ask the launcher to move the server to `on` (one of `runs.places`). */
export const moveDesktop = (on: string): Promise<void> => moveDesktopAt(at(), on);

/** Turn Settings' crash-report switch on the launcher. */
export const turnDesktopReports = (on: boolean): Promise<void> => turnDesktopReportsAt(at(), on);

/** Tell the launcher what the person said of the usage counts, or what is to be counted. */
export const askDesktopTelemetry = (asked: TelemetryAsked): Promise<void> => askTelemetryAt(at(), asked);

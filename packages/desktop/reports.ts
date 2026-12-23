import * as NodeOS from "node:os";

import { brand } from "@platform/shared/built.ts";
import { newIds, scrubbed, scrubbedBody, sendReport } from "@platform/shared/reporting.ts";
import { envValue } from "./home.ts";
import type { RuntimeStatus } from "./runtime.ts";

/**
 * Where the people who build the app hear that it did not start: the
 * launcher is what still runs where its server never does, so it is the one
 * that tells them, once a version, in a report of the version, the system,
 * the step and why (@platform/shared/reporting.ts holds what one may say). A
 * released build sends to the site's receiver; another only where
 * `<ID>_REPORTS` names one (the tests', a release's try). The person's
 * switch is Settings' General (tray.json `reports`, off unless turned on),
 * which the server asks of the launcher as it asks its version, and through
 * which it sends the app's own reports through too.
 */

/** The receiver this build sends to: the one `<ID>_REPORTS` names, else a released build's the site's; none for any other. */
export function receiver(env: Readonly<Record<string, string | undefined>>, released: boolean): string | undefined {
  const named = envValue(env, "REPORTS");
  if (named) return named;
  const domain = brand().domain;
  return released && domain ? `https://${domain}/api/reports` : undefined;
}

/** Where the app's usage counts go (telemetry.ts): the receiver beside the reports'. */
export const countsReceiver = (reportsTo: string): string => new URL("telemetry", reportsTo).href;

/** A start that failed, as a report says it: it ended before it ran, or it missed its start's deadline (`times` in a row), or it did not start. */
function startFailure(status: RuntimeStatus): { step: string; reason: string; times: number } {
  if (status.phase === "failed") return { step: "getting ready", reason: status.error, times: 1 };
  if (status.phase === "first-start" || status.phase === "starting")
    return { step: status.phase === "first-start" ? "its first start" : "starting", reason: status.missed?.why ?? "it never answered its health check", times: status.missed?.times ?? 1 };
  return { step: "getting ready", reason: "it did not start", times: 1 };
}

/** Whether a start failed for a report the person did not ask for: it ended before it ran, or it missed its start's deadline twice, not once, which a slow first start may. */
const failedForSure = (status: RuntimeStatus): boolean => status.phase === "failed" || ((status.phase === "first-start" || status.phase === "starting") && (status.missed?.times ?? 0) >= 2);

export interface StartReportInput {
  readonly to: string;
  readonly status: RuntimeStatus;
  readonly version: string;
  readonly runs: string;
  readonly log: (line: string) => void;
}

/** Send one scrubbed startup failure report to `to`; used by both automatic opted-in reporting and the failed-start page's explicit Send crash report button. */
export async function sendStartReport(input: StartReportInput): Promise<boolean> {
  const failed = startFailure(input.status);
  const homes = [NodeOS.homedir()];
  const reason = scrubbed(failed.reason, homes);
  const sent = await sendReport(input.to, {
    ...newIds(),
    kind: "start",
    version: input.version,
    system: `${process.platform}-${process.arch}`,
    title: `${brand().name} did not start: ${reason}`.slice(0, 200),
    body: scrubbedBody({ step: failed.step, reason, times: failed.times, runs: input.runs }, homes),
  });
  input.log(sent ? `told the people who build ${brand().name} it did not start` : "could not tell anyone it did not start");
  return sent;
}

export interface StartReports {
  /** Where to send, where the person lets it: none, nothing is sent. */
  readonly to: () => string | undefined;
  readonly version: () => string;
  /** Where its server runs, as About says it: this system, or WSL. */
  readonly runs: () => string;
  readonly log: (line: string) => void;
}

/** What tells of a start that failed, given each status as it comes: once for a version, however often it fails. */
export function startReports(input: StartReports): (status: RuntimeStatus) => void {
  const told = new Set<string>();
  return (status) => {
    const to = input.to();
    const version = input.version();
    if (!failedForSure(status) || !to || told.has(version)) return;
    told.add(version);
    void sendStartReport({ to, status, version, runs: input.runs(), log: input.log });
  };
}

import { perProcess } from "@platform/shared/process.ts";
import { askDesktopTelemetry, isDesktop } from "./desktop";

/**
 * How often what the app does was done, each by the app's own name for it
 * and never by a word of the person's. The desktop app's launcher is told
 * every few minutes and as the server ends; it adds them to the day's, and
 * sends them where the person lets it (@platform/desktop/telemetry.ts).
 */

const EVERY_MS = 5 * 60_000;

const made = perProcess("counts", () => ({ counts: new Map<string, number>(), timer: undefined as ReturnType<typeof setTimeout> | undefined }));

/** `name` was done, `n` times or for as long. */
export function counted(name: string, n = 1): void {
  if (!isDesktop()) return;
  made.counts.set(name, (made.counts.get(name) ?? 0) + n);
  made.timer ??= setTimeout(() => void tellCounts(), EVERY_MS).unref();
}

/** Tell the launcher what was counted since it was last told; one that does not take it is not told again. */
export async function tellCounts(): Promise<void> {
  clearTimeout(made.timer);
  made.timer = undefined;
  if (!made.counts.size) return;
  const counts = Object.fromEntries(made.counts);
  made.counts.clear();
  await askDesktopTelemetry({ counts }).catch(() => undefined);
}

import { vi } from "vitest";

/**
 * For tests: reset per-process state and modules as after a restart, then
 * re-wire the agent's hooks. Import modules again after calling it.
 */
export async function restart(): Promise<void> {
  const g = globalThis as Record<symbol, unknown>;
  for (const key of Object.getOwnPropertySymbols(globalThis)) {
    if (!key.description?.startsWith("process.")) continue;
    const v = g[key] as { close?: unknown } | undefined;
    if (typeof v?.close === "function") {
      try {
        (v as { close(): void }).close();
      } catch {
        // Ignore close errors while resetting test state.
      }
    }
    delete g[key];
  }
  vi.resetModules();
  await installed();
}

/** For tests: wire the agent's server hooks as the server does before handling requests. */
export async function installed(): Promise<void> {
  (await import("../agent/server")).wireAgent();
}

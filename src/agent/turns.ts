/**
 * Lightweight entry point for querying active turns, run abort signals, and
 * ACP turn bindings without eagerly loading the full agent harness, and the
 * harness itself, loaded on first use.
 */
export const theHarness = async () => (await import("./agent")).harness();
export { outsideRun, runSignal, withRun } from "@platform/agent/turn/run.ts";
export { ACP_HEADER, acpBinding, acpSession, acpToolMeta, acpToolsOff } from "@platform/agent/acp/binding.ts";
export { onTurn, runningTurn, turnRunsOn } from "@platform/agent/turn/bookkeeping.ts";

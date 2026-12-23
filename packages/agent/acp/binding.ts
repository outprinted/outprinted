import { perProcess } from "@platform/shared/process.ts";
import type { Run } from "../turn/run";

/**
 * The header a coding agent's MCP requests carry: a secret of its session
 * with the document's agent (session.ts), handed to the agent as a header
 * of the one MCP server it is given. While a turn runs in that session it
 * ties what the agent asks the domain's server to the turn: what it
 * changes is that turn's, as the app's own agent's changes are, and Stop
 * and the deadline reach the work it starts (turn/run.ts runSignal).
 * Between turns it ties nothing, and the agent's requests are a client's
 * like any other's.
 *
 * Kept apart from the rest of the ACP code, which brings the protocol's
 * SDK: the app's MCP route reads it on every request, without the agent.
 */
export const ACP_HEADER = "x-app-acp";

/** What an agent's requests act for while a turn runs: the document, the turn and its run, the page it was asked from, where the links the agent is given open, and who hears what a call was answered besides its words. */
export interface AcpBinding {
  doc: string;
  turn: string;
  run: Run;
  toolsOff?: readonly string[];
  page?: string;
  /** Told, by a call's words (its answer's first text), what the domain's server answered it with besides them, for the call's card. */
  answered?: (words: string, card: Record<string, unknown>) => void;
}

type Running = Omit<AcpBinding, "doc">;

/** Each live session's secret, server-internal disabled tools (for bench isolation), what its agent has each core tool say (agents.ts `toolMeta`), and the turn running in it if one is. */
const bindings = perProcess("acpBindings", () => new Map<string, { doc: string; toolsOff?: readonly string[]; toolMeta?: Record<string, unknown>; running?: Running }>());

/** The turn an MCP request with this secret acts for; undefined between turns, and for a secret no session of this process holds. */
export function acpBinding(secret: string | null | undefined): AcpBinding | undefined {
  const b = secret ? bindings.get(secret) : undefined;
  return b?.running ? { doc: b.doc, ...b.running } : undefined;
}

/** The document whose session holds this secret, turn or no turn; undefined for a secret no session of this process holds. */
export function acpSession(secret: string | null | undefined): string | undefined {
  return secret ? bindings.get(secret)?.doc : undefined;
}

/** Server-internal disabled tools for a request with this secret (used by benchmark isolation). */
export function acpToolsOff(secret: string | null | undefined): string[] {
  const b = secret ? bindings.get(secret) : undefined;
  return [...((b?.running ? b.running.toolsOff : b?.toolsOff) ?? [])];
}

/** What each core tool listed for a request with this secret says of itself to the session's agent, if anything. */
export function acpToolMeta(secret: string | null | undefined): Record<string, unknown> | undefined {
  return secret ? bindings.get(secret)?.toolMeta : undefined;
}

/** A session's secret, held from before it opens, so what the agent asks as it opens is known to be the session's, until its agent exits. */
export function holdSecret(secret: string, doc: string, toolMeta?: Record<string, unknown>, toolsOff: readonly string[] = []): void {
  bindings.set(secret, { doc, toolMeta, toolsOff });
}

/** The secret's turn from now on, or none. */
export function bindTurn(secret: string, running: Running | undefined): void {
  const b = bindings.get(secret);
  if (b) b.running = running;
}

/** Forget a secret: its session is gone, or never opened. */
export function dropSecret(secret: string): void {
  bindings.delete(secret);
}

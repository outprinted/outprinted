import type { ServerContext } from "@modelcontextprotocol/server";

/**
 * A tool call that takes a while tells its client every BEAT_MS that it
 * still runs, in MCP progress, where the client asked for it with a progress
 * token. Claude Code gives up on an HTTP call when no byte of its answer has
 * come in a minute, and on any call it has heard nothing of in five; a note
 * of progress is both a byte of the answer (it starts it streaming) and word
 * of the call. Codex and Antigravity heed none of it (src/shared/door.ts
 * `TOOL_TIMEOUT_S`).
 */

const BEAT_MS = 15_000;

/** `run`'s answer, with a note of progress sent every BEAT_MS until it comes, or until the client hangs up. */
export async function beating<T>(ctx: ServerContext, run: () => T | Promise<T>): Promise<T> {
  const token = ctx.mcpReq._meta?.progressToken;
  if (token === undefined) return run();
  let beats = 0;
  const beat = setInterval(() => {
    if (ctx.mcpReq.signal.aborted) return clearInterval(beat);
    const s = (++beats * BEAT_MS) / 1000;
    ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: s, message: `still running after ${s} s` } }).catch(() => clearInterval(beat));
  }, BEAT_MS);
  try {
    return await run();
  } finally {
    clearInterval(beat);
  }
}

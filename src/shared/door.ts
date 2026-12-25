import type { ToolState } from "@platform/agent/connect.ts";
import type { DesktopRuns } from "@platform/desktop/protocol.ts";
import type { Telemetry } from "@platform/desktop/telemetry.ts";

export type { DesktopRuns };

/**
 * What /api/mcp-door answers (src/routes/api/mcp-door.ts), as the page
 * reads it: whether external coding agents may reach the MCP server,
 * and on the desktop app, how parts are made, the connected tools, and
 * where the server runs when more than one place is available (Windows / WSL).
 */

/**
 * How long the person's own Codex and Antigravity are told to wait for a
 * call, in seconds (Codex's `tool_timeout_sec`, Antigravity's
 * `timeoutSeconds`). They stop waiting at their own limits, Codex at five
 * minutes and Antigravity at three, whatever progress the call reports
 * (src/mcp/heartbeat.ts), and one call of the app's can take ten by its own
 * limits, a build or a slice asked for again after it ran out of time, after
 * the call ahead of it on the document.
 */
export const TOOL_TIMEOUT_S = 900;

/** Whether the Set up screen is done (`asked`), and the two switches of Settings' General, as the server keeps them (store/setup.ts). */
export interface SetupState {
  /** The Set up screen was done, started or skipped (src/ui/account/Setup.tsx): until then the first start opens on it. */
  asked: boolean;
  /** The agent in the app: the conversation beside the document. */
  agent: boolean;
  /** The person's own coding agents over MCP. */
  tools: boolean;
  /** They were asked for a star on GitHub, by the command's install or on the Print tab: once, whichever came first and whatever they said. */
  starAsked?: true;
}

export interface DoorAnswer {
  outside: boolean;
  setup?: SetupState;
  door?: { address: string; tools: ToolState[] };
  /** Where the desktop app's server runs, where it may run in more than one place: Settings' Runs on. */
  runs?: DesktopRuns;
  /** Whether the desktop app tells the people who build it what went wrong, where it is a build that does: Settings' switch for it. */
  reports?: boolean;
  /** Whether the desktop app counts how it is used, where it is a build that does, and whether the person was told. */
  telemetry?: Telemetry;
  /** Whether beta Labs features (Try it physics and Stress test FEA) are enabled. */
  labs?: boolean;
  /** A file changed since the app wrote it, left as it is. */
  left?: string;
  error?: string;
}

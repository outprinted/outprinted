/**
 * Copyable setup message a person hands their own coding agent so it adds an
 * app's streamable HTTP MCP server, plus the fallback list of supported tools
 * used before the server has answered. Every CLI command matches each tool's
 * own help (`claude mcp add`, `codex mcp add`, `opencode mcp add`, `agy mcp add`),
 * naming the timeout setting separately where the CLI accepts none.
 */

/** Fallback MCP tool list before the server has said which tools it connects. */
export const DEFAULT_MCP_TOOLS = "Claude Code, Codex, Cursor, Antigravity, opencode";

/** Fallback ACP coding-agent names before `/api/agent/setup` has answered. */
export const DEFAULT_ACP_AGENTS = ["Claude Code", "Codex", "opencode", "Antigravity", "Hermes"] as const;

/** The MCP server's address, for the origin the app itself is reached at. */
export const mcpAddress = (origin: string) => `${origin}/api/mcp`;

/** A line of the list: what it is of, padded so that every line's text starts in one column. */
const line = (of: string, text: string) => `- ${of}:`.padEnd(16) + text;

/** Build the copyable setup message for a coding agent targeting `address`. */
export function forAgent(
  address: string,
  app: { id: string; name: string; timeoutS?: number; purpose?: string; after?: string },
): string {
  const { id, name, timeoutS, purpose, after } = app;
  const tools: Array<{ tool: string; add: (addr: string) => string }> = [
    { tool: "Claude Code", add: (addr) => `claude mcp add --transport http ${id} ${addr}` },
    {
      tool: "Codex",
      add: (addr) =>
        timeoutS
          ? `codex mcp add ${id} --url ${addr}, then tool_timeout_sec = ${timeoutS} in its [mcp_servers.${id}] of ~/.codex/config.toml`
          : `codex mcp add ${id} --url ${addr}`,
    },
    { tool: "opencode", add: (addr) => `opencode mcp add --url ${addr} ${id}` },
    {
      tool: "Antigravity",
      add: (addr) =>
        timeoutS
          ? `agy mcp add ${id} ${addr}, then "timeoutSeconds": ${timeoutS} in its entry of ~/.gemini/config/mcp_config.json`
          : `agy mcp add ${id} ${addr}`,
    },
  ];
  return [
    `Add the ${name} MCP server${purpose ? ` ${purpose}` : ""}.`,
    "",
    `Address: ${address}  (streamable HTTP)`,
    "",
    ...tools.map((t) => line(t.tool, t.add(address))),
    line("Other tools", "add a streamable HTTP MCP server with that address."),
    ...(after ? ["", after] : []),
  ].join("\n");
}

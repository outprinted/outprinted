import { describe, expect, it } from "vitest";
import { mcpAddress } from "@platform/chat/mcpInvite.ts";
import { brand } from "../../shared/built";
import { forAgent } from "./agents";

const { name: NAME, id: ID } = brand();

describe("the message a person hands their own agent", () => {
  it("gives the address, each tool's command to add the server, and Codex and Antigravity how long to wait for a call", () => {
    expect(forAgent(mcpAddress("http://localhost:3300"))).toBe(`Add the ${NAME} MCP server so you can build CAD parts for me.

Address: http://localhost:3300/api/mcp  (streamable HTTP)

- Claude Code:  claude mcp add --transport http ${ID} http://localhost:3300/api/mcp
- Codex:        codex mcp add ${ID} --url http://localhost:3300/api/mcp, then tool_timeout_sec = 900 in its [mcp_servers.${ID}] of ~/.codex/config.toml
- opencode:     opencode mcp add --url http://localhost:3300/api/mcp ${ID}
- Antigravity:  agy mcp add ${ID} http://localhost:3300/api/mcp, then "timeoutSeconds": 900 in its entry of ~/.gemini/config/mcp_config.json
- Other tools:  add a streamable HTTP MCP server with that address.

Then call read_guide once, and open_document to start. Pass the document id
it returns with every later call.`);
  });
});

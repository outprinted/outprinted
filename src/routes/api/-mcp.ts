import { isDesktop } from "../../account/desktop";
import { fromAppAgent, handleMcpRequest } from "../../mcp/http";
import { brand } from "../../shared/built";
import { json } from "@platform/shared/response.ts";
import { setup } from "../../store/setup";

/**
 * The MCP server over streamable HTTP (`mcp.ts`): delegates through
 * `fromAppAgent` to bind in-app ACP turns, and on the desktop app refuses
 * external coding agents while "My own coding agents over MCP" is off.
 */
export async function answerMcp(request: Request): Promise<Response> {
  return fromAppAgent(request, async (agent) => {
    if (!agent.inApp && isDesktop() && !setup().tools) {
      return json({ error: `${brand().name}'s door for your own coding agents is off: turn on "My own coding agents over MCP" in ${brand().name}'s Settings.` }, 403);
    }
    return handleMcpRequest(request, agent);
  });
}

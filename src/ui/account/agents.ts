import { forAgent as inviteForAgent } from "@platform/chat/mcpInvite.ts";
import { brand } from "../../shared/built";
import { TOOL_TIMEOUT_S } from "../../shared/door";

/** Copyable MCP setup message for the app's streamable HTTP server (`@platform/chat/mcpInvite.ts`). */
export const forAgent = (address: string): string =>
  inviteForAgent(address, {
    id: brand().id,
    name: brand().name,
    timeoutS: TOOL_TIMEOUT_S,
    purpose: "so you can build CAD parts for me",
    after: "Then call read_guide once, and open_document to start. Pass the document id\nit returns with every later call.",
  });

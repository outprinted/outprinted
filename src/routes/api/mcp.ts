import { answerMcp } from "./-mcp";

/** The MCP server over streamable HTTP, inside the app (./-mcp.ts). */
export const HANDLERS = {
  GET: ({ request }: { request: Request }) => answerMcp(request),
  POST: ({ request }: { request: Request }) => answerMcp(request),
  DELETE: ({ request }: { request: Request }) => answerMcp(request),
};

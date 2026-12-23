import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { knownHarness } from "@platform/agent/resolve.ts";
import { asInput } from "@platform/desktop/quiet.ts";
import { counted } from "../account/counts";
import { brand } from "../shared/built";
import { registerAppTools } from "./appTools";
import { createContext, type McpServerOptions } from "./context";
import { beating } from "./heartbeat";
import { instructions } from "./instructions";
import { registerPrompts } from "./prompts";
import { registerTools } from "./tools";

/**
 * MCP server wiring entry point (mounted per-request over streamable HTTP in
 * `src/mcp/http.ts`). Registers model tools, optional MCP App view tools, and
 * prompts/resources against the document store.
 */

export type { McpServerOptions } from "./context";

/** The agent that calls, as it is counted: one the app knows, its own in the app, or another. */
const countedAs = (client: string, inApp?: true): string => (inApp ? "app" : (knownHarness(client) ?? "other").toLowerCase().replaceAll(" ", "-"));

/** The tools an agent's `toolMeta` (agents.ts) marks to load from the first request; the rest wait behind the agent's tool search, found by name when a request needs them. */
const CORE_TOOLS = new Set(["build_project", "look", "library_docs", "inspect_file", "set_param", "read_guide"]);

export function createMcpServer(opts: McpServerOptions): McpServer {
  const base = opts.appUrl.replace(/\/+$/, "");
  // The app's own coding agent is told how to work by its opening and core guide (agent/cad.ts acpConfig), not by a client's start here: open_document, its link.
  const server = new McpServer({ name: brand().id, version: "1.1.0" }, opts.inApp ? {} : { instructions: instructions(base) });

  // Apply core-tool `_meta`, server-internal disabled tools, the heartbeat of a long call, a call's being input, and its count uniformly across all registrations.
  const off = new Set(opts.off);
  const register = server.registerTool.bind(server);
  server.registerTool = ((...[name, config, run]: Parameters<typeof register>) => {
    // The context is a handler's last argument, after the arguments where the tool takes any.
    const handler = run as (...a: unknown[]) => ReturnType<typeof run>;
    const tallied = async (...a: unknown[]) => {
      counted(`tool.${name}`);
      counted(`agent.${countedAs(ctx.client().name, opts.inApp)}`);
      let ok = false;
      try {
        const answer = await handler(...a);
        ok = !(answer as { isError?: boolean }).isError;
        return answer;
      } finally {
        if (!ok) counted(`tool.${name}.failed`);
      }
    };
    const call = ((...a: unknown[]) => asInput(() => beating(a.at(-1) as ServerContext, () => tallied(...a)))) as typeof run;
    const meta = opts.toolMeta && CORE_TOOLS.has(name) ? { ...config._meta, ...opts.toolMeta } : config._meta;
    const tool = register(name, meta ? { ...config, _meta: meta } : config, call);
    if (off.has(name)) tool.disable();
    return tool;
  }) as typeof server.registerTool;

  const ctx = createContext(server, opts, base);
  registerTools(server, ctx, opts);
  if (ctx.mcpApp) registerAppTools(server, ctx);
  registerPrompts(server, ctx, opts);

  return server;
}

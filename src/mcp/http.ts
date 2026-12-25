import { createMcpHandler, type Implementation } from "@modelcontextprotocol/server";
import { answeredHosts, hostAnswered } from "@platform/shared/hosts.ts";
import { perProcess } from "@platform/shared/process.ts";
import { setup } from "../store/setup";
import { createMcpServer, type McpServerOptions } from "./server";

/**
 * The MCP server over streamable HTTP (`/api/mcp`). Each request stands alone
 * (no `Mcp-Session-Id`) and runs a fresh server instance against this process's
 * documents. GET returns 405 because the server pushes nothing unasked.
 * In-app coding agents running over ACP pass `docId`, `toolMeta`, `appUrl`, and
 * `inApp` via `fromAppAgent`.
 */

/** The client as its request's User-Agent names it, by the first product there: "claude-code/2.1.300 (cli)" is claude-code 2.1.300. */
function namedBy(request: Request): Implementation | undefined {
  const [, name, version] = /^([^\s/]+)\/(\S+)/.exec(request.headers.get("user-agent") ?? "") ?? [];
  return name ? { name, version } : undefined;
}

/**
 * The address a client reached the server by, respecting X-Forwarded-Proto
 * (e.g. local HTTPS proxy). Only the scheme is read from the header; the host
 * is already checked by `fromOutside`.
 */
function reachedAt(request: Request): string {
  const url = new URL(request.url);
  const scheme = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (scheme === "https" || scheme === "http") url.protocol = `${scheme}:`;
  return url.origin;
}

/**
 * The address a client's links are at, reached at `reached`: the one
 * APP_LINKS names where `reached` is this machine's own, which opens on no
 * other device the person reads the conversation on. A name without its
 * scheme is one over HTTPS.
 */
function linksAt(reached: string): string {
  const named = process.env.APP_LINKS?.trim();
  if (!named || !hostAnswered(new URL(reached).host, answeredHosts(""))) return reached;
  const address = /^https?:\/\//i.test(named) ? named : `https://${named}`;
  return URL.canParse(address) ? new URL(address).origin : reached;
}

/** Beta tools kept hidden over `/api/mcp` until Labs is enabled in Settings. */
const LABS_TOOLS = ["check_physics", "check_load"] as const;

/** A request answered here, by a server made for it, its links at `appUrl` where the agent it is from says the page is. */
function served(request: Request, agent: ForAgent = {}): Promise<Response> {
  const reached = reachedAt(request);
  const appUrl = agent.appUrl ?? linksAt(reached);
  const labsOff = setup().labs ? [] : LABS_TOOLS;
  const off = agent.off?.length || labsOff.length ? [...(agent.off ?? []), ...labsOff] : undefined;
  return createMcpHandler(() => createMcpServer({ appUrl, ...(appUrl === reached ? {} : { ownUrl: reached }), client: namedBy(request), off, toolMeta: agent.toolMeta, answered: agent.answered, ...(agent.docId ? { docId: agent.docId } : {}), ...(agent.reader ? { reader: agent.reader } : {}), ...(agent.inApp ? { inApp: true as const } : {}) })).fetch(request);
}

/** What a coding agent's request brings from the turn it acts for. */
export interface ForAgent {
  off?: string[];
  toolMeta?: McpServerOptions["toolMeta"];
  appUrl?: string;
  answered?: McpServerOptions["answered"];
  inApp?: true;
  docId?: string;
  reader?: string;
}

type FromAppAgent = (request: Request, answer: (agent: ForAgent) => Promise<Response>) => Promise<Response>;

const appAgentSlot = perProcess<{ current: FromAppAgent }>("mcp-from-app-agent", () => ({
  current: (_request, answer) => answer({}),
}));

/** Registers ACP request binding from `src/agent/`. */
export function registerFromAppAgent(fn: FromAppAgent): void {
  appAgentSlot.current = fn;
}

export const fromAppAgent = (request: Request, answer: (agent: ForAgent) => Promise<Response>): Promise<Response> => appAgentSlot.current(request, answer);

export async function handleMcpRequest(request: Request, agent: ForAgent = {}): Promise<Response> {
  return served(request, request.method === "POST" ? agent : {});
}

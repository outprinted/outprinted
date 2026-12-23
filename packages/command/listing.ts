import type { Client, Params, Request } from "./wire.ts";

/**
 * What an app's MCP server says of itself before any tool runs: its
 * greeting, and its lists of tools, prompts and resources, the same for
 * every client and until the app is another version. Taken from a server
 * and kept, so the bridge (bridge.ts) can answer an agent that starts while
 * the app does not run, or was never downloaded. Both ways the protocol has
 * of asking are kept, as the server answers each in its own shape.
 */
export interface Listing {
  /** The app's version it is of. */
  readonly version: string;
  /** The app's address as its words name it, which is another where the app is at another. */
  readonly origin: string;
  /** The protocol versions `initialize` opens a session of, the server's own choice first. */
  readonly sessions: readonly string[];
  /** Each answer in a session, by its method. */
  readonly session: Answers;
  /** Each answer to a request that says its protocol version itself, by its method. */
  readonly alone: Answers;
}

type Answers = Readonly<Record<string, object>>;

/** The methods that list, and what each answer has its list as. */
const LISTS_AS: Readonly<Record<string, string>> = { "tools/list": "tools", "prompts/list": "prompts", "resources/list": "resources", "resources/templates/list": "resourceTemplates" };
const LISTS = Object.keys(LISTS_AS);
const GREETS = "initialize";
const DISCOVERS = "server/discover";

/** The methods a listing answers. */
export const LISTED: ReadonlySet<string> = new Set([GREETS, DISCOVERS, ...LISTS]);

/** The versions of the protocol whose sessions are asked for, the newest first; what a server does not open is not kept. */
const SESSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** The version a request that opens no session names. */
const ALONE = "2026-07-28";

const ASKER: Client = { name: "listing", version: "1" };

/** Asks a server one request, in a session of `session`'s version or alone: its answer's result. Throws where it answers none. */
export type Ask = (request: Request, session: string) => Promise<object>;

/** Everything a server says of itself, asked of it one by one. */
export async function takeListing(ask: Ask, of: Pick<Listing, "version" | "origin">): Promise<Listing> {
  let id = 0;
  const asked = (method: string, params: Params, session: string) => ask({ jsonrpc: "2.0", id: (id += 1), method, params }, session);
  const all = async (methods: readonly string[], params: Params, session: string): Promise<Answers> =>
    Object.fromEntries(await Promise.all(methods.map(async (method) => [method, await asked(method, params, session)] as const)));

  const greetings = await Promise.all(SESSIONS.map((version) => asked(GREETS, { protocolVersion: version, capabilities: {}, clientInfo: ASKER }, version) as Promise<{ protocolVersion?: unknown }>));
  const sessions = SESSIONS.filter((version, i) => greetings[i]!.protocolVersion === version);
  if (!sessions.length) throw new Error(`the server opens a session of none of ${SESSIONS.join(", ")}`);
  const alone: Params = { _meta: { "io.modelcontextprotocol/protocolVersion": ALONE, "io.modelcontextprotocol/clientInfo": ASKER, "io.modelcontextprotocol/clientCapabilities": {} } };
  const [inSession, onItsOwn] = await Promise.all([all(LISTS, {}, sessions[0]!), all([DISCOVERS, ...LISTS], alone, sessions[0]!)]);
  return { ...of, sessions, session: { [GREETS]: greetings[SESSIONS.indexOf(sessions[0]!)]!, ...inSession }, alone: onItsOwn };
}

/** A listing as it was kept, where `kept` is one. */
export function listingOf(kept: Readonly<Record<string, unknown>>): Listing | undefined {
  const { version, origin, sessions, session, alone } = kept as Partial<Listing>;
  const answers = (of: Answers | undefined, methods: readonly string[]) => typeof of === "object" && of !== null && methods.every((method) => typeof of[method] === "object");
  return typeof version === "string" && typeof origin === "string" && Array.isArray(sessions) && sessions.length && answers(session, [GREETS, ...LISTS]) && answers(alone, [DISCOVERS, ...LISTS])
    ? { version, origin, sessions, session: session!, alone: alone! }
    : undefined;
}

/** What `listing` answers `request` with, the app being at `origin`: a result; the protocol versions there are, where it names another; undefined where a request of its kind is not answered. */
export function answerOf(listing: Listing, request: Request, version: string | undefined, origin: string): { readonly result: object } | { readonly supported: readonly string[] } | undefined {
  if (version !== undefined) {
    const { supportedVersions = [] } = listing.alone[DISCOVERS] as { supportedVersions?: readonly string[] };
    if (!supportedVersions.includes(version)) return { supported: supportedVersions };
  }
  const result = (version === undefined ? listing.session : listing.alone)[request.method];
  if (!result) return undefined;
  if (request.method !== GREETS && request.method !== DISCOVERS) return { result };
  const here = JSON.parse(JSON.stringify(result).replaceAll(listing.origin, origin)) as object;
  if (request.method === DISCOVERS) return { result: here };
  const asked = request.params?.protocolVersion;
  return { result: { ...here, protocolVersion: typeof asked === "string" && listing.sessions.includes(asked) ? asked : listing.sessions[0] } };
}

/** `listing` with nothing listed, and nothing said of it as it greets. */
export function emptied(listing: Listing): Listing {
  const none = (answers: Answers) => Object.fromEntries(Object.entries(answers).map(([method, answer]) => [method, { ...answer, ...(LISTS_AS[method] ? { [LISTS_AS[method]]: [] } : { instructions: undefined }) }]));
  return { ...listing, session: none(listing.session), alone: none(listing.alone) };
}

/** What a server may say has changed (`notifications/<kind>/list_changed`), and the lists of each. */
const KINDS = { tools: ["tools/list"], prompts: ["prompts/list"], resources: ["resources/list", "resources/templates/list"] } as const;
export type Kind = keyof typeof KINDS;

/** The kinds whose lists `now` has other than `before`. */
export function changedIn(before: Listing, now: Listing): Kind[] {
  const said = (listing: Listing, kind: Kind) => JSON.stringify(KINDS[kind].map((method) => listing.session[method]));
  return (Object.keys(KINDS) as Kind[]).filter((kind) => said(before, kind) !== said(now, kind));
}

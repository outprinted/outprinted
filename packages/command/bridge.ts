import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { appPort, readJson, runtimePaths, writeJson } from "@platform/desktop/home.ts";
import { compareVersions } from "@platform/desktop/version.ts";
import { brand } from "@platform/shared/built.ts";
import { answerOf, changedIn, emptied, type Kind, LISTED, type Listing, listingOf, takeListing } from "./listing.ts";
import { type App, NotAnswering } from "./running.ts";
import { type Client, clientOf, headersOf, type Id, lines, objectOf, post, type Request, versionOf } from "./wire.ts";

/**
 * An app's MCP server over stdio, as a coding agent starts one: every tool
 * call is taken to the app on this computer over HTTP, which is started
 * where it does not run. What the server says of itself is answered whether
 * it runs or not, from what it last said (listing.ts), so an agent that
 * never calls a tool starts nothing. A call that comes while the app starts
 * waits for it, and where that takes long, as the first time, when it is
 * downloaded, is answered with how far it is, to be made again.
 */

/** How long a call waits for the app before it is answered with how far that is: less than the minute some agents give a call. */
const WAIT_MS = 45_000;

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const PARSE_ERROR = -32700;
const UNSUPPORTED_VERSION = -32022;

/** Where a note says which subscription it is of. */
const SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";
const KINDS: readonly Kind[] = ["tools", "prompts", "resources"];

export interface BridgeInput {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  /** The app's home folder. */
  readonly home: string;
  /** The app its calls are taken to. */
  readonly app: App;
  /** Whether the agent, by the name it gives, has the app's tools from elsewhere, and so is told of none here: asked once, as it first asks for them. */
  readonly elsewhere?: (client: Client | undefined) => boolean;
  /** What the server of this program's own version says of itself, until the one here is asked. */
  readonly shipped: Listing;
  /** Has the app let this computer's agents in, where the person never said whether to; false where they said no. */
  readonly letIn: (origin: string) => Promise<boolean>;
  readonly waitMs?: number;
}

/** Answer the agent on `input` and `output` until it ends its side. */
export function bridge({ input, output, home, app, elsewhere = () => false, shipped, letIn, waitMs = WAIT_MS }: BridgeInput): Promise<void> {
  const { name } = brand();
  const file = join(runtimePaths(home).dir, "listing.json");
  /** What is under way, each ended where the agent cancels it. */
  const asked = new Map<Id, AbortController>();
  /** The agent's subscriptions, by their requests: the kinds of change it is told of on each. */
  const subscriptions = new Map<Id, readonly Kind[]>();
  let client: Client | undefined;
  /** Whether it has the app's tools from elsewhere, once it asked for them. */
  let away: boolean | undefined;
  /** The protocol version of the agent's session, once it opened one. */
  let session: string | undefined;
  /** What the agent was last told of the server. */
  let given: Listing | undefined;

  const write = (message: string) => void output.write(`${message}\n`);
  const send = (message: object) => write(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const refuse = (id: Id | null, code: number, message: string, data?: object) => send({ id, error: { code, message, ...(data ? { data } : {}) } });

  const headers = (request: Request) => headersOf(request, session ?? shipped.sessions[0]!, client);
  const ask = async (origin: string, request: Request, version: string): Promise<object> => {
    let result: unknown;
    const ended = await post(origin, request, { ...headers(request), "mcp-protocol-version": versionOf(request) ?? version }, AbortSignal.timeout(waitMs), (message) => (result = objectOf(message)?.result ?? result));
    if (typeof result !== "object" || result === null) throw new Error(`${request.method} was ${ended.how}`);
    return result;
  };

  /** What the server says of itself: as the app here says it where it runs, asked once a version, else as last kept, or as shipped where that is newer. */
  const listing = async (): Promise<Listing> => {
    if (away) return emptied(shipped);
    const kept = listingOf(readJson(file));
    const now = await app.now();
    if (now?.state.state === "ready") {
      try {
        const about = await fetch(`${now.origin}/api/about`, { signal: AbortSignal.timeout(waitMs) });
        const { version } = (await about.json()) as { version: string };
        if (kept?.version === version) return kept;
        const taken = await takeListing((request, opened) => ask(now.origin, request, opened), { version, origin: now.origin });
        try {
          writeJson(file, taken);
        } catch {
          // A home that cannot be written: asked again the next time.
        }
        return taken;
      } catch {
        // It lets no agent in, or stopped as it was asked: what is known of it answers.
      }
    }
    return kept && compareVersions(kept.version, shipped.version) > 0 ? kept : shipped;
  };

  /** Tell the agent what the server says otherwise of itself than it was told: an app that started since may be another version. */
  const tellChanges = async () => {
    if (!given) return;
    const now = await listing();
    const kinds = changedIn(given, now);
    given = now;
    for (const kind of kinds) {
      const method = `notifications/${kind}/list_changed`;
      if (session) send({ method });
      for (const [id, of] of subscriptions) if (of.includes(kind)) send({ method, params: { _meta: { [SUBSCRIPTION]: id } } });
    }
  };

  const subscribe = (request: Request) => {
    const wanted = request.params?.notifications as Record<string, unknown> | undefined;
    if (typeof wanted !== "object" || wanted === null) return refuse(request.id, INVALID_PARAMS, "Invalid params: notifications says what to be told of");
    const kinds = KINDS.filter((kind) => wanted[`${kind}ListChanged`] === true);
    const of = { [SUBSCRIPTION]: request.id };
    send({ method: "notifications/subscriptions/acknowledged", params: { notifications: Object.fromEntries(kinds.map((kind) => [`${kind}ListChanged`, true])), _meta: of } });
    if (kinds.length) subscriptions.set(request.id, kinds);
    else send({ id: request.id, result: { resultType: "complete", _meta: of } });
  };

  /** The answer to a request the server did not answer, in words the agent's model reads where it called a tool. */
  const answerFor = (request: Request, words: string) =>
    request.method === "tools/call"
      ? send({ id: request.id, result: { ...(versionOf(request) ? { resultType: "complete" } : {}), content: [{ type: "text", text: words }], isError: true } })
      : refuse(request.id, INTERNAL_ERROR, words);

  const notAnswering = (why: NotAnswering) =>
    why.failed ? `${name} did not start, so nothing ran. ${why.message}. Its log is ${runtimePaths(home).appLog}.` : `${name} is getting ready on this computer, so nothing ran yet. ${why.message}. Call this again in a moment.`;

  /** Take a request to the server, started where it does not run, and its answer to the agent. */
  const take = async (request: Request, signal: AbortSignal) => {
    const until = Date.now() + waitMs;
    const token = request.params?._meta?.progressToken;
    let notes = 0;
    let noted = "";
    const told = (doing: string) => {
      if (token === undefined || doing === noted || signal.aborted) return;
      noted = doing;
      notes += 1;
      // Always more than the note before, and less than the server's own, which count seconds from 1.
      send({ method: "notifications/progress", params: { progressToken: token, progress: notes / (notes + 1), message: doing } });
    };
    for (let letInAsked = false; ; ) {
      const origin = await app.answering({ until, signal, told });
      const ended = await post(origin, request, headers(request), signal, (message) => signal.aborted || write(message));
      if (signal.aborted || ended.how === "answered") return;
      if (ended.how === "cut") return answerFor(request, `${name} stopped before it answered, so this may have been done or not: look at what is there before you call it again.`);
      if (ended.how === "refused") {
        if (ended.status !== 403 || letInAsked || !(await letIn(origin))) return answerFor(request, ended.words);
        letInAsked = true;
      } else {
        // Between the two servers of an update, say: nothing began on it.
        if (Date.now() >= until) throw new NotAnswering("It is starting again", false);
        await pause(300, undefined, { signal });
      }
    }
  };

  const answer = async (request: Request, signal: AbortSignal) => {
    client = clientOf(request) ?? client;
    const version = versionOf(request);
    if (request.method === "ping") return send({ id: request.id, result: {} });
    if (request.method === "subscriptions/listen" && version !== undefined) return subscribe(request);
    away ??= elsewhere(client);
    if (!LISTED.has(request.method)) {
      if (away) return refuse(request.id, METHOD_NOT_FOUND, "Method not found");
      await take(request, signal);
      return void tellChanges().catch(() => {});
    }
    const now = await listing();
    const { port } = readJson(runtimePaths(home).front);
    const said = answerOf(now, request, version, `http://127.0.0.1:${typeof port === "number" ? port : appPort()}`);
    if (!said) return refuse(request.id, METHOD_NOT_FOUND, "Method not found");
    if ("supported" in said) return refuse(request.id, UNSUPPORTED_VERSION, `Unsupported protocol version: ${version}`, { supported: said.supported, requested: version });
    given = now;
    if (request.method === "initialize") session = (said.result as { protocolVersion: string }).protocolVersion;
    send({ id: request.id, result: said.result });
  };

  const heard = (line: string) => {
    if (!line.trim()) return;
    const message = objectOf(line) as (Partial<Request> & { readonly params?: { readonly requestId?: Id } }) | undefined;
    if (!message) return /^\s*\[/.test(line) ? refuse(null, INVALID_REQUEST, "Invalid request: one message a line") : refuse(null, PARSE_ERROR, "Parse error");
    if (message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      if (id === undefined) return;
      subscriptions.delete(id);
      return asked.get(id)?.abort();
    }
    // The agent's other notes, and its answers: the server keeps no session to tell them to, and asks it nothing.
    if (typeof message.method !== "string" || (typeof message.id !== "string" && typeof message.id !== "number")) return;
    const request = message as Request;
    const cancel = new AbortController();
    asked.set(request.id, cancel);
    void answer(request, cancel.signal)
      .catch((error: unknown) => {
        if (cancel.signal.aborted) return;
        answerFor(request, error instanceof NotAnswering ? notAnswering(error) : `${name}'s command went wrong: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => asked.delete(request.id));
  };

  return new Promise((resolve) => {
    const end = () => {
      for (const cancel of asked.values()) cancel.abort();
      resolve();
    };
    input.setEncoding("utf8");
    input.on("data", lines(heard)).on("end", end).on("close", end).on("error", end);
    // The agent gone without a word: its side of the pipe closed.
    output.on("error", end);
  });
}

import * as NodeHttp from "node:http";

/**
 * One MCP request at a time taken to an app's server over streamable HTTP,
 * and its answer read as it comes. By Node's own client, as `fetch` ends an
 * answer that says nothing for five minutes, which a long build may not.
 */

export type Id = string | number;

export type Params = Readonly<Record<string, unknown>> & { readonly _meta?: Readonly<Record<string, unknown>> };

export interface Request {
  readonly jsonrpc: "2.0";
  readonly id: Id;
  readonly method: string;
  readonly params?: Params;
}

/** Who asks, as a client names itself. */
export interface Client {
  readonly name: string;
  readonly version?: string;
}

/** Where a request names its protocol version and its client, in the protocol that opens no session: each request says it all. */
const VERSION = "io.modelcontextprotocol/protocolVersion";
const CLIENT = "io.modelcontextprotocol/clientInfo";

/** The protocol version `request` names, where it opens no session; undefined for one of a session `initialize` opened. */
export function versionOf(request: Request): string | undefined {
  const named = request.params?._meta?.[VERSION];
  return typeof named === "string" && request.method !== "initialize" ? named : undefined;
}

/** The client `request` names, where it does: in itself, or as `initialize` opens a session. */
export function clientOf(request: Request): Client | undefined {
  const named = (request.method === "initialize" ? request.params?.clientInfo : request.params?._meta?.[CLIENT]) as Partial<Client> | undefined;
  return typeof named?.name === "string" ? { name: named.name, ...(typeof named.version === "string" ? { version: named.version } : {}) } : undefined;
}

/** What a request acts on, by its method, which the protocol has in a header too where each request says it all. */
const ACTS_ON: Readonly<Record<string, string>> = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri", "tasks/get": "taskId", "tasks/update": "taskId", "tasks/cancel": "taskId" };

/** A header's value as the protocol writes it: as it is where it is plain ASCII, else in base64, marked as such. */
function headerValue(value: string): string {
  const plain = /^[!-~](?:[ -~\t]*[!-~])?$/.test(value) && !/^=\?base64\?.*\?=$/.test(value);
  return plain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** A client's name or version as a User-Agent has one: a word. */
const word = (text: string) => text.replace(/[^!-.0-~]+/g, "-") || "0";

/** The headers `request` goes with, from `client`, `session` being the protocol version `initialize` settled on. */
export function headersOf(request: Request, session: string, client: Client | undefined): Record<string, string> {
  const version = versionOf(request);
  const on = request.params?.[ACTS_ON[request.method] ?? ""];
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": version ?? session,
    ...(version ? { "mcp-method": request.method, ...(typeof on === "string" ? { "mcp-name": headerValue(on) } : {}) } : {}),
    ...(client ? { "user-agent": `${word(client.name)}/${word(client.version ?? "")}` } : {}),
  };
}

/** Gives each line of the text that comes, whole. A line of a picture's megabytes comes in many pieces, joined once. */
export function lines(each: (line: string) => void): (text: string) => void {
  let begun: string[] = [];
  return (text) => {
    let from = 0;
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", from)) {
      const line = [...begun, text.slice(from, end)].join("");
      begun = [];
      from = end + 1;
      each(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    if (from < text.length) begun.push(text.slice(from));
  };
}

/** Gives the data of each event of an event stream. */
export function events(each: (data: string) => void): (text: string) => void {
  let data: string[] = [];
  return lines((line) => {
    if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5));
    else if (line === "" && data.length) {
      each(data.join("\n"));
      data = [];
    }
  });
}

/** `text` as an object of JSON, where it is one. */
export function objectOf(text: string): Record<string, unknown> | undefined {
  try {
    const read: unknown = JSON.parse(text);
    return typeof read === "object" && read !== null && !Array.isArray(read) ? (read as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How a request ended: `answered`; `unreached`, no server having begun on it, so it can be sent again; `cut` before its
 * answer, so it may have done what it asked; or `refused` by the app itself, in its words.
 */
export type Ended = { readonly how: "answered" | "unreached" | "cut" } | { readonly how: "refused"; readonly status: number; readonly words: string };

/** Take `request` to the app's server at `origin`, and give each message that comes of it to `each`, as the server wrote it. */
export function post(origin: string, request: Request, headers: Readonly<Record<string, string>>, signal: AbortSignal, each: (message: string) => void): Promise<Ended> {
  return new Promise((resolve) => {
    let answered = false;
    const take = (text: string) => {
      const message = objectOf(text);
      if (message?.jsonrpc !== "2.0") return false;
      if (!("method" in message)) answered = true;
      // The error of a request the server could not read names none: an agent would wait on for its own.
      each("method" in message || message.id === request.id ? text : JSON.stringify({ ...message, id: request.id }));
      return true;
    };
    const over = () => resolve({ how: answered ? "answered" : "cut" });
    const body = Buffer.from(JSON.stringify(request), "utf8");
    // A connection of its own: one kept from before may be closed by the server just as it is used again.
    const sent = NodeHttp.request(`${origin}/api/mcp`, { method: "POST", agent: false, headers: { ...headers, "content-length": body.length }, signal }, (response) => {
      response.setEncoding("utf8");
      response.on("error", over).on("close", over);
      if (response.headers["content-type"]?.startsWith("text/event-stream")) return void response.on("data", events(take));
      const parts: string[] = [];
      response
        .on("data", (part: string) => parts.push(part))
        .on("end", () => {
          const text = parts.join("");
          // The front's own, in the server's place (@platform/desktop/front.ts): it says to try again only of a request no server began on.
          if (response.statusCode === 503) return resolve({ how: response.headers["retry-after"] === undefined ? "cut" : "unreached" });
          if (take(text)) return resolve({ how: "answered" });
          const said = objectOf(text)?.error;
          resolve({ how: "refused", status: response.statusCode ?? 0, words: typeof said === "string" ? said : `It answered ${response.statusCode}.` });
        });
    });
    sent.on("error", (error: NodeJS.ErrnoException) => resolve({ how: error.code === "ECONNREFUSED" ? "unreached" : answered ? "answered" : "cut" }));
    sent.end(body);
  });
}

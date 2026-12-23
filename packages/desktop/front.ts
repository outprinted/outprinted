import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { hostAnswered } from "@platform/shared/hosts.ts";
import type { Door, DoorOpen } from "./app.ts";
import { brand } from "@platform/shared/built.ts";
import { type AppState, EVENTS, RETRY, STATE, type Told, UPDATE, type UpdateAsked, type UpdateState, UPDATING_HEADER } from "./protocol.ts";
import { handOn } from "./proxy.ts";

const REPORT = "/api/desktop/report";

/**
 * The app's address, held by the launcher itself: 127.0.0.1 on the app's port
 * (47123, or `<ID>_PORT`), proxying requests and WebSockets to whichever
 * server runs now (local or WSL) so the page's origin stays stable across
 * moves and updates. While no server answers, serves a progress page and
 * `EVENTS` SSE updates, as protocol.ts names them for the page too, and
 * answers the app's own doors (app.ts `Door`), how the app is (`STATE`) and
 * what a page asks of the app's updates (`UPDATE`) whatever runs. A request
 * that comes while the server rests starts it (`wake`).
 */

export interface Front {
  /** The app's origin, as the person's browser has it. */
  readonly origin: string;
  /** The server every request goes to from now, by its origin; none while none answers. Every connection to the one before let go. */
  readonly to: (server: string | undefined) => void;
  /** What pages are told, and what the front answers with meanwhile. */
  readonly tell: (told: Omit<Told, "update">) => void;
  /** Where the app's updates stand, which every page is told with all else from now. */
  readonly update: (state: UpdateState) => void;
  /** How many pages listen. */
  readonly listening: () => number;
  /** Whether a page listens within `ms`: one already, or one that comes. */
  readonly heard: (ms: number) => Promise<boolean>;
  readonly close: () => Promise<void>;
}

export interface FrontInput {
  /** The port to hold: the app's, else the one before, else any. */
  readonly port: number;
  readonly before?: number;
  readonly log: (line: string) => void;
  /** What the front says where no server answers, as a page's words. */
  readonly waiting: () => string;
  /** Whether the server rests, which a request ends. */
  readonly resting?: () => boolean;
  /** Start the server that rests, or that a request before this one woke, and wait for it to answer or fail; undefined where it neither rests nor wakes. */
  readonly wake?: () => Promise<void> | undefined;
  /** A line more at the foot of its page, where there is one: that a start that fails is reported (core.ts). */
  readonly note?: () => string | undefined;
  /** The brand's icon (SVG), the app's tab's, shown as its page's tab's; none, the browser's own. */
  readonly icon?: string;
  /** The app's routes the front answers itself. */
  readonly doors?: readonly Door[];
  /** Path to the launcher log file, included when copying failure details from the failed-start page. */
  readonly logFile?: string;
  /** Trigger a startup retry from the failed-start page. */
  readonly onRetry?: () => void;
  /** Explicitly send a scrubbed startup failure report from the failed-start page when a receiver is configured. */
  readonly onReport?: () => Promise<boolean>;
  /** Do what a page asks of the app's updates; false where the app takes none. */
  readonly onUpdate?: (asked: UpdateAsked) => boolean;
}

/** What a page asked of the updates, from its body; none where it is nothing the app does. */
function updateAsked(body: string): UpdateAsked | undefined {
  try {
    const said = JSON.parse(body) as { do?: unknown; stopTurn?: unknown; on?: unknown } | null;
    if (said?.do === "check") return { do: "check" };
    if (said?.do === "install") return { do: "install", stopTurn: said.stopTurn === true };
    if (said?.do === "automatic" && typeof said.on === "boolean") return { do: "automatic", on: said.on };
  } catch {
    // No JSON.
  }
  return undefined;
}

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const safeJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");
const FRAME_HEADERS = { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" } as const;

/** The app's port held, for the server that runs to answer it. */
export async function startFront(input: FrontInput): Promise<Front> {
  let target: { host: string; port: number } | undefined;
  let told: Omit<Told, "update"> = {};
  let update: UpdateState | undefined;
  /** The connections to the server now: let go as another takes its place. */
  const upstream = new Set<NodeNet.Socket>();
  const listeners = new Set<NodeHttp.ServerResponse>();
  let agent = new NodeHttp.Agent({ keepAlive: true });

  const letGo = () => {
    agent.destroy();
    agent = new NodeHttp.Agent({ keepAlive: true });
    for (const socket of upstream) socket.destroy();
    upstream.clear();
  };
  const replyJson = (response: NodeHttp.ServerResponse, status: number, body: object) =>
    void response.writeHead(status, { ...FRAME_HEADERS, "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));

  // Validate Host on every launcher-handled endpoint so DNS rebinding cannot read events, a door's keys, or trigger actions.
  const rejectHost = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): boolean => {
    const host = request.headers.host;
    if (typeof host === "string" && hostAnswered(host)) return false;
    replyJson(response, 421, { error: "disallowed host" });
    return true;
  };

  const foreignSite = (request: NodeHttp.IncomingMessage): boolean => {
    const site = request.headers["sec-fetch-site"];
    return typeof site === "string" && site !== "same-origin" && site !== "none";
  };

  const sameOrigin = (request: NodeHttp.IncomingMessage): boolean => {
    const raw = request.headers.origin;
    if (!raw || raw === "null" || !URL.canParse(raw)) return false;
    const from = new URL(raw);
    if ((from.protocol !== "http:" && from.protocol !== "https:") || !hostAnswered(from.host)) return false;
    const host = request.headers.host;
    if (!host) return false;
    try {
      return new URL(`${from.protocol}//${host}`).host === from.host;
    } catch {
      return false;
    }
  };

  const wordsNow = () => (told.moving ? `Moving to ${told.moving.title}… ${told.moving.step}` : told.starting?.step ?? input.waiting());
  const forPage = (request: NodeHttp.IncomingMessage) => (request.headers.accept ?? "").includes("text/html");
  /** The answer in a server's place, which says to try again (`retry-after`) only of a request no server can have begun on (`reached`): one cut short may have done what it asked. */
  const waiting = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse, reached = false) => {
    const words = wordsNow();
    const page = forPage(request);
    response.writeHead(503, { ...FRAME_HEADERS, [UPDATING_HEADER]: encodeURIComponent(words), ...(reached ? {} : { "retry-after": "2" }), "cache-control": "no-store", "content-type": page ? "text/html; charset=utf-8" : "application/json" });
    response.end(
      page
        ? progressPage({ ...told, update }, words, {
            icon: input.icon,
            note: input.note?.(),
            logFile: input.logFile,
            canRetry: Boolean(input.onRetry),
            canReport: Boolean(input.onReport),
          })
        : JSON.stringify({ updating: words }),
    );
  };
  const send = (listener: NodeHttp.ServerResponse, now: Omit<Told, "update">) => void listener.write(`data: ${JSON.stringify({ ...now, update })}\n\n`);
  const events = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    if (rejectHost(request, response)) return;
    if (foreignSite(request)) return replyJson(response, 403, { error: "cross-site request refused" });
    response.writeHead(200, { ...FRAME_HEADERS, "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    send(response, told);
    listeners.add(response);
    response.on("close", () => listeners.delete(response));
  };

  const stateAsked = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    if (rejectHost(request, response)) return;
    if (foreignSite(request)) return replyJson(response, 403, { error: "cross-site request refused" });
    const percent = told.moving?.percent ?? told.starting?.percent;
    const state: AppState = {
      app: brand().id,
      ...(target
        ? { state: "ready" }
        : input.resting?.()
          ? { state: "resting" }
          : { state: told.starting?.failed ? "failed" : "starting", step: wordsNow(), ...(percent === undefined ? {} : { percent }) }),
    };
    replyJson(response, 200, state);
  };

  /** The doors, each opened once the front holds the app's address, by its path. */
  const doors = new Map<string, DoorOpen>();
  const doorAsked = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse, url: URL, door: DoorOpen) => {
    if (rejectHost(request, response)) return;
    const reply = (status: number, body: object) => replyJson(response, status, body);
    if (foreignSite(request)) return reply(403, { error: "A page of another site cannot ask this." });
    try {
      // Another port on localhost is still same-site: only this app's origin (loopback or answered Tailnet host) is the app's own.
      await door.answer(request, url, { sameOrigin: sameOrigin(request), reply });
    } catch (error) {
      input.log(`${url.pathname}: ${(error as Error).message}`);
      if (!response.headersSent) reply(500, { error: (error as Error).message });
    }
  };

  /** Whether a request for the launcher to do something is refused, and answered so: only a page of the app's own POSTs one. */
  const refused = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse): boolean => {
    if (rejectHost(request, response)) return true;
    if (foreignSite(request) || !sameOrigin(request)) replyJson(response, 403, { error: "A page of another site cannot ask this." });
    else if (request.method !== "POST") replyJson(response, 405, { error: `${request.method} is not answered here` });
    else return false;
    return true;
  };

  const retryAsked = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse, onRetry: () => void) => {
    if (refused(request, response)) return;
    onRetry();
    return replyJson(response, 200, { ok: true });
  };

  const updateAskedOf = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse, onUpdate: (asked: UpdateAsked) => boolean) => {
    if (refused(request, response)) return;
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body = (body + chunk).slice(0, 1_000)));
    request.on("end", () => {
      const asked = updateAsked(body);
      if (!asked) return replyJson(response, 400, { error: "Nothing the app's updates do." });
      const done = onUpdate(asked);
      replyJson(response, done ? 200 : 409, done ? { ok: true } : { error: "This app takes no updates." });
    });
  };

  const reportAsked = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse, onReport: () => Promise<boolean>) => {
    if (refused(request, response)) return;
    try {
      const sent = await onReport();
      return replyJson(response, sent ? 200 : 502, sent ? { ok: true } : { ok: false, error: "Could not send crash report." });
    } catch {
      return replyJson(response, 502, { ok: false, error: "Could not send crash report." });
    }
  };

  const server = NodeHttp.createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://front");
    } catch {
      return replyJson(response, 400, { error: "malformed request URL" });
    }
    if (rejectHost(request, response)) return;
    if (url.pathname === EVENTS) return events(request, response);
    if (url.pathname === STATE) return stateAsked(request, response);
    const door = doors.get(url.pathname);
    if (door) return void doorAsked(request, response, url, door);
    if (url.pathname === RETRY && input.onRetry) return retryAsked(request, response, input.onRetry);
    if (url.pathname === REPORT && input.onReport) return void reportAsked(request, response, input.onReport);
    if (url.pathname === UPDATE && input.onUpdate) return updateAskedOf(request, response, input.onUpdate);
    // The server rests: a page is shown how far its start is, and any other request, as a tool's call, waits for it.
    const woken = target ? undefined : input.wake?.();
    if (woken && !forPage(request)) return void woken.then(() => response.destroyed || onwards(request, response, url.pathname));
    onwards(request, response, url.pathname);
  });
  const onwards = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse, path: string) => {
    const at = target;
    if (!at) return waiting(request, response);
    const onward = handOn(
      request,
      response,
      { host: at.host, port: at.port, method: request.method, path: request.url, headers: request.headers, agent },
      (status, headers) => {
        if (status < 300) for (const open of doors.values()) open.passed?.(request.method, path);
        response.writeHead(status, headers);
      },
      (reached) => waiting(request, response, reached),
    );
    // A connection the agent keeps is handed to request after request: watched once, not once a request.
    onward.on("socket", (socket) => {
      if (upstream.has(socket)) return;
      upstream.add(socket);
      socket.once("close", () => upstream.delete(socket));
    });
  };
  // A socket (the page's on its document, a tool's): the request handed on as it came, and the two piped.
  server.on("upgrade", (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket, head: Buffer) => {
    const host = request.headers.host;
    if (typeof host !== "string" || !hostAnswered(host)) return void socket.destroy();
    if (foreignSite(request) || (request.headers.origin !== undefined && !sameOrigin(request))) return void socket.destroy();
    const at = target;
    if (!at) return void socket.destroy();
    const onward = NodeNet.connect(at.port, at.host, () => {
      const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
      for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
      onward.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) onward.write(head);
      onward.pipe(socket);
      socket.pipe(onward);
    });
    upstream.add(onward);
    const end = () => {
      onward.destroy();
      socket.destroy();
    };
    onward.once("close", () => (upstream.delete(onward), socket.destroy()));
    onward.on("error", end);
    socket.on("error", end);
    socket.once("close", () => onward.destroy());
  });
  server.keepAliveTimeout = 5_000;

  const listen = (port: number) =>
    new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
  // The app's port, else the one before, else any; with none named (0, the tests'), the one before, else any.
  const tried = [...new Set([...(input.port ? [input.port] : []), ...(input.before ? [input.before] : []), 0])];
  let held = false;
  for (const port of tried) if ((held = await listen(port))) break;
  if (!held) throw new Error("the app's port could not be held");
  const address = server.address();
  const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : input.port}`;
  input.log(`the app's address is ${origin}`);
  for (const door of input.doors ?? []) doors.set(door.path, door.open({ origin, log: input.log }));

  return {
    origin,
    to: (to) => {
      letGo();
      const url = to ? new URL(to) : undefined;
      target = url ? { host: url.hostname, port: Number(url.port) } : undefined;
    },
    // A move done or failed, or a server ready, is told once, to the pages listening now: the next thing said says it no more.
    tell: (now) => {
      told = now.moved || now.failed || now.ready ? {} : now;
      for (const listener of listeners) send(listener, now);
    },
    update: (state) => {
      if (JSON.stringify(state) === JSON.stringify(update)) return;
      update = state;
      for (const listener of listeners) send(listener, told);
    },
    listening: () => listeners.size,
    heard: async (ms) => {
      for (const until = Date.now() + ms; listeners.size === 0 && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 100));
      return listeners.size > 0;
    },
    close: async () => {
      await Promise.all([...doors.values()].map((open) => open.close?.()));
      letGo();
      for (const listener of listeners) listener.end();
      listeners.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ProgressPageOptions {
  readonly icon?: string;
  readonly note?: string;
  readonly logFile?: string;
  readonly canRetry?: boolean;
  readonly canReport?: boolean;
}

/**
 * The page the front answers a page's address with while no server does, in the app's look, its tab's icon the app's
 * (inline: /favicon.svg is the server's, which a page asks to tell whether it is back), its mark and name,
 * what it is doing, its step, its share and its bar, as the launcher tells them (`EVENTS`), and once the server is ready the page it opens (`ready`), or once a
 * move is done the page again. Below, the launcher's `note`, where it has one, and a button to the update there is: the app's own is on a page
 * a server that does not start never draws, and the update may be what fixes it.
 */
function progressPage(told: Told, words: string, options: ProgressPageOptions = {}): string {
  const { name, logo } = brand();
  const { icon, note, logFile, canRetry, canReport } = options;
  const percent = told.moving?.percent ?? told.starting?.percent;
  const failed = told.moving ? undefined : told.starting?.failed;
  const { update } = told;
  const title = told.moving ? `Moving to ${told.moving.title}…` : failed ? `${name} did not start` : "Getting ready";
  const buttons = [
    canRetry ? '<button type="button" id="retry" class="primary">Retry</button>' : "",
    '<button type="button" id="copy">Copy error</button>',
    canReport ? '<button type="button" id="report">Send crash report</button>' : "",
  ]
    .filter(Boolean)
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(name)}</title>${icon ? `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(icon)}">` : ""}
<style>
:root{color-scheme:dark}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0c0e;color:#eceae4;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif}
body::before{content:"";position:fixed;top:0;left:0;right:0;height:env(titlebar-area-height,0px);box-sizing:border-box;border-bottom:min(1px,env(titlebar-area-height,0px)) solid #262a31;background:#121418;app-region:drag}
main{width:min(30rem,90vw);padding:1.75rem 2rem;border:1px solid #262a31;border-radius:.75rem;background:#121418}
header{display:flex;align-items:center;gap:.5rem;margin-bottom:1.5rem}header svg{width:22px;height:22px;color:#57b6f5;flex:none}header svg .foreground{fill:#eceae4}header span{font-weight:600;font-size:17px;letter-spacing:-.01em}
h1{margin:0 0 .25rem;font-size:1.25rem;font-weight:600}.row{display:flex;justify-content:space-between;gap:1rem;color:#a3a5ab}.row b{font-weight:500;color:#eceae4;font-variant-numeric:tabular-nums}
.bar{height:4px;margin:.75rem 0 1rem;border-radius:4px;background:#20242b;overflow:hidden}.bar>i{display:block;height:100%;border-radius:4px;background:#57b6f5;transition:width .3s}
.bar.unknown>i{width:33%;animation:slide 1.4s ease-in-out infinite}@keyframes slide{0%{margin-left:-33%}100%{margin-left:100%}}
.failed .bar{display:none}.failed .row{margin-bottom:1rem;color:#eceae4}
.actions{display:none;flex-wrap:wrap;gap:.5rem;margin-top:1.25rem}.failed .actions{display:flex}
button{appearance:none;border:1px solid #2e333c;border-radius:.5rem;background:#1a1d24;color:#eceae4;font:500 14px/1.2 inherit;padding:.55rem .9rem;cursor:pointer;transition:background .15s,border-color .15s}
button:hover:not(:disabled){background:#232832;border-color:#3d4450}
button.primary{background:#57b6f5;border-color:#57b6f5;color:#0b0c0e}button.primary:hover:not(:disabled){background:#76c4f7;border-color:#76c4f7}
button:disabled{opacity:.6;cursor:default}
#update{display:block;margin-top:1.25rem}#update[hidden]{display:none}#not-updated{display:block;margin-top:.5rem;color:#eceae4}#not-updated:empty{display:none}
small{color:#7a7d85}#reports{display:block;margin-top:.75rem;font-size:13px}
</style></head>
<body><main${failed ? ' class="failed"' : ""}>
<header><svg viewBox="${logo.viewBox}" aria-hidden="true">${logo.body}</svg><span>${escape(name)}</span></header>
<h1 id="title">${escape(title)}</h1>
<div class="row"><span id="step">${escape(words)}</span><b id="percent">${percent === undefined ? "" : `${percent}%`}</b></div>
<div id="bar" class="bar${percent === undefined ? " unknown" : ""}" role="progressbar" aria-valuemin="0" aria-valuemax="100"${percent === undefined ? "" : ` aria-valuenow="${percent}"`}><i style="${percent === undefined ? "" : `width:${percent}%`}"></i></div>
<small id="note">${escape(failed ?? `This page becomes ${name} by itself once it is ready.`)}</small>${note ? `\n<small id="reports">${escape(note)}</small>` : ""}
<button type="button" id="update" class="primary"${update?.version && !told.moving ? "" : " hidden"}${update?.doing ? " disabled" : ""}>${escape(update?.doing ?? (update?.version ? `Update to ${update.version}` : ""))}</button>
<small id="not-updated" role="alert"></small>
<div class="actions" id="actions">${buttons}</div>
</main>
<script>
const waiting = ${safeJson(`This page becomes ${name} by itself once it is ready.`)};
const logFile = ${safeJson(logFile ?? "")};
const retryBtn = document.getElementById("retry");
const copyBtn = document.getElementById("copy");
const reportBtn = document.getElementById("report");
const updateBtn = document.getElementById("update");
const notUpdated = document.getElementById("not-updated");
let updateAsked = false;
const offer = ({ update, moving }) => {
  updateBtn.hidden = !update || !update.version || Boolean(moving);
  updateBtn.disabled = Boolean(update && update.doing);
  updateBtn.textContent = update ? update.doing || "Update to " + update.version : "";
  notUpdated.textContent = updateAsked && update && update.failed && !update.doing ? "Could not update: " + update.failed : "";
};
updateBtn.addEventListener("click", async () => {
  updateBtn.disabled = true;
  updateAsked = true;
  try {
    const res = await fetch(${safeJson(UPDATE)}, { method: "POST", body: JSON.stringify({ do: "install" }) });
    if (!res.ok) throw new Error();
  } catch {
    updateBtn.disabled = false;
  }
});
const show = (title, step, percent, failed) => {
  document.querySelector("main").classList.toggle("failed", Boolean(failed));
  document.getElementById("note").textContent = failed || waiting;
  document.getElementById("title").textContent = title;
  document.getElementById("step").textContent = step;
  document.getElementById("percent").textContent = percent === undefined ? "" : percent + "%";
  const bar = document.getElementById("bar");
  bar.classList.toggle("unknown", percent === undefined);
  if (percent === undefined) bar.removeAttribute("aria-valuenow"); else bar.setAttribute("aria-valuenow", String(percent));
  bar.firstElementChild.style.width = percent === undefined ? "" : percent + "%";
  if (retryBtn) { retryBtn.disabled = false; retryBtn.textContent = "Retry"; }
};
if (retryBtn) {
  retryBtn.addEventListener("click", async () => {
    retryBtn.disabled = true;
    retryBtn.textContent = "Retrying\\u2026";
    try {
      const res = await fetch(${safeJson(RETRY)}, { method: "POST" });
      if (!res.ok) throw new Error();
    } catch {
      retryBtn.disabled = false;
      retryBtn.textContent = "Retry";
    }
  });
}
if (copyBtn) {
  copyBtn.addEventListener("click", async () => {
    const title = document.getElementById("title").textContent || "";
    const step = document.getElementById("step").textContent || "";
    const noteText = document.getElementById("note").textContent || "";
    const lines = [title, step, noteText];
    if (logFile && !noteText.includes(logFile)) lines.push("Log: " + logFile);
    const details = lines.filter(Boolean).join("\\n");
    try {
      await navigator.clipboard.writeText(details);
    } catch {
      const area = document.createElement("textarea");
      area.value = details;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    copyBtn.textContent = "Copied";
    setTimeout(() => { copyBtn.textContent = "Copy error"; }, 2000);
  });
}
if (reportBtn) {
  reportBtn.addEventListener("click", async () => {
    reportBtn.disabled = true;
    reportBtn.textContent = "Sending\\u2026";
    try {
      const res = await fetch(${safeJson(REPORT)}, { method: "POST" });
      if (!res.ok) throw new Error();
      reportBtn.textContent = "Crash report sent";
    } catch {
      reportBtn.disabled = false;
      reportBtn.textContent = "Could not send \\u2014 try again";
    }
  });
}
const events = new EventSource(${safeJson(EVENTS)});
events.onmessage = (event) => {
  const told = JSON.parse(event.data);
  offer(told);
  if (told.ready) return told.ready.to ? location.assign(told.ready.to) : location.reload();
  if (told.moved) return location.reload();
  if (told.moving) show("Moving to " + told.moving.title + "\\u2026", told.moving.step, told.moving.percent);
  else if (told.starting) show(told.starting.failed ? ${safeJson(`${name} did not start`)} : "Getting ready", told.starting.step, told.starting.percent, told.starting.failed);
};
events.onerror = () => { if (events.readyState === EventSource.CLOSED) setTimeout(() => location.reload(), 2000); };
</script>
</body></html>`;
}

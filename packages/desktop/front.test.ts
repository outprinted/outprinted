import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { expect, it, onTestFinished } from "vitest";

import type { Door } from "./app.ts";
import { brand } from "@platform/shared/built.ts";
import { startFront } from "./front.ts";
import { EVENTS, STATE, UPDATE, type UpdateAsked, UPDATING_HEADER } from "./protocol.ts";

/**
 * The app's address as the launcher holds it (front.ts), in front of
 * servers of the test's own: each answers a request with its name and the
 * Host it was asked with, and takes a socket, echoing what it is sent.
 */

async function server(name: string): Promise<string> {
  const http = NodeHttp.createServer((request, response) => response.end(`${name} ${request.headers.host}`));
  http.on("upgrade", (_request, socket: NodeNet.Socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (data) => socket.write(`${name}:${data}`));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (http.closeAllConnections(), http.close()));
  return `http://127.0.0.1:${(http.address() as NodeNet.AddressInfo).port}`;
}

/** A socket through the front: what the server answers it, line by line. */
function socketTo(origin: string) {
  const { port } = new URL(origin);
  const said: string[] = [];
  const socket = NodeNet.connect(Number(port), "127.0.0.1", () => socket.write(`GET /socket HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n`));
  socket.on("data", (data) => said.push(String(data)));
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  onTestFinished(() => void socket.destroy());
  return { said, send: (text: string) => socket.write(text), closed };
}

/** The brand's icon, as the build hands it the launcher. */
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0b0c0e"/></svg>`;

const front = async () => {
  const held = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", icon: ICON });
  onTestFinished(() => held.close());
  return held;
};

it("hands every request and socket to the server that runs now, with the Host the browser asked with; with none, answers updating itself; a server let go has every connection to it closed", async () => {
  const app = await front();
  const [one, two] = await Promise.all([server("one"), server("two")]);
  const host = new URL(app.origin).host;

  const waiting = await fetch(`${app.origin}/favicon.svg`, { method: "HEAD" });
  expect([waiting.status, waiting.headers.has(UPDATING_HEADER)]).toEqual([503, true]);
  expect(await (await fetch(app.origin, { headers: { accept: "text/html" } })).text()).toContain("Starting");

  app.to(one);
  expect(await (await fetch(`${app.origin}/a/page?x=1`)).text()).toBe(`one ${host}`);
  const socket = socketTo(app.origin);
  await expect.poll(() => socket.said.join("")).toContain("101 Switching Protocols");
  socket.send("hello");
  await expect.poll(() => socket.said.join("")).toContain("one:hello");

  app.to(two);
  await socket.closed;
  expect(await (await fetch(app.origin)).text()).toBe(`two ${host}`);

  app.to(undefined);
  expect((await fetch(app.origin)).status).toBe(503);
});

it("says how the app is to a program that asks, and starts nothing for it: getting ready, how far, that it did not start and why, at rest, and running; not to another site's page, or at another host", async () => {
  let resting = false;
  const woken: string[] = [];
  const app = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", resting: () => resting, wake: () => void woken.push("woken") });
  onTestFinished(() => app.close());
  const state = async () => (await fetch(`${app.origin}${STATE}`)).json();
  const { id } = brand();
  expect(await state()).toEqual({ app: id, state: "starting", step: "Starting" });
  app.tell({ starting: { step: "Downloading the runtime", percent: 40 } });
  expect(await state()).toEqual({ app: id, state: "starting", step: "Downloading the runtime", percent: 40 });
  app.tell({ starting: { step: "It has no disk", failed: "What happened is written in a file." } });
  expect(await state()).toEqual({ app: id, state: "failed", step: "It has no disk" });
  resting = true;
  expect(await state()).toEqual({ app: id, state: "resting" });
  app.to(await server("one"));
  expect(await state()).toEqual({ app: id, state: "ready" });
  expect(woken).toEqual([]);
  expect((await fetch(`${app.origin}${STATE}`, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  const { port } = new URL(app.origin);
  const elsewhere = await new Promise<number>((resolve) => NodeHttp.get({ host: "127.0.0.1", port, path: STATE, headers: { host: "elsewhere.example" } }, (response) => (response.resume(), resolve(response.statusCode ?? 0))));
  expect(elsewhere).toBe(421);
});

it("starts a server that rests with the next request: a tool's waits for it and is answered by it, body and all, a page is shown how far it is, and loads again where it was", async () => {
  const echo = NodeHttp.createServer((request, response) => request.pipe(response));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (echo.closeAllConnections(), echo.close()));
  let up = () => {};
  let waking: Promise<void> | undefined;
  const app = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", resting: () => !waking, wake: () => (waking ??= new Promise<void>((resolve) => (up = resolve))) });
  onTestFinished(() => app.close());
  const calls = [1, 2].map((n) => fetch(`${app.origin}/api/mcp`, { method: "POST", body: `call ${n}` }));
  const page = await fetch(`${app.origin}/?session=a`, { headers: { accept: "text/html" } });
  expect([page.status, (await page.text()).includes(">Getting ready<")]).toEqual([503, true]);
  app.to(`http://127.0.0.1:${(echo.address() as NodeNet.AddressInfo).port}`);
  up();
  expect(await Promise.all(calls.map(async (call) => (await call).text()))).toEqual(["call 1", "call 2"]);
});

it("says to try again of a request no server began on, and not of one whose server ended before it answered, which may have done it", async () => {
  const app = await front();
  const asked = async () => {
    const answer = await fetch(`${app.origin}/api/mcp`, { method: "POST", body: "print it" });
    return [answer.status, answer.headers.has(UPDATING_HEADER), answer.headers.has("retry-after")];
  };
  expect(await asked()).toEqual([503, true, true]);
  const ends = NodeHttp.createServer((request) => request.socket.destroy());
  await new Promise<void>((resolve) => ends.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void ends.close());
  app.to(`http://127.0.0.1:${(ends.address() as NodeNet.AddressInfo).port}`);
  expect(await asked()).toEqual([503, true, false]);
  await new Promise<void>((resolve) => ends.close(() => resolve()));
  expect(await asked()).toEqual([503, true, true]);
});

it("hands request after request over one connection to the server it keeps, without a listener more on it for each", async () => {
  const app = await front();
  app.to(await server("one"));
  const warned: string[] = [];
  const warn = (warning: Error) => warned.push(warning.name);
  process.on("warning", warn);
  onTestFinished(() => void process.off("warning", warn));
  for (let i = 0; i < 30; i += 1) expect(await (await fetch(`${app.origin}/n${i}`)).text()).toContain("one");
  await new Promise((r) => setTimeout(r, 50));
  expect(warned).not.toContain("MaxListenersExceededWarning");
});

it("answers a request on a connection of its own to be closed, whatever the server says of its own, and those after it", async () => {
  const app = await front();
  // As a stream of events is answered: its connection said to be kept, whatever was asked.
  const http = NodeHttp.createServer((request, response) => response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" }).end(`${request.url}`));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (http.closeAllConnections(), http.close()));
  app.to(`http://127.0.0.1:${(http.address() as NodeNet.AddressInfo).port}`);
  const closing = (path: string) =>
    new Promise<{ status?: number; connection?: string; text: string }>((resolve, reject) => {
      const asked = NodeHttp.request(`${app.origin}${path}`, { method: "POST", agent: false }, async (answer) => {
        const parts: Buffer[] = [];
        for await (const part of answer) parts.push(part as Buffer);
        resolve({ status: answer.statusCode, connection: answer.headers.connection, text: Buffer.concat(parts).toString() });
      });
      asked.on("error", reject);
      asked.end("body");
    });
  for (const path of ["/1", "/2", "/3"]) expect(await closing(path)).toEqual({ status: 200, connection: "close", text: path });
  const kept = await fetch(`${app.origin}/4`);
  expect([kept.status, kept.headers.get("connection"), await kept.text()]).toEqual([200, "keep-alive", "/4"]);
});

it("tells a page what it does as it listens, then each change, refusing cross-site requests", async () => {
  const app = await front();
  expect((await fetch(`${app.origin}${EVENTS}`, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  app.tell({ moving: { to: "wsl:Ubuntu", title: "WSL (Ubuntu)", step: "Starting" } });
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const answer = await fetch(`${app.origin}${EVENTS}`, { signal: stop.signal });
  const reader = answer.body!.getReader();
  const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).replace(/^data: /, ""));
  expect(await next()).toEqual({ moving: { to: "wsl:Ubuntu", title: "WSL (Ubuntu)", step: "Starting" } });
  expect(app.listening()).toBe(1);
  app.tell({ moved: { to: "wsl:Ubuntu", title: "WSL (Ubuntu)" } });
  expect(await next()).toEqual({ moved: { to: "wsl:Ubuntu", title: "WSL (Ubuntu)" } });
});

it("tells every page where the app's updates stand with all else it says, a move that failed said once, and offers the update on its own page, where no server draws the app's button", async () => {
  const app = await front();
  const own = async () => (await fetch(app.origin, { headers: { accept: "text/html" } })).text();
  expect(await own()).toContain('id="update" class="primary" hidden>');
  const ready = { runs: "0.5.3", automatic: false, version: "0.5.4", ready: true, waiting: false };
  app.update(ready);
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const reader = (await fetch(`${app.origin}${EVENTS}`, { signal: stop.signal })).body!.getReader();
  const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).replace(/^data: /, ""));
  expect(await next()).toEqual({ update: ready });
  app.tell({ failed: { title: "WSL (Ubuntu)", error: "it has no disk" } });
  expect(await next()).toEqual({ failed: { title: "WSL (Ubuntu)", error: "it has no disk" }, update: ready });
  // Said again as it was, it is not told again.
  app.update({ ...ready });
  app.update({ ...ready, doing: "Updating to 0.5.4…" });
  expect(await next()).toEqual({ update: { ...ready, doing: "Updating to 0.5.4…" } });
  expect(await own()).toContain('id="update" class="primary" disabled>Updating to 0.5.4…</button>');
  app.update(ready);
  expect(await own()).toContain('id="update" class="primary">Update to 0.5.4</button>');
  // Not while the server moves: there is one to update once it is there.
  app.tell({ moving: { to: "wsl:Ubuntu", title: "WSL (Ubuntu)", step: "Starting" } });
  expect(await own()).toContain('id="update" class="primary" hidden>');
});

it("takes what a page of the app's own asks of its updates, and nothing another site asks or that they do not do", async () => {
  const asked: UpdateAsked[] = [];
  let takes = true;
  const app = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", onUpdate: (what) => (takes && asked.push(what), takes) });
  onTestFinished(() => app.close());
  const ask = async (body: string, headers: Record<string, string> = { origin: app.origin }, method = "POST") => (await fetch(`${app.origin}${UPDATE}`, { method, headers, ...(method === "POST" ? { body } : {}) })).status;
  for (const what of [{ do: "check" }, { do: "install" }, { do: "install", stopTurn: true }, { do: "automatic", on: false }]) expect(await ask(JSON.stringify(what))).toBe(200);
  expect(asked).toEqual([{ do: "check" }, { do: "install", stopTurn: false }, { do: "install", stopTurn: true }, { do: "automatic", on: false }]);
  for (const body of ["", "null", '{"do":"automatic"}', '{"do":"remove"}']) expect(await ask(body)).toBe(400);
  expect(await ask('{"do":"install"}', {})).toBe(403);
  expect(await ask('{"do":"install"}', { origin: "http://evil.example" })).toBe(403);
  expect(await ask("", { origin: app.origin }, "GET")).toBe(405);
  expect(asked).toHaveLength(4);
  takes = false;
  expect(await ask('{"do":"check"}')).toBe(409);
});

it("serves a progress page in the app's look while no server answers, with the step, share, and failure state", async () => {
  const app = await front();
  app.tell({ starting: { step: "Unpacking the engine", percent: 62 } });
  const page = await (await fetch(app.origin, { headers: { accept: "text/html" } })).text();
  // The mark and the name once, as Set up's header has them; then what it does, its share, its bar.
  expect(page.slice(page.indexOf("<body>")).match(new RegExp(`>${brand().name}<`, "g"))).toHaveLength(1);
  expect(page).toContain(`<svg viewBox="${brand().logo.viewBox}"`);
  expect(page).toContain(">Getting ready<");
  expect(page).toContain("Unpacking the engine");
  expect(page).toContain(">62%<");
  expect(page).toContain("by itself once it is ready");
  // A start that failed is said as one: why, and what to do, no bar going on.
  app.tell({ starting: { step: "the engine did not answer", failed: "Quit it and open it again." } });
  const failed = await (await fetch(app.origin, { headers: { accept: "text/html" } })).text();
  expect(failed).toContain(`<main class="failed">`);
  expect(failed).toContain(`${brand().name} did not start</h1>`);
  expect(failed).toContain(">the engine did not answer<");
  expect(failed).toContain(">Quit it and open it again.</small>");
  // Its tab's icon the app's, inline, so the tab looks the same before and after the hand-over.
  expect(page).toContain(`<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(ICON)}">`);
  expect(page).toContain('aria-valuenow="62"');
});

/** A door of the test's own (app.ts `Door`): what it was asked, whether by the app's own page, and what went through the front. */
function door() {
  const asked: string[] = [];
  const passed: string[] = [];
  let closed = false;
  const at: Door = {
    path: "/api/door",
    open: ({ origin }) => ({
      answer: (request, url, { sameOrigin, reply }) => {
        asked.push(`${request.method} ${url.search} ${sameOrigin ? "own" : "other"}`);
        reply(200, { origin });
      },
      passed: (method, path) => void passed.push(`${method} ${path}`),
      close: async () => void (closed = true),
    }),
  };
  return { at, asked, passed, closed: () => closed };
}

it("answers the app's doors itself whatever runs, says whether the app's own page asked, tells them what the server answered well, and closes them with it", async () => {
  const of = door();
  const app = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", doors: [of.at] });
  const own = { origin: app.origin };

  expect(await (await fetch(`${app.origin}/api/door?a=1`, { headers: own })).json()).toEqual({ origin: app.origin });
  expect((await fetch(`${app.origin}/api/door`, { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  for (const origin of [undefined, "http://127.0.0.1:1", "http://evil.example", "null"]) await fetch(`${app.origin}/api/door`, { method: "POST", headers: origin ? { origin } : {} });
  expect(of.asked).toEqual(["GET ?a=1 own", "POST  other", "POST  other", "POST  other", "POST  other"]);

  const upstream = NodeHttp.createServer((request, response) => response.writeHead(request.url === "/missing" ? 404 : 200).end());
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (upstream.closeAllConnections(), upstream.close()));
  app.to(`http://127.0.0.1:${(upstream.address() as NodeNet.AddressInfo).port}`);
  await fetch(`${app.origin}/a/done`, { method: "POST" });
  await fetch(`${app.origin}/missing`);
  expect(of.passed).toEqual(["POST /a/done"]);

  await app.close();
  expect(of.closed()).toBe(true);
});

/** Raw HTTP request allowing custom Host headers and arbitrary request targets. */
function rawHttp(origin: string, path: string, opts: { method?: string; headers?: Record<string, string> } = {}) {
  const { hostname, port } = new URL(origin);
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = NodeHttp.request({ host: hostname, port: Number(port), method: opts.method ?? "GET", path, headers: opts.headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

it("rejects DNS-rebinding Host headers and malformed URLs, and takes Tailnet and [::1] origins for the app's own", async () => {
  const of = door();
  const app = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", doors: [of.at], onRetry: () => {}, onReport: async () => true });
  onTestFinished(() => app.close());
  const { port } = new URL(app.origin);

  // DNS rebinding Host rejected on every front endpoint (including root waiting page).
  expect((await rawHttp(app.origin, "/", { headers: { host: "evil.example", accept: "text/html" } })).status).toBe(421);
  expect((await rawHttp(app.origin, EVENTS, { headers: { host: "evil.example" } })).status).toBe(421);
  expect((await rawHttp(app.origin, "/api/door", { headers: { host: "evil.example" } })).status).toBe(421);
  expect((await rawHttp(app.origin, "/api/desktop/retry", { method: "POST", headers: { host: "evil.example", origin: "http://evil.example" } })).status).toBe(421);
  expect((await rawHttp(app.origin, "/api/desktop/report", { method: "POST", headers: { host: "evil.example", origin: "http://evil.example" } })).status).toBe(421);
  // Same-site requests from another localhost port are rejected on events, state, and doors.
  expect((await fetch(`${app.origin}${EVENTS}`, { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
  expect((await fetch(`${app.origin}${STATE}`, { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
  expect((await fetch(`${app.origin}/api/door`, { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
  // Clickjacking headers are present on launcher responses.
  const waitingPage = await fetch(app.origin, { headers: { accept: "text/html" } });
  expect(waitingPage.headers.get("x-frame-options")).toBe("DENY");
  expect(waitingPage.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");

  // Malformed request target returns 400 rather than throwing TypeError.
  expect((await rawHttp(app.origin, "http://[::1/bad", { headers: { host: `127.0.0.1:${port}` } })).status).toBe(400);

  // An IPv6 loopback origin is the app's own.
  expect((await rawHttp(app.origin, "/api/door?v6", { method: "POST", headers: { host: `[::1]:${port}`, origin: `http://[::1]:${port}` } })).status).toBe(200);

  // So is a Tailnet host named by APP_HOSTS (including HTTPS Tailscale Serve on 443).
  const prevHosts = process.env.APP_HOSTS;
  process.env.APP_HOSTS = ".ts.net";
  onTestFinished(() => {
    if (prevHosts === undefined) delete process.env.APP_HOSTS;
    else process.env.APP_HOSTS = prevHosts;
  });
  expect((await rawHttp(app.origin, "/api/door?tailnet", { method: "POST", headers: { host: "box.ts.net", origin: "https://box.ts.net" } })).status).toBe(200);
  // Another port on the tailnet host is not.
  await rawHttp(app.origin, "/api/door?port", { method: "POST", headers: { host: "box.ts.net", origin: "http://box.ts.net:1" } });
  // Nor is another of the hosts on the app's port, as a machine of the tailnet with a server there.
  await rawHttp(app.origin, "/api/door?host", { method: "POST", headers: { host: `box.ts.net:${port}`, origin: `http://other.ts.net:${port}` } });
  expect(of.asked).toEqual(["POST ?v6 own", "POST ?tailnet own", "POST ?port other", "POST ?host other"]);
});

it("renders Retry, Copy error, and optional Send crash report controls on the failed-start page and handles their endpoints", async () => {
  let retries = 0;
  let reports = 0;
  const withReport = await startFront({
    port: 0,
    log: () => {},
    waiting: () => "Starting",
    logFile: "/tmp/example/desktop.log",
    onRetry: () => (retries += 1),
    onReport: async () => ((reports += 1), true),
  });
  onTestFinished(() => withReport.close());

  withReport.tell({ starting: { step: "engine failed", failed: "Something went wrong." } });
  const html = await (await fetch(withReport.origin, { headers: { accept: "text/html" } })).text();
  expect(html).toContain('id="retry"');
  expect(html).toContain(">Retry<");
  expect(html).toContain('id="copy"');
  expect(html).toContain(">Copy error<");
  expect(html).toContain('id="report"');
  expect(html).toContain(">Send crash report<");
  expect(html).toContain("/tmp/example/desktop.log");

  const own = { origin: withReport.origin };
  expect((await fetch(`${withReport.origin}/api/desktop/retry`, { method: "POST" })).status).toBe(403);
  expect((await fetch(`${withReport.origin}/api/desktop/retry`, { method: "POST", headers: own })).status).toBe(200);
  expect(retries).toBe(1);

  expect((await fetch(`${withReport.origin}/api/desktop/report`, { method: "POST" })).status).toBe(403);
  expect((await fetch(`${withReport.origin}/api/desktop/report`, { method: "POST", headers: own })).status).toBe(200);
  expect(reports).toBe(1);

  // Without a report receiver, the Send crash report button is omitted.
  const withoutReport = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", onRetry: () => {} });
  onTestFinished(() => withoutReport.close());
  withoutReport.tell({ starting: { step: "engine failed", failed: "Something went wrong." } });
  const noReportHtml = await (await fetch(withoutReport.origin, { headers: { accept: "text/html" } })).text();
  expect(noReportHtml).toContain('id="retry"');
  expect(noReportHtml).toContain('id="copy"');
  expect(noReportHtml).not.toContain('id="report"');
});

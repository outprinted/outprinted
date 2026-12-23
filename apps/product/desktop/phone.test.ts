import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { expect, it, onTestFinished } from "vitest";

import { startFront } from "@platform/desktop/front.ts";
import { type PhoneDoorShown, phoneRoute } from "@platform/desktop/phone.ts";
import { photoPath } from "../../../src/cad/measure/sheet.ts";
import { PHONE } from "../../../src/shared/desktop.ts";
import { SHEET } from "./phone.ts";

/**
 * The phone's door for a measuring sheet (phone.ts), as the desktop's front opens it (@platform/desktop/phone.ts `phoneRoute`)
 * and as the app's own page asks it (`door`), in front of a stand-in for the
 * app's address, which writes down every request that reaches it: what the
 * door hands on, and that nothing else of the app is reached through it.
 * Requests are sent as raw as a phone could send them (`ask`), their paths
 * not tidied first.
 */

async function app() {
  const reached: Array<{ method: string; path: string; host?: string; cookie?: string; origin?: string }> = [];
  const http = NodeHttp.createServer((request, response) => {
    reached.push({ method: request.method!, path: request.url!, host: request.headers.host, cookie: request.headers.cookie, origin: request.headers.origin });
    response.writeHead(200, { "content-type": "application/json", "set-cookie": "session=secret; Path=/" }).end(JSON.stringify({ ok: request.url }));
  });
  http.on("upgrade", (request, socket: NodeNet.Socket) => (reached.push({ method: "UPGRADE", path: request.url! }), socket.destroy()));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (http.closeAllConnections(), http.close()));
  return { origin: `http://127.0.0.1:${(http.address() as NodeNet.AddressInfo).port}`, reached };
}

/** The door with the app at `to`, asked at `PHONE` as the app's own page asks it: how it stands, open for a sheet, and closed. */
const door = (to: string, idleMs?: number, host: string | null = "127.0.0.1") => {
  const opened = phoneRoute(SHEET, () => host ?? undefined, idleMs).open({ origin: to, log: () => {} });
  onTestFinished(() => opened.close?.());
  const asked = (method: string, id: string, sheet?: number) =>
    new Promise<{ status: number; body: { open?: PhoneDoorShown | null; error?: string } }>((resolve, reject) => {
      const url = new URL(`${PHONE}?${new URLSearchParams({ id, ...(sheet ? { sheet: String(sheet) } : {}) })}`, to);
      Promise.resolve(opened.answer({ method } as NodeHttp.IncomingMessage, url, { sameOrigin: true, reply: (status, body) => resolve({ status, body }) })).catch(reject);
    });
  return {
    shown: async (id: string) => (await asked("GET", id)).body.open ?? undefined,
    open: async (id: string, sheet?: number) => {
      const { status, body } = await asked("POST", id, sheet);
      if (status !== 200) throw new Error(body.error);
      return body.open!;
    },
    ended: opened.passed!,
    close: () => opened.close!(),
  };
};

/** A request as it is written on the wire: its path exactly as given. */
function ask(origin: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const { hostname, port } = new URL(origin);
  return new Promise<{ status: number; headers: NodeHttp.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const request = NodeHttp.request({ host: hostname, port: Number(port), method: init.method ?? "GET", path, headers: { ...init.headers, ...(init.body ? { "content-length": String(Buffer.byteLength(init.body)) } : {}) }, agent: false }, (response) => {
      let body = "";
      response.on("data", (data) => (body += data));
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body }));
    });
    request.on("error", reject);
    request.end(init.body);
  });
}

const refusedConnection = (origin: string) => ask(origin, "/favicon.svg").then(() => false, () => true);

it("lets the browser that followed its link once, and that browser alone, reach the sheet's page and what it asks under the app's own name; nothing else of the app is reached through it", async () => {
  const { origin: to, reached } = await app();
  const phone = door(to);
  expect(await phone.shown("doc-1")).toBeUndefined();
  const shown = await phone.open("doc-1", 2);
  expect(shown).toMatchObject({ address: "127.0.0.1", used: false });
  expect(shown.link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/measure\/doc-1\?key=[\w-]{24}$/);
  const at = new URL(shown.link!).origin;
  const { pathname, search } = new URL(shown.link!);

  // Without the link's cookie, nothing: not even the sheet.
  expect((await ask(at, "/measure/doc-1")).status).toBe(403);
  expect((await ask(at, "/api/session/doc-1/sheet")).status).toBe(403);
  expect((await ask(at, `${pathname}?key=${"x".repeat(24)}`)).status).toBe(403);
  // Multi-byte UTF-8 key of the same JS string length must not throw RangeError in timingSafeEqual.
  expect((await ask(at, `${pathname}?key=${encodeURIComponent("é".repeat(24))}`)).status).toBe(403);
  // Malformed request URL returns 400 cleanly instead of crashing the server.
  expect((await ask(at, "http://[::1/bad")).status).toBe(400);

  // The link, once: the cookie in its place, and the sheet's page to go on to.
  const followed = await ask(at, `${pathname}${search}`);
  expect(followed.status).toBe(303);
  expect(followed.headers.location).toBe("/measure/doc-1?sheet=2&phone=true");
  const cookie = /^(phone-door=[\w-]+); Path=\/; HttpOnly; SameSite=Lax$/.exec(String(followed.headers["set-cookie"]))![1]!;
  expect((await ask(at, `${pathname}${search}`)).status).toBe(403);
  expect(await phone.shown("doc-1")).toMatchObject({ used: true });
  expect((await phone.shown("doc-1"))!.link).toBeUndefined();
  // Scanned again by the browser it let in: the sheet, as before.
  expect((await ask(at, `${pathname}${search}`, { headers: { cookie } })).headers.location).toBe("/measure/doc-1?sheet=2&phone=true");
  expect(reached).toEqual([]);

  const own = { cookie: `${cookie}; extra=1`, accept: "application/json" };
  const handed = [
    ["GET", "/measure/doc-1?sheet=2&phone=true"],
    ["GET", "/assets/index-Ab12_c.js"],
    ["GET", "/fonts/space-grotesk.woff2"],
    ["GET", "/favicon.svg"],
    ["GET", "/api/session/doc-1/sheet?n=2"],
    ["POST", "/api/session/doc-1/sheet"],
    ["DELETE", "/api/session/doc-1/sheet?n=2"],
    ["GET", "/api/session/doc-1/sheet/photo?step=rim-depth&at=3"],
    ["GET", "/api/session/doc-1/sheet/picture?step=rim-depth&n=2"],
    ["GET", `/api/session/doc-1/file?path=${encodeURIComponent(photoPath({ n: 2 }, "rim-depth"))}`],
  ] as const;
  for (const [method, path] of handed) {
    const answer = await ask(at, path, { method, headers: { ...own, ...(method === "POST" || method === "DELETE" ? { origin: at } : {}), ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) });
    expect([path, answer.status, answer.headers["set-cookie"]]).toEqual([path, 200, undefined]);
  }
  // Under the app's own name, none of the phone's cookies or where it came from.
  expect(reached.map((r) => [r.method, r.path])).toEqual(handed.map(([m, p]) => [m, p]));
  expect(new Set(reached.map((r) => JSON.stringify([r.host, r.cookie, r.origin])))).toEqual(new Set([JSON.stringify([new URL(to).host, undefined, undefined])]));

  reached.length = 0;
  const refused = [
    ["GET", "/"],
    ["GET", "/?session=doc-1"],
    ["GET", "/inventory"],
    ["GET", "/measure/doc-2"],
    ["GET", "/manifest.webmanifest"],
    ["GET", "/api/sessions"],
    ["GET", "/api/session/doc-1/document"],
    ["GET", "/api/session/doc-1/export?format=step"],
    ["GET", "/api/session/doc-1/file?path=main.py"],
    ["GET", "/api/session/doc-1/file?path=measurements%2F..%2Fmain.py"],
    ["GET", "/api/session/doc-1/file?path=measurements/2-rim-depth.jpg&path=main.py"],
    ["GET", "/api/session/doc-2/sheet"],
    ["GET", "/api/session/doc-1/sheet/../document"],
    ["GET", "/api/session/doc-1/sheet/%2e%2e/document"],
    ["GET", "/api/session/doc-1/sheet/..%2fdocument"],
    ["GET", "/assets/../api/sessions"],
    ["GET", "/assets/..%5c..%5capi/sessions"],
    ["GET", "/measure/doc-1/../../api/sessions"],
    ["GET", "/api/session/doc-1/sheet/done"],
    ["PUT", "/api/session/doc-1/sheet"],
    ["POST", "/api/session/doc-1/conversation"],
    ["POST", "/api/session/doc-1/files/import"],
    ["POST", "/api/mcp"],
    ["GET", "/api/desktop/events"],
    ["GET", "/api/enter?code=x&to=/"],
    ["GET", "http://127.0.0.1/api/sessions"],
  ] as const;
  for (const [method, path] of refused) {
    const answer = await ask(at, path, { method, headers: { ...own, origin: at } });
    expect([method, path, answer.status]).toEqual([method, path, 404]);
  }
  // A change asked by a page of another site, the cookie sent along, or by no page at all.
  for (const origin of ["http://evil.example", "null", undefined]) {
    const answer = await ask(at, "/api/session/doc-1/sheet", { method: "POST", headers: { ...own, ...(origin ? { origin } : {}) }, body: "{}" });
    expect(answer.status).toBe(403);
  }
  // A socket, of any kind, goes nowhere.
  const socket = NodeNet.connect(Number(new URL(at).port), "127.0.0.1", () => socket.write(`GET /api/session/doc-1/sheet HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`));
  await new Promise((resolve) => socket.once("close", resolve));
  expect(reached).toEqual([]);
});

it("closes once a sheet of its document is done, from either side, when closed, or after its time unused; asked again, a new link, the last one spent; another document's sheet closes it first", async () => {
  const { origin: to } = await app();
  const phone = door(to, 400);

  const first = await phone.open("doc-1");
  const again = await phone.open("doc-1");
  expect(again.link).not.toBe(first.link);
  expect(new URL(again.link!).origin).toBe(new URL(first.link!).origin);
  const at = new URL(first.link!).origin;
  expect((await ask(at, new URL(first.link!).pathname + new URL(first.link!).search)).status).toBe(403);
  expect((await ask(at, new URL(again.link!).pathname + new URL(again.link!).search)).headers.location).toBe("/measure/doc-1?phone=true");

  // Another document's Done, or a Done that was not posted, leaves it open; its own closes it.
  phone.ended("POST", "/api/session/doc-2/sheet/done");
  phone.ended("GET", "/api/session/doc-1/sheet/done");
  expect(await phone.shown("doc-1")).toBeDefined();
  phone.ended("POST", "/api/session/doc-1/sheet/done");
  expect(await phone.shown("doc-1")).toBeUndefined();
  await expect.poll(() => refusedConnection(at)).toBe(true);

  // Dismissing the sheet also closes the door; another document's dismiss does not.
  const dismissedAt = new URL((await phone.open("doc-1")).link!).origin;
  phone.ended("DELETE", "/api/session/doc-2/sheet");
  phone.ended("GET", "/api/session/doc-1/sheet");
  expect(await phone.shown("doc-1")).toBeDefined();
  phone.ended("DELETE", "/api/session/doc-1/sheet");
  expect(await phone.shown("doc-1")).toBeUndefined();
  await expect.poll(() => refusedConnection(dismissedAt)).toBe(true);

  // Unused for its time.
  const idle = new URL((await phone.open("doc-1")).link!).origin;
  expect(await refusedConnection(idle)).toBe(false);
  await expect.poll(() => refusedConnection(idle), { timeout: 3_000 }).toBe(true);
  expect(await phone.shown("doc-1")).toBeUndefined();

  // Another document's sheet: the first door closed, a new one at its own port.
  const one = new URL((await phone.open("doc-1")).link!).origin;
  const two = await phone.open("doc-2", 1);
  expect(await phone.shown("doc-1")).toBeUndefined();
  expect((await phone.shown("doc-2"))?.link).toContain("/measure/doc-2?key=");
  await expect.poll(() => refusedConnection(one)).toBe(true);
  await phone.close();
  await expect.poll(() => refusedConnection(new URL(two.link!).origin)).toBe(true);

  // No id it could be asked under, and no network a phone could reach.
  await expect(phone.open("../sessions")).rejects.toThrow();
  await expect(door(to, undefined, null).open("doc-1")).rejects.toThrow("on no network a phone can reach");
});

/** A stand-in server behind the app's address, which answers every request with its name and the Host it was asked with. */
async function server(name: string): Promise<string> {
  const http = NodeHttp.createServer((request, response) => response.end(`${name} ${request.headers.host}`));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (http.closeAllConnections(), http.close()));
  return `http://127.0.0.1:${(http.address() as NodeNet.AddressInfo).port}`;
}

it("opens the phone's door for a sheet from the app's own page alone, says how it stands, and closes it as the sheet's Done goes through, whichever side sent it", async () => {
  const app = await startFront({ port: 0, log: () => {}, waiting: () => "Starting", doors: [phoneRoute(SHEET, () => "127.0.0.1")] });
  onTestFinished(() => app.close());
  app.to(await server("one"));
  const phone = `${app.origin}${PHONE}?id=doc-1&sheet=1`;
  const own = { origin: app.origin };

  expect((await fetch(phone, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  for (const origin of [undefined, "http://127.0.0.1:1", "http://evil.example", "null"]) {
    expect((await fetch(phone, { method: "POST", headers: origin ? { origin } : {} })).status).toBe(403);
  }
  expect(await (await fetch(phone, { headers: own })).json()).toEqual({ open: null });
  const { open } = (await (await fetch(phone, { method: "POST", headers: own })).json()) as { open: { link: string } };
  expect(open.link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/measure\/doc-1\?key=/);
  expect(await (await fetch(phone, { headers: own })).json()).toMatchObject({ open: { address: "127.0.0.1", used: false } });

  // Done on the computer's own page, through the app's address: the door closes.
  expect((await fetch(`${app.origin}/api/session/doc-1/sheet/done`, { method: "POST", headers: own })).status).toBe(200);
  expect(await (await fetch(phone, { headers: own })).json()).toEqual({ open: null });
  await expect.poll(() => fetch(open.link).then(() => "answered", () => "closed")).toBe("closed");

  // Done on the phone, through the door: it closes too.
  const again = ((await (await fetch(phone, { method: "POST", headers: own })).json()) as { open: { link: string } }).open.link;
  const followed = await fetch(again, { redirect: "manual" });
  const cookie = followed.headers.get("set-cookie")!.split(";")[0]!;
  const door = new URL(again).origin;
  expect(await (await fetch(`${door}/api/session/doc-1/sheet/done`, { method: "POST", headers: { cookie, origin: door } })).text()).toBe(`one ${new URL(app.origin).host}`);
  expect(await (await fetch(phone, { headers: own })).json()).toEqual({ open: null });

  // Closed by the page.
  await fetch(phone, { method: "POST", headers: own });
  expect((await fetch(phone, { method: "DELETE", headers: own })).status).toBe(200);
  expect(await (await fetch(phone, { headers: own })).json()).toEqual({ open: null });
});

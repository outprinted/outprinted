import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { envName, runtimePaths } from "./home.ts";
import { telemetryAsked, telemetryOf } from "./telemetry.ts";

const AS = { version: "1.2.3", system: "linux-x64" };

afterEach(() => vi.useRealTimers());

function home(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "telemetry-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const kept = (at: string) => JSON.parse(NodeFS.readFileSync(NodePath.join(runtimePaths(at).userData, "telemetry.json"), "utf8")) as Record<string, unknown>;

/** The site's receiver, stood in for on loopback: what it was told, whether it answers, and what happens as it is told a day's counts. */
async function standIn() {
  const got: Array<{ id: string; day: string } | { deleted: string }> = [];
  const site = { up: true, deleteStatus: 200, meanwhile: () => {} };
  const server = NodeHttp.createServer((request, response) => {
    if (!site.up) return void response.writeHead(503).end();
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      got.push(request.method === "DELETE" ? { deleted: request.url!.replace("/api/telemetry/", "") } : JSON.parse(body));
      if (request.method === "POST") site.meanwhile();
      response.writeHead(request.method === "DELETE" ? site.deleteStatus : 200).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return Object.assign(site, { to: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/telemetry`, got });
}

it("is on from the start, and counts nothing before the person was told", async () => {
  const at = home();
  const site = await standIn();
  const telemetry = telemetryOf(at, {});
  expect(telemetry.now()).toEqual({ on: true, told: false });
  telemetry.ask({ counts: { "tool.look": 1 } });
  await telemetry.send(site.to, AS);
  expect(NodeFS.existsSync(NodePath.join(runtimePaths(at).userData, "telemetry.json"))).toBe(false);
  expect(site.got).toEqual([]);

  telemetry.ask({ told: true });
  expect(telemetryOf(at, {}).now()).toEqual({ on: true, told: true });
  telemetry.ask({ counts: { "tool.look": 1, build: 2 } });
  telemetry.ask({ counts: { "tool.look": 1 } });
  await telemetry.send(site.to, AS);
  const day = { id: expect.stringMatching(/^[0-9a-f-]{36}$/), day: new Date().toISOString().slice(0, 10), ...AS };
  expect(site.got).toEqual([{ ...day, counts: { "tool.look": 2, build: 2 } }]);
  // Nothing new, nothing sent; and what comes while a day is sent goes with the next.
  await telemetry.send(site.to, AS);
  site.meanwhile = () => ((site.meanwhile = () => {}), telemetry.ask({ counts: { build: 1 } }));
  telemetry.ask({ counts: { build: 1 } });
  await telemetry.send(site.to, AS);
  await telemetry.send(site.to, AS);
  expect(site.got.slice(1)).toEqual([
    { ...day, id: kept(at).id, counts: { "tool.look": 2, build: 3 } },
    { ...day, id: kept(at).id, counts: { "tool.look": 2, build: 4 } },
  ]);
});

it("sends a day the receiver did not answer when it does, whole, and keeps none that is over and sent, or a week old", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const at = home();
  const site = await standIn();
  const telemetry = telemetryOf(at, {});
  const count = (day: string, counts: Record<string, number>) => (vi.setSystemTime(`${day}T23:00:00Z`), telemetry.ask({ counts }));
  telemetry.ask({ told: true });
  site.up = false;
  count("2026-03-01", { build: 9 });
  count("2026-03-08", { build: 1 });
  count("2026-03-09", { build: 2 });
  await telemetry.send(site.to, AS);
  site.up = true;
  await telemetry.send(site.to, AS);
  expect(site.got).toMatchObject([{ day: "2026-03-08", counts: { build: 1 } }, { day: "2026-03-09", counts: { build: 2 } }]);
  expect(kept(at).days).toEqual({ "2026-03-09": { counts: { build: 2 }, sent: true } });
  vi.setSystemTime("2026-03-10T00:01:00Z");
  await telemetry.send(site.to, AS);
  expect(kept(at).days).toEqual({});
  expect(site.got).toHaveLength(2);
});

it("turned off, forgets its counts and its id and has the receiver delete them, however late that answers; turned on again, has another id", async () => {
  const at = home();
  const site = await standIn();
  const telemetry = telemetryOf(at, {});
  telemetry.ask({ told: true });
  telemetry.ask({ counts: { build: 1 } });
  await telemetry.send(site.to, AS);
  const { id } = kept(at) as { id: string };
  site.up = false;
  telemetry.ask({ on: false });
  // Told again, as by a page that was open: still off.
  telemetry.ask({ told: true });
  telemetry.ask({ counts: { build: 1 } });
  expect(telemetry.now()).toEqual({ on: false, told: true });
  await telemetry.send(site.to, AS);
  expect(kept(at)).toEqual({ off: true, told: true, forget: [id] });
  site.up = true;
  site.deleteStatus = 404;
  await telemetry.send(site.to, AS);
  expect(kept(at)).toEqual({ off: true, told: true });
  expect(site.got.slice(1)).toEqual([{ deleted: id }]);
  site.deleteStatus = 200;

  telemetry.ask({ on: true });
  telemetry.ask({ counts: { build: 1 } });
  expect(kept(at).id).not.toBe(id);
  // Turned off while a day is on its way: its deletion comes after it.
  site.meanwhile = () => (telemetry.ask({ on: false }), void telemetry.send(site.to, AS));
  const again = kept(at).id;
  await telemetry.send(site.to, AS);
  await telemetry.send(site.to, AS);
  expect(site.got.slice(2)).toEqual([expect.objectContaining({ id: again }), { deleted: again }]);
  expect(kept(at)).toEqual({ off: true, told: true });
});

it("stays off where the environment says no, and says what does; the app's own variable has the last word", () => {
  const at = home();
  const own = envName("TELEMETRY");
  telemetryOf(at, {}).ask({ on: true });
  const held = (env: Record<string, string>) => telemetryOf(at, env).now();
  expect(held({ DO_NOT_TRACK: "1" })).toEqual({ on: false, told: true, held: "DO_NOT_TRACK" });
  expect(held({ CI: "true" })).toMatchObject({ on: false, held: "CI" });
  expect(held({ [own]: "0" })).toMatchObject({ on: false, held: own });
  expect(held({ DO_NOT_TRACK: "0", CI: "" })).toMatchObject({ on: true });
  expect(held({ DO_NOT_TRACK: "1", CI: "true", [own]: "1" })).toMatchObject({ on: true });
  // On for that start alone: the person's own no stands.
  telemetryOf(at, {}).ask({ on: false });
  expect(held({ [own]: "1" })).toMatchObject({ on: false });
});

it("takes counts by the app's own names alone, nothing a person could have written", () => {
  expect(telemetryAsked({ counts: { "tool.build_project": 3 } })).toEqual({ counts: { "tool.build_project": 3 } });
  for (const counts of [{ "My part": 1 }, { "/home/me/part.py": 1 }, { build: "1" }, { build: 1.5 }, { build: -1 }, ["build"], null]) expect(telemetryAsked({ counts })).toBeUndefined();
});

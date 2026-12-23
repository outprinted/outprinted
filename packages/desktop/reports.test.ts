import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";

import { expect, it, onTestFinished } from "vitest";

import { brand } from "@platform/shared/built.ts";
import { receiver, sendStartReport, startReports } from "./reports.ts";
import type { RuntimeStatus } from "./runtime.ts";

/** The site's receiver, stood in for on loopback: what it was sent. */
async function standIn() {
  const got: Array<Record<string, unknown>> = [];
  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => (got.push(JSON.parse(body) as Record<string, unknown>), response.writeHead(200).end("{}")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { at: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/reports`, got };
}

const starting = (times: number, why?: string): RuntimeStatus => ({ phase: "first-start", version: "1", seconds: 600, missed: { times, ...(why ? { why } : {}) } });

it("a server that misses its start twice is told of once, with the version, the system, the step and why, the home folder as ~; once is not, nor a start that answers; with the switch off nothing is sent", async () => {
  const at = await standIn();
  let on = true;
  let version = "0.0.12";
  const tell = startReports({ to: () => (on ? at.at : undefined), version: () => version, runs: () => "Windows", log: () => {} });
  const why = `the worker did not start: ${NodeOS.homedir()}/.app/store/deps/python3.13 ended: PermissionError`;

  tell({ phase: "starting", version: "1" });
  tell(starting(1, why));
  tell({ phase: "ready", version: "1" });
  await new Promise((r) => setTimeout(r, 200));
  expect(at.got).toEqual([]);

  tell(starting(2, why));
  tell(starting(3, why));
  await expect.poll(() => at.got.length).toBe(1);
  expect(at.got[0]).toEqual({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    token: expect.stringMatching(/^[0-9a-f]{64}$/),
    kind: "start",
    version: "0.0.12",
    system: `${process.platform}-${process.arch}`,
    title: `${brand().name} did not start: the worker did not start: ~/.app/store/deps/python3.13 ended: PermissionError`,
    body: { step: "its first start", reason: "the worker did not start: ~/.app/store/deps/python3.13 ended: PermissionError", times: 2, runs: "Windows" },
  });

  // Another version that fails is told of again; with the switch off, nothing is.
  on = false;
  version = "0.0.13";
  tell({ phase: "failed", error: "release 0.0.13 has no build for linux-arm64" });
  await new Promise((r) => setTimeout(r, 200));
  expect(at.got).toHaveLength(1);
  on = true;
  tell({ phase: "failed", error: "release 0.0.13 has no build for linux-arm64" });
  await expect.poll(() => at.got.length).toBe(2);
  expect(at.got[1]).toMatchObject({ version: "0.0.13", body: { step: "getting ready", reason: "release 0.0.13 has no build for linux-arm64", times: 1 } });
});

it("sends from a released build to the site, from any other only to a receiver named it", () => {
  expect(receiver({}, true)).toBe(`https://${brand().domain}/api/reports`);
  expect(receiver({}, false)).toBeUndefined();
  expect(receiver({ [`${brand().id.toUpperCase()}_REPORTS`]: "http://127.0.0.1:9/api/reports" }, false)).toBe("http://127.0.0.1:9/api/reports");
});

it("sendStartReport sends a scrubbed start failure report on explicit user action, stripping custom WSL distro names", async () => {
  const at = await standIn();
  const sent = await sendStartReport({
    to: at.at,
    status: { phase: "failed", error: `missing binary in ${NodeOS.homedir()}/.app/bin inside WSL (CorpDev)` },
    version: "0.0.14",
    runs: "WSL (CorpDev)",
    log: () => {},
  });
  expect(sent).toBe(true);
  expect(at.got).toHaveLength(1);
  expect(at.got[0]).toMatchObject({
    kind: "start",
    version: "0.0.14",
    body: { step: "getting ready", reason: "missing binary in ~/.app/bin inside WSL", times: 1, runs: "WSL" },
  });
});

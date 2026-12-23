import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleApiRequest } from "../server";
import { brand } from "../shared/built";
import { answeredHosts } from "@platform/shared/hosts.ts";
import { changeSetup } from "../store/setup";
import { fromOutside, outsideToolsReach } from "./account";

/**
 * A request a page of another site sent, as a built server of the person's
 * own turns it away before anything reads it (src/server.ts): the dev
 * server's Vite answers a name it does not know before the app does, so
 * the browser tests (e2e/server.spec.ts) see Vite's refusal of a name, and
 * this the app's own, which a release runs.
 */
const asked = (host: string, headers: Record<string, string> = {}, method = "GET", path = "/api/sessions") => fromOutside(new Request(`http://${host}${path}`, { method, headers: { host, ...headers } }))?.status;

describe("a request from outside, on a machine of the person's own", () => {
  afterEach(() => void vi.unstubAllEnvs());

  it("answers this machine's names and those APP_HOSTS lists, and no other", async () => {
    for (const host of ["localhost:3200", "127.0.0.1:3201", "[::1]:3200", "app.localhost", "dev.app.localhost"]) expect(asked(host)).toBeUndefined();
    const refused = fromOutside(new Request("http://rebind.example:3200/api/sessions", { headers: { host: "rebind.example:3200" } }));
    expect(refused?.status).toBe(421);
    expect(((await refused?.json()) as { error: string }).error).toContain("APP_HOSTS in .env");
    expect(answeredHosts("machine.tailnet.ts.net, .lan")).toEqual(expect.arrayContaining(["machine.tailnet.ts.net", ".lan"]));

    vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:47125/desktop");
    const desktopRefused = fromOutside(new Request("http://machine.tailnet.ts.net/api/sessions", { headers: { host: "machine.tailnet.ts.net" } }));
    expect(desktopRefused?.status).toBe(421);
    expect(((await desktopRefused?.json()) as { error: string }).error).toContain(`~/.${brand().id}/.env`);

    vi.stubEnv("APP_HOSTS", ".ts.net");
    expect(asked("machine.tailnet.ts.net:47123")).toBeUndefined();
  });

  it("refuses another site's change and its reads of the API, but not a navigation to one", () => {
    expect(asked("localhost:3200", { origin: "http://evil.example" }, "POST")).toBe(403);
    expect(asked("localhost:3200", { "sec-fetch-site": "cross-site" }, "POST")).toBe(403);
    expect(asked("localhost:3200", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" })).toBe(403);
    expect(asked("localhost:3200", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, "GET", "/api/session/x/export")).toBeUndefined();
    expect(asked("localhost:3200", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, "GET", "/")).toBe(403);
    expect(asked("localhost:3200", { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, "GET", "/")).toBe(403);
    expect(asked("localhost:3200", { "sec-fetch-site": "cross-site", upgrade: "websocket" }, "GET", "/api/session/x/events")).toBe(403);
    // The page's own, and a client with no page.
    expect(asked("localhost:3200", { "sec-fetch-site": "same-origin", origin: "http://localhost:3200" }, "POST")).toBeUndefined();
    expect(asked("localhost:3200", { "sec-fetch-site": "none" }, "GET", "/api/sessions")).toBeUndefined();
    expect(asked("localhost:3200", {}, "POST")).toBeUndefined();
  });

  it("refuses same-site requests from another localhost port or mismatched Origin, including event streams", async () => {
    expect(asked("127.0.0.1:3200", { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:3000" }, "POST", "/api/chat")).toBe(403);
    expect(asked("127.0.0.1:3200", { "sec-fetch-site": "same-site" }, "POST", "/api/chat")).toBe(403);
    expect(asked("127.0.0.1:3200", { "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:3000" }, "POST", "/api/chat")).toBe(403);
    expect(asked("127.0.0.1:3200", { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }, "GET", "/api/sessions")).toBe(403);
    expect(asked("127.0.0.1:3200", { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" }, "GET", "/api/session/x/export")).toBeUndefined();
    expect(asked("127.0.0.1:3200", { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:3000" }, "GET", "/api/session/x/events")).toBe(403);

    const server = createServer((req, res) => void handleApiRequest(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/session/x/events`, {
        headers: { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:3000" },
      });
      expect(res.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("external MCP tool access", () => {
  afterEach(() => void vi.unstubAllEnvs());
  beforeEach(() => void changeSetup(() => ({ asked: false, agent: true, tools: false, connected: [] })));

  it("allows any local MCP client on dev servers, and follows the tools switch on the desktop app", () => {
    expect(outsideToolsReach()).toBe(true);
    vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:47125/desktop");
    expect(outsideToolsReach()).toBe(false);
    changeSetup((s) => ({ ...s, tools: true }));
    expect(outsideToolsReach()).toBe(true);
  });
});

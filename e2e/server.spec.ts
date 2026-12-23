import http from "node:http";
import { expect } from "@playwright/test";
import { test } from "./page";

/**
 * The two servers the browser tests run against (playwright.config.ts), as
 * a test's own requests meet them: `page.request`, which seeds a document
 * and reads a file back, with whatever the test does on the page between
 * the two.
 */

/** Ask a server, wait, and ask again, as `page.request` asks: through an agent that keeps its connection and has no timeout of its own. */
async function askedTwice(origin: string, apart: number) {
  const agent = new http.Agent({ keepAlive: true });
  const ask = () =>
    new Promise<{ status?: number; reused: boolean }>((answered, failed) => {
      const request = http.get(new URL("/api/health", origin), { agent }, (answer) => {
        answer.resume();
        answer.on("end", () => answered({ status: answer.statusCode, reused: request.reusedSocket }));
      });
      request.on("error", failed);
    });
  try {
    const first = await ask();
    await new Promise((r) => setTimeout(r, apart));
    return [first, await ask()];
  } finally {
    agent.destroy();
  }
}

test("a connection a test's requests left idle is still open when the test asks again", async ({ baseURL }) => {
  // Longer apart than the 6 s a Node server holds an idle connection unless told (scripts/vite.ts `idleConnectionsStay`).
  // One the server had closed, the agent would have dropped, and asked on a new one.
  expect(await askedTwice(baseURL!, 6500)).toEqual([
    { status: 200, reused: false },
    { status: 200, reused: true },
  ]);
});

/** A POST to the server with the headers a page of another site, or a client, would send, as a raw request: its status. */
function posted(origin: string, path: string, headers: Record<string, string>): Promise<number | undefined> {
  return new Promise((answered, failed) => {
    const request = http.request(new URL(path, origin), { method: "POST", headers: { "content-type": "text/plain", ...headers } }, (answer) => {
      answer.resume();
      answered(answer.statusCode);
    });
    request.on("error", failed);
    request.end("{}");
  });
}

test("a machine of the person's own answers its own names and pages, and refuses another site's page", async ({ baseURL }) => {
  // What a client with no page sends: no Origin. Then a page of another site, blind, and one whose name was switched to this machine's address.
  expect(await posted(baseURL!, "/api/sessions", {})).toBe(200);
  expect(await posted(baseURL!, "/api/sessions", { origin: "http://evil.example" })).toBe(403);
  expect(await posted(baseURL!, "/api/sessions", { "sec-fetch-site": "cross-site", origin: "http://evil.example" })).toBe(403);
  // The dev server's Vite refuses a name it does not answer before the app sees it (scripts/vite.ts allowedHosts), the built server's app itself (account.test.ts).
  expect([403, 421]).toContain(await posted(baseURL!, "/api/sessions", { host: "rebind.example:3000", origin: "http://rebind.example:3000" }));
  // The page's own, as the browser marks it.
  expect(await posted(baseURL!, "/api/sessions", { "sec-fetch-site": "same-origin", origin: baseURL! })).toBe(200);
});

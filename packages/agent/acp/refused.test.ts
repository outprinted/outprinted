import { describe, expect, it } from "vitest";
import { refusedFetch } from "./refused";

const SERVER = "demo_app";
const PAGE = "https://www.printables.com/model/320000-standalone-touch-id-module-for-mac";
/** The bot check's challenge Printables answers a plain fetch with. */
const CHALLENGE = "<!DOCTYPE html><html lang=\"en-US\"><head><title>Just a moment...</title><script src=\"/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1\"></script>";

const failed = (errorText: string) => ({ state: "output-error", errorText });
const answered = (text: string) => ({ state: "output-available", output: { text } });

describe("a page an agent's own fetch was kept from", () => {
  it("is told the way past a bot check for each agent's way of meeting one", () => {
    const told = [
      // opencode's webfetch, refused by Printables' bot check, as the person's turn met it.
      refusedFetch({ title: "webfetch", kind: "fetch", rawInput: { url: PAGE } }, failed(`StatusCode: non 2xx status code (403 GET ${PAGE})`), SERVER),
      // Claude Code's WebFetch, which answers a refusal rather than failing, and fails a call it could not make.
      refusedFetch({ title: `Fetch ${PAGE}`, kind: "fetch", rawInput: { url: PAGE, prompt: "the module's size" } }, answered("The server returned HTTP 403 Forbidden.\n\nThe response body was not retrieved."), SERVER),
      refusedFetch({ title: `Fetch ${PAGE}`, kind: "fetch", rawInput: { url: PAGE, prompt: "the module's size" } }, failed("Request failed with status code 429"), SERVER),
      // A shell's curl, answered the challenge's page.
      refusedFetch({ title: "curl", kind: "execute", rawInput: { command: ["bash", "-lc", `curl -sL '${PAGE}'`] } }, answered(CHALLENGE), SERVER),
      // A page its scripts draw, fetched as nothing.
      refusedFetch({ title: "webfetch", kind: "fetch", rawInput: { url: PAGE } }, answered(""), SERVER),
    ];
    expect(told.map((t) => /^\(The system saw a fetch of yours kept from its page\. (\S+) (.*?)\. A browser gets a page .* open it in a browser tool you have .* save any needed files into the workspace; .*\.\)$/.exec(t ?? "")?.slice(1))).toEqual([
      [PAGE, "answered 403, a bot check"],
      [PAGE, "answered 403, a bot check"],
      [PAGE, "answered 429, a bot check"],
      [PAGE, "answered a bot check's page"],
      [PAGE, "answered an empty page"],
    ]);
  });

  it("is no page refused where the fetch got it, or failed for another reason, or was no fetch of the agent's own", () => {
    expect([
      refusedFetch({ title: "webfetch", kind: "fetch", rawInput: { url: PAGE } }, answered("# Standalone Touch ID module"), SERVER),
      refusedFetch({ title: "webfetch", kind: "fetch", rawInput: { url: PAGE } }, answered("The module's case is 37 mm wide.\n\nA proxy may answer HTTP 403 to a client it blocks."), SERVER),
      refusedFetch({ title: "webfetch", kind: "fetch", rawInput: { url: PAGE } }, failed(`StatusCode: non 2xx status code (404 GET ${PAGE})`), SERVER),
      refusedFetch({ title: "webfetch", kind: "fetch", rawInput: { url: PAGE } }, failed("getaddrinfo ENOTFOUND www.printables.com"), SERVER),
      refusedFetch({ title: "Read", kind: "read", rawInput: { file_path: "main.py" } }, answered(CHALLENGE), SERVER),
      refusedFetch({ title: `mcp__${SERVER}__add_file`, kind: "other", rawInput: { url: PAGE } }, answered(CHALLENGE), SERVER),
      // A browser tool already opening the page: a bot check's challenge while it loads is no plain fetch to steer away from.
      refusedFetch({ title: "mcp__chrome-devtools__navigate_page", kind: "other", rawInput: { url: PAGE } }, answered(CHALLENGE), SERVER),
      refusedFetch({ title: "mcp.chrome-devtools.navigate_page", kind: "execute", rawInput: { url: PAGE } }, answered(CHALLENGE), SERVER),
    ]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});

describe("a page a site turned the agent's browser away from", () => {
  const SHOP = "https://www.screwfix.ie/p/forge-steel-tx-precision-screwdriver-set-6-pieces/300xg";
  /** Chrome DevTools' answer to a script reading the page CloudFront put in Screwfix's place, as the person's turn met it. */
  const BLOCKED = `Script ran on page and returned:\n\`\`\`json\n{"title":"ERROR: The request could not be satisfied","url":"${SHOP}","text":"403 ERROR\\nThe request could not be satisfied.\\nRequest blocked. We can't connect to the server for this app or website at this time."}\n\`\`\``;
  /** Akamai's page, which names an address of its own, not the page's. */
  const DENIED = "<h1>Access Denied</h1>You don't have permission to access this server.<p>Reference #18.4f<p>https://errors.edgesuite.net/18.4f";
  const told = /^\(The system saw a site turn your browser away\. (.+?) turned the browser away: .* search the web in the browser .* before telling the person it cannot be found\.\)$/;

  it("is told to find what it wanted on other pages, at the address the call opened, however its agent names the browser's tools", () => {
    expect(
      [
        // Claude Code's, reading the page by a script, which names no address.
        refusedFetch({ title: "mcp__chrome-devtools__evaluate_script", kind: "other", rawInput: { pageId: 8, function: "() => document.body.innerText" } }, answered(BLOCKED), SERVER),
        // Codex's, filed under "execute".
        refusedFetch({ title: "mcp.chrome-devtools.navigate_page", kind: "execute", rawInput: { url: SHOP } }, answered(DENIED), SERVER),
        // Antigravity's, through call_mcp_tool.
        refusedFetch({ name: "call_mcp_tool", title: "MCP Tool navigate_page", kind: "execute", rawInput: { ServerName: "chrome-devtools", ToolName: "navigate_page", Arguments: { url: SHOP } } }, answered(DENIED), SERVER),
        refusedFetch({ title: "mcp__playwright__browser_navigate", kind: "other", rawInput: { url: SHOP } }, answered(BLOCKED), SERVER),
      ].map((t) => told.exec(t ?? "")?.[1]),
    ).toEqual(["The page", SHOP, SHOP, SHOP]);
  });

  it("is no turning away where the page only speaks of one, or no browser met it: a fetch, a shell or a file", () => {
    expect([
      refusedFetch({ title: "mcp__chrome-devtools__evaluate_script", kind: "other", rawInput: {} }, answered("Our returns policy: access denied to the warehouse after 6pm."), SERVER),
      refusedFetch({ title: "curl", kind: "execute", rawInput: { command: `curl -s '${SHOP}'` } }, answered(BLOCKED), SERVER),
      // Codex's shell call, named by its command.
      refusedFetch({ title: `curl -s '${SHOP}' -A chrome`, kind: "execute", rawInput: {} }, answered(BLOCKED), SERVER),
      refusedFetch({ title: "Read", kind: "read", rawInput: { file_path: "assets/chrome-page.html" } }, answered(BLOCKED), SERVER),
      refusedFetch({ title: `mcp__${SERVER}__add_file`, kind: "other", rawInput: { url: SHOP } }, answered(BLOCKED), SERVER),
    ]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    // A plain fetch the site refused is sent on to the browser, which a block of bots alone lets past.
    expect(refusedFetch({ title: `Fetch ${SHOP}`, kind: "fetch", rawInput: { url: SHOP } }, answered(`The server returned HTTP 403 Forbidden.\n\n${BLOCKED}`), SERVER)).toMatch(/^\(The system saw a fetch of yours kept from its page\. /);
  });
});

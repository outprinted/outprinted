import { botCheck, turnedAway } from "@platform/shared/outside.ts";
import { ofServer, toolInput, toolName } from "./history";

/**
 * A page a coding agent's own call was kept from, which the turn tells it
 * the way to as it goes on: a fetch tool refused with a bot
 * check's status (opencode's webfetch fails with it; Claude Code's WebFetch
 * answers that the server returned it) or answered nothing at all, or any
 * call, a shell's curl as well, answered a bot check's page. A browser tool's
 * call that a site turned away outright (`turnedAway`) is told to look
 * elsewhere instead, so an agent does not give up on a geo-blocked or
 * WAF-blocked page when other sources have the same information.
 */

const inBrowser = (url: string, why: string) =>
  `${url} ${why}. A browser gets a page a plain fetch is kept from, past a site's bot check or drawn by its scripts: open it in a browser tool you have (one that drives a real Chrome), read it there, and save any needed files into the workspace; with no browser tool, ask the person to download them`;

const elsewhere = (url: string | undefined) =>
  `${url ?? "The page"} turned the browser away: the site refuses this computer outright, and no browser gets past that. What you wanted of it is seldom on that page only: search the web in the browser for other pages, documentation, or listings with the information you need before telling the person it cannot be found`;

type Called = Parameters<typeof ofServer>[0];

const URL_IN = /https?:\/\/[^\s'"`<>()\\]+/i;
const HTTP = /^https?:\/\//i;

/**
 * A browser's tool, by its name as the transcript has it (history.ts
 * `toolName`): Claude Code's "mcp__chrome-devtools__navigate_page", Codex's
 * "mcp.chrome-devtools.navigate_page", opencode's
 * "chrome-devtools_navigate_page", Antigravity's call_mcp_tool unwrapped,
 * Playwright's "browser_navigate". One word: Codex names a shell call by its
 * command, and a curl that met a block page may yet be let past in a browser.
 */
const BROWSER_TOOL = /^\S*(chrome|browser|playwright|puppeteer)\S*$/i;

const inputOf = (call: Called): Record<string, unknown> | undefined => {
  const input = call.rawInput;
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
};

/** A shell command's words, where the call is one. */
function commandOf(call: Called): string | undefined {
  const o = inputOf(call);
  const command = o && [o.command, o.cmd, o.CommandLine].flat().filter((c): c is string => typeof c === "string").join(" ");
  return call.kind === "execute" && command ? command : undefined;
}

/** The address a call is on: a fetch's `url`, or the first one a shell command names. */
function addressOf(call: Called): string | undefined {
  const url = inputOf(call)?.url;
  if (call.kind === "fetch") return typeof url === "string" && HTTP.test(url) ? url : undefined;
  return URL_IN.exec(commandOf(call) ?? "")?.[0];
}

/** The status a fetch tool says it was refused with: opencode's error "non 2xx status code (403 GET …)", Claude Code's answer "The server returned HTTP 403 Forbidden." heading its words. */
const statusIn = (text: string, failed: boolean) => Number((failed ? /status code\D{0,4}(\d{3})\b/i : /^[^\n]{0,40}\bHTTP (\d{3})\b/).exec(text)?.[1]) || undefined;

/** A finished call's words as the transcript has them (history.ts `settled`): its error, its text, or the JSON it answered. */
function wordsOf(answered: Record<string, unknown>): string {
  if (answered.state === "output-error") return String(answered.errorText ?? "");
  const output = answered.output as { text?: unknown } | undefined;
  return typeof output?.text === "string" ? output.text : output ? JSON.stringify(output) : "";
}

/** What the agent is told of a call of its own (not of the turn's `server`) kept from its page, as the transcript holds it finished; undefined for any other call. */
export function refusedFetch(call: Called, answered: Record<string, unknown>, server: string): string | undefined {
  if (ofServer(call, server)) return undefined;
  const words = wordsOf(answered);
  if (BROWSER_TOOL.test(toolName(call, server)) && turnedAway(words)) {
    const url = (toolInput(call) as { url?: unknown }).url;
    return `(The system saw a site turn your browser away. ${elsewhere(typeof url === "string" && HTTP.test(url) ? url : undefined)}.)`;
  }
  const fetched = call.kind === "fetch";
  const url = addressOf(call);
  if (!url) return undefined;
  const status = fetched ? statusIn(words, answered.state === "output-error") : undefined;
  const why = botCheck(status, undefined)
    ? `answered ${status}, a bot check`
    : botCheck(undefined, words)
      ? "answered a bot check's page"
      : fetched && answered.state === "output-available" && !words.trim()
        ? "answered an empty page"
        : undefined;
  return why && `(The system saw a fetch of yours kept from its page. ${inBrowser(url, why)}.)`;
}

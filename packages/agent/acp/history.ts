import type * as acp from "@agentclientprotocol/sdk";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { structuredPatch } from "diff";
import { type AcpCall, isLabel, type MediaLink, namesAttachment, type Shown, type TurnRecord, type UIMessage } from "../protocol";

/**
 * A conversation with a coding agent as the chat panel draws it, made from
 * the agent's own updates: as a turn streams, and as a session
 * the agent kept is loaded, when ACP has it replay everything said in it
 * (session.ts). The agent keeps the conversation; this is only how it
 * looks, rebuilt from the agent after a restart.
 *
 * A tool call reads as the harness's own agent's call of that tool does: a
 * result that is a JSON object is that object, else its words; the pictures
 * it returned are kept with the conversation's media and named on its card
 * by their hash (protocol.ts Shown), and those the person sent are kept
 * there too, named by their link; and what the app knows of the call
 * that the agent does not say, kept on the turn's record (`known`), is put
 * in. Where the agent's replay says a turn was stopped, in a message as if
 * from the person (agents.ts `stopped`), the turn ends there: no message of
 * theirs, and the calls it cut short are interrupted, not failed.
 */

type Part = { type: string; [k: string]: unknown };
/** `chunks`: the agent's id for the message its chunks belong to, where it gives one (ACP's `messageId`). */
type Message = { id: string; role: "user" | "assistant"; parts: Part[]; chunks?: string };

/** How a picture a tool call returned is kept for the page (`media.ts keepMediaNow`); null for one that cannot be. */
export type Keep = (dataUrl: string) => Shown["pictures"][number] | null;

/** A tool call as its agent says it: `name` is the protocol's field for the tool's own name, which Antigravity fills and Codex sometimes; `kind` is what the tool does, of the protocol's few ("execute", "read", "edit"); `locations` are the files it is on. */
type Called = { title?: string | null; name?: string | null; kind?: string | null; locations?: Array<{ path: string }> | null; rawInput?: unknown; _meta?: unknown };

type ToolDiff = { path: string; hunks: Array<{ before: number; after: number; lines: string[] }> };
type LocalPicture = { path: string; mediaType: string; offloaded: boolean };

const TITLE_MAX = 120;
const DIFF_MAX = 1 << 20;
const MAX_PICTURE_BYTES = 25 * 1024 * 1024;

const OFFLOADED_TAG = /\[Resource offloaded to (file:\/\/[^\]\r\n]+)\]/g;
const BINARY_IMAGE = /^Showing binary file of type (image\/[\w.+-]+)\b/i;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/bmp"]);

const claudeToolName = (u: Called): string | undefined => (u._meta as { claudeCode?: { toolName?: string } } | undefined)?.claudeCode?.toolName;

/** Unwrap Antigravity's lazy `call_mcp_tool` envelope into its target server, tool, and arguments. */
function mcpWrapped(u: Called): { serverName: string; toolName: string; args: unknown } | undefined {
  if (claudeToolName(u) || hasShellInput(u.rawInput)) return undefined;
  const raw = u.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const isWrapper =
    u.name === "call_mcp_tool" ||
    (!u.name && u.kind !== "execute" && typeof u.title === "string" && /^(Run(ning)? )?call_mcp_tool$/i.test(u.title)) ||
    (!u.name && u.kind !== "execute" && (!u.title || /^MCP Tool /i.test(u.title)));
  if (!isWrapper) return undefined;
  const obj = raw as Record<string, unknown>;
  const serverName = typeof obj.ServerName === "string" ? obj.ServerName : typeof obj.serverName === "string" ? obj.serverName : undefined;
  const name = typeof obj.ToolName === "string" ? obj.ToolName : typeof obj.toolName === "string" ? obj.toolName : undefined;
  if (!serverName || !name) return undefined;
  const args = "Arguments" in obj ? obj.Arguments : "arguments" in obj ? obj.arguments : undefined;
  return { serverName, toolName: name, args };
}

/**
 * Authoritative identifier for a tool call: Claude Code's toolName first, then
 * the protocol's `name`, falling back to `title` only when neither exists.
 */
const authoritativeName = (u: Called): { value: string; fromTitle: boolean } | undefined => {
  const cc = claudeToolName(u);
  if (cc) return { value: cc, fromTitle: false };
  if (u.name) return { value: u.name, fromTitle: false };
  if (u.title) return { value: u.title, fromTitle: true };
  return undefined;
};

const escaped = (server: string) => server.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface ServerPatterns {
  /** Match a server id directly or with Antigravity's 8-hex-digit suffix for a second live session. */
  id: RegExp;
  /**
   * The prefix of the tool names an agent gives the turn's MCP server's tools:
   * "mcp__<id>__<tool>", "mcp.<id>.<tool>", "<id>_<tool>", and Antigravity's
   * titles, "Run mcp_<id>_<tool>" ("Run …?" where it asks first), the app's
   * brand's id <id>. Antigravity adds eight hex digits to the id of a server
   * it already holds under that name with another session's header,
   * "mcp_<id>_1d5705d0_<tool>": one document's session while another's is live.
   * Hermes prefixes its session's servers with "editor_" and an eight-hex-digit
   * tag, "mcp__editor_<id>_1d5705d0__<tool>", and titles the call "<tool>: <preview>".
   */
  prefix: RegExp;
  /** Full-string match for a single MCP tool identifier belonging to `server` (no shell metacharacters or spaces). */
  tool: RegExp;
  /** Exact match for Codex's dotted `mcp.<server>.<tool>` MCP titles (which Codex files under `kind: "execute"`). */
  dotted: RegExp;
}

const serverPatternsCache = new Map<string, ServerPatterns>();
function serverPatterns(server: string): ServerPatterns {
  let cached = serverPatternsCache.get(server);
  if (!cached) {
    const e = escaped(server);
    cached = {
      id: new RegExp(`^${e}(?:_[0-9a-f]{8})?$`),
      prefix: new RegExp(`^(Run(ning)? )?(mcp(__|\\.|_))?(editor_)?${e}(_[0-9a-f]{8}(?=_))?(__|[_:./])`),
      tool: new RegExp(`^(?:Run(?:ning)? )?(?:mcp(?:__|\\.|_))?(?:editor_)?${e}(?:_[0-9a-f]{8}(?=_))?(?:__|[_:./])[A-Za-z][A-Za-z0-9_-]*\\??(?:\\s*:.*)?$`),
      dotted: new RegExp(`^mcp\\.${e}\\.[A-Za-z][A-Za-z0-9_-]*$`),
    };
    serverPatternsCache.set(server, cached);
  }
  return cached;
}

/** Input keys characteristic of shell/command execution tools, never present on our MCP tools. */
const SHELL_INPUT_KEYS = ["command", "CommandLine", "cmd", "parsed_cmd", "script", "argv"] as const;

function hasShellInput(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  return SHELL_INPUT_KEYS.some((key) => o[key] !== undefined);
}

/** Whether `rawInput` on an `execute` call carries shell-execution keys or a non-object command payload. */
function unsafeExecuteInput(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== "object" || Array.isArray(raw)) return true;
  return hasShellInput(raw);
}

/** A tool call's name with the turn's MCP server's prefix taken off, so a card shows the tool as the domain names it. */
export function toolName(u: Called, server: string): string {
  const pat = serverPatterns(server);
  const wrapped = mcpWrapped(u);
  if (wrapped) return pat.id.test(wrapped.serverName) ? wrapped.toolName : `mcp_${wrapped.serverName}_${wrapped.toolName}`;
  const named = authoritativeName(u);
  if (!named) return "tool";
  const isServerName =
    u.kind === "execute" && unsafeExecuteInput(u.rawInput)
      ? false
      : named.fromTitle
        ? u.kind === "execute"
          ? pat.dotted.test(named.value)
          : pat.tool.test(named.value)
        : pat.tool.test(named.value);
  return isServerName ? named.value.replace(pat.prefix, "").replace(/:.*$/, "").replace(/\?$/, "") : named.value;
}

/** The tool call's arguments, unwrapped when sent through `call_mcp_tool`. */
export function toolInput(u: Called): unknown {
  const wrapped = mcpWrapped(u);
  return wrapped ? (wrapped.args ?? {}) : (u.rawInput ?? {});
}

/**
 * Whether a call is of a tool of the turn's MCP server (used for permission
 * auto-approval). Never trusts `u.title` when `claudeCode.toolName` or `u.name`
 * is present, rejects any `kind === "execute"` call carrying shell-execution
 * keys or a non-object `rawInput`, and for title-only `kind === "execute"`
 * calls permits only Codex's exact dotted `mcp.<server>.<tool>` title.
 */
export function ofServer(u: Called, server: string): boolean {
  if (u.kind === "execute" && unsafeExecuteInput(u.rawInput)) return false;
  const pat = serverPatterns(server);
  const wrapped = mcpWrapped(u);
  if (wrapped) return pat.id.test(wrapped.serverName);
  const named = authoritativeName(u);
  if (!named) return false;
  if (named.fromTitle && u.kind === "execute") return pat.dotted.test(named.value);
  return pat.tool.test(named.value);
}

/** The kinds of tool that are on a file, which a call of one is of where it names one place. */
const ON_A_FILE = new Set(["read", "edit", "delete", "move"]);

function displayPath(file: string, folder?: string): string {
  const within = folder ? relative(folder, file) : undefined;
  return within && !within.startsWith("..") && !isAbsolute(within) ? within : file;
}

function cleanTitle(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > TITLE_MAX ? `${one.slice(0, TITLE_MAX - 1).trimEnd()}…` : one;
}

function toolSummaryOf(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const summary = (rawInput as { toolSummary?: unknown }).toolSummary;
  return typeof summary === "string" && summary.trim() ? summary : undefined;
}

/**
 * What a call of a tool of the agent's own says of itself besides its name:
 * the kind of thing it does, and what it is doing — the file it is on, as
 * the document's `folder` has it (Antigravity's titles name a file from the
 * folder its process runs in, "File ../../workspaces/<id>/<file>"), else
 * the tool's concise `toolSummary` when given, else the agent's words for a
 * person (its title: "ls -la"), normalized to one line. A card of a tool
 * the page knows no words for is worded by the kind and reads the rest
 * under it. None for the turn's MCP server's tools, whose
 * cards say what they answered, nor for Claude Code's, whose cards read its
 * tools' own inputs.
 */
function described(u: Called, server: string, folder?: string): { title?: string; kind?: string } {
  const named = authoritativeName(u);
  if (claudeToolName(u) || ofServer(u, server) || (named?.fromTitle && serverPatterns(server).dotted.test(named.value))) return {};
  const kind = u.kind && u.kind !== "other" ? u.kind : undefined;
  const file = kind && ON_A_FILE.has(kind) && u.locations?.length === 1 ? u.locations[0].path : undefined;
  const rawTitle = file ? displayPath(file, folder) : (toolSummaryOf(u.rawInput) ?? u.title);
  const title = rawTitle ? cleanTitle(rawTitle) : undefined;
  return { ...(title ? { title } : {}), ...(kind ? { kind } : {}) };
}

/** Remove Antigravity's `[Resource offloaded to file://...]` lines so MCP text matches server answers verbatim. */
export function stripOffloaded(text: string): string {
  if (!text.includes("[Resource offloaded to file://")) return text;
  return text
    .replace(/\r?\n\[Resource offloaded to file:\/\/[^\]\r\n]+\](?=\r?\n|$)/g, "")
    .replace(/^\[Resource offloaded to file:\/\/[^\]\r\n]+\](?:\r?\n)?/gm, "");
}

/** A text an agent sent fenced as code whole, as Claude Code's adapter sends an error's: the text inside. */
const unfenced = (text: string) => /^```[^\n]*\n([\s\S]*)\n```$/.exec(text)?.[1] ?? text;

type Block = { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };

/** A result as Codex keeps one past 64 KB: a single text, the result's JSON with its middle left out. */
const CUT = /^\{"content":\[.*…\d+ chars truncated…/s;

/** The texts in what Codex kept of a large result (`CUT`), which come before its pictures, each as far as it goes. The cut can fall anywhere, so what is left need not be JSON. */
const cutWords = (text: string): string[] =>
  [...text.matchAll(/\{"type":"text","text":("(?:[^"\\]|\\.)*")/g)].flatMap(([, said]) => {
    try {
      return [JSON.parse(said) as string];
    } catch {
      return [];
    }
  });

/**
 * What a tool call answered, as its agent reports it: its words, each text
 * of the result in order, one fenced as code read without the fence; its
 * pictures as data URLs; its unified diffs from ACP `diff` content; and
 * whether the result itself says it failed. Read from the call's content,
 * or, where the agent puts the MCP result in `rawOutput` instead (Codex's
 * adapter, `{ result, error }`), from that; else what it returned, as is.
 * Of a result the agent kept cut, its words: the turn has its pictures
 * (TurnRecord `calls`).
 */
export function answerOf(
  u: { content?: acp.ToolCallContent[] | null; rawOutput?: unknown },
  folder?: string,
): { words: string[]; pictures: string[]; diffs: ToolDiff[]; failed: boolean } {
  const words: string[] = [];
  const pictures: string[] = [];
  const diffs: ToolDiff[] = [];
  const read = (b: Block) => {
    if (b.type === "text" && typeof b.text === "string" && b.text) words.push(...(CUT.test(b.text) ? cutWords(b.text) : [unfenced(b.text)]));
    else if (b.type === "image" && typeof b.data === "string" && b.data) pictures.push(`data:${typeof b.mimeType === "string" ? b.mimeType : "image/png"};base64,${b.data}`);
  };
  for (const c of u.content ?? []) {
    if (c.type === "content") read(c.content);
    else if (c.type === "diff") {
      const oldText = c.oldText ?? "";
      const newText = c.newText ?? "";
      if (oldText.length <= DIFF_MAX && newText.length <= DIFF_MAX) {
        const path = displayPath(c.path, folder);
        const hunks = structuredPatch(path, path, oldText, newText, "", "", { context: 3 }).hunks.map((h) => ({
          before: h.oldStart,
          after: h.newStart,
          lines: h.lines.filter((l) => !l.startsWith("\\")),
        }));
        if (hunks.length) diffs.push({ path, hunks });
      }
    }
  }
  const raw = u.rawOutput;
  if (words.length || pictures.length || diffs.length || raw === undefined || raw === null) return { words, pictures, diffs, failed: false };
  if (typeof raw !== "object") return { words: [String(raw)], pictures, diffs, failed: false };
  // An edit's answer is its diff, and what it returned is nothing (Antigravity's `{}`).
  if (!Array.isArray(raw) && !Object.keys(raw).length) return { words, pictures, diffs, failed: false };
  const { result, error } = raw as { result?: { content?: unknown; isError?: unknown } | null; error?: { message?: unknown } | null };
  const mcp = result ?? (raw as { content?: unknown; isError?: unknown });
  if (!Array.isArray(mcp.content) && !error) return { words: [JSON.stringify(raw)], pictures, diffs, failed: false };
  for (const b of Array.isArray(mcp.content) ? (mcp.content as Block[]) : []) read(b);
  if (typeof error?.message === "string") words.push(error.message);
  return { words, pictures, diffs, failed: mcp.isError === true || !!error };
}

/**
 * A chunk of what a command printed, where its agent sends it beside the
 * call instead of as its content: Codex's adapter, to a client that has no
 * terminal of its own, streams it in `_meta.terminal_output_delta`, and a
 * replayed command's whole output after the call that started it.
 */
function printedOf(u: { _meta?: unknown }): string | undefined {
  const data = (u._meta as { terminal_output_delta?: { data?: unknown } } | null | undefined)?.terminal_output_delta?.data;
  return typeof data === "string" ? data : undefined;
}

/**
 * How a command ended, where its agent says so beside its content: Codex's
 * adapter puts a shell command's exit code in `_meta.terminal_exit` and a
 * read's, search's or listing's as the whole of `rawOutput`. Null for one
 * stopped before it had a code; undefined where nothing says.
 */
function exitOf(u: { _meta?: unknown; rawOutput?: unknown }): number | null | undefined {
  const exit = (u._meta as { terminal_exit?: { exit_code?: unknown } } | null | undefined)?.terminal_exit;
  const raw = u.rawOutput;
  const alone = raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 1 ? (raw as { exit_code?: unknown }) : undefined;
  const said = exit && "exit_code" in exit ? exit : alone && "exit_code" in alone ? alone : undefined;
  if (!said) return undefined;
  return typeof said.exit_code === "number" ? said.exit_code : null;
}

/** What a card keeps of a command's output: its start, where a listing or a report begins, and more of its end, where a traceback or a shell says what went wrong. */
const PRINTED_HEAD = 10_000;
const PRINTED_TAIL = 20_000;

type Printed = { head: string; tail: string; left: number };

function printing(p: Printed, data: string): Printed {
  const room = Math.max(PRINTED_HEAD - p.head.length, 0);
  const head = p.head + data.slice(0, room);
  const tail = p.tail + data.slice(room);
  const over = Math.max(tail.length - PRINTED_TAIL, 0);
  return { head, tail: tail.slice(over), left: p.left + over };
}

/** Terminal color and cursor codes, which OpenCascade's warnings carry, and a line a progress bar wrote over: what a terminal would show of them. */
const TERMINAL_CODES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const REWRITTEN = /[^\n]*\r(?!\n)/g;

function printedText(p: Printed): string {
  const text = p.left ? `${p.head}\n… ${p.left} characters left out …\n${p.tail}` : p.head + p.tail;
  return text.replace(TERMINAL_CODES, "").replace(REWRITTEN, "").trimEnd();
}

/** A command's part from what it printed: a failed one's error its exit code over its output, the end of which is the card's line (tool-summary.ts `failureSummary`). */
function ran(printed: string, exit: number | null | undefined, failed: boolean): Omit<Part, "type"> {
  if (!failed) return { state: "output-available", output: { text: printed } };
  return { state: "output-error", errorText: [typeof exit === "number" ? `Exit code ${exit}` : "", printed].filter(Boolean).join("\n") || "failed" };
}

/** The object a result's words are where they are one JSON object, as the turn's MCP server answers some calls (a refusal, say). */
function objectIn(text: string | undefined): Record<string, unknown> | undefined {
  if (!text?.startsWith("{")) return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A finished call's part as its answer says it: failed, why, in its words
 * or the error its JSON names; else its output, the JSON object its first
 * words are, anything said after them as `also`, or else its words as
 * `text`; with any diffs and pictures it returned, each kept for the page (`keep`).
 */
function settled(a: ReturnType<typeof answerOf>, failed: boolean, keep?: Keep): Omit<Part, "type"> {
  const [first, ...rest] = a.words;
  const json = objectIn(first) ?? objectIn(first ? stripOffloaded(first) : undefined);
  if (failed || a.failed) return { state: "output-error", errorText: (typeof json?.error === "string" ? json.error : a.words.join("\n")) || "failed" };
  const pictures = keep ? a.pictures.flatMap((p) => keep(p) ?? []) : [];
  const hasDiffs = a.diffs.length > 0;
  let safeJson: Record<string, unknown> | undefined;
  if (json) {
    // Strip internal card keys so arbitrary third-party tool JSON cannot spoof stored pictures, diffs, or non-HTTP links.
    const { pictures: _p, diffs: _d, page: rawPage, ...restJson } = json;
    safeJson = restJson;
    if (rawPage && typeof rawPage === "object" && !Array.isArray(rawPage)) {
      const candidate = rawPage as { url?: unknown; title?: unknown };
      if (typeof candidate.url === "string" && /^https?:\/\//i.test(candidate.url)) {
        safeJson = { ...restJson, page: { url: candidate.url, ...(typeof candidate.title === "string" ? { title: candidate.title } : {}) } };
      }
    }
  }
  const said = safeJson
    ? { ...safeJson, ...(rest.length ? { also: rest.join("\n") } : {}) }
    : a.words.length || (!hasDiffs && !pictures.length)
      ? { text: a.words.join("\n") }
      : {};
  return {
    state: "output-available",
    output: {
      ...said,
      ...(hasDiffs ? { diffs: a.diffs } : {}),
      ...(pictures.length ? { pictures } : {}),
    },
  };
}

function filePathOf(u: Called, folder?: string): string | undefined {
  const raw = u.rawInput;
  let candidate: string | undefined;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    for (const key of ["Path", "path", "file_path"]) {
      if (typeof o[key] === "string" && o[key].trim()) {
        candidate = o[key];
        break;
      }
    }
  }
  if (!candidate && u.locations?.length) {
    const loc = u.locations[0]?.path;
    if (typeof loc === "string" && loc.trim()) candidate = loc;
  }
  if (!candidate) return undefined;
  return !isAbsolute(candidate) && folder ? resolve(folder, candidate) : candidate;
}

function offloadRoots(folder?: string, agentDir?: string): string[] {
  const home = homedir();
  return [
    tmpdir(),
    ...(folder ? [folder] : []),
    ...(agentDir ? [agentDir] : []),
    join(home, ".gemini"),
    join(home, ".claude"),
    join(home, ".codex"),
    join(home, ".config", "opencode"),
    join(home, ".local", "share", "opencode"),
  ];
}

/** Resolve symlinks and check that `filePath` lies strictly inside one of `roots`. */
async function withinAllowedRoots(filePath: string, roots: readonly string[]): Promise<string | null> {
  let realFile: string;
  try {
    realFile = await realpath(filePath);
  } catch {
    return null;
  }
  for (const root of roots) {
    if (!root) continue;
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    const rel = relative(realRoot, realFile);
    if (rel && rel !== "." && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return realFile;
  }
  return null;
}

function localPicturesOf(words: readonly string[], call: Called, folder?: string): { files: LocalPicture[]; fromBinaryRead: boolean } {
  const seen = new Set<string>();
  const files: LocalPicture[] = [];
  let fromBinaryRead = false;
  const add = (path: string, mediaType: string, offloaded: boolean) => {
    if (seen.has(path)) return;
    seen.add(path);
    files.push({ path, mediaType, offloaded });
  };
  for (const text of words) {
    for (const m of text.matchAll(OFFLOADED_TAG)) {
      try {
        const filePath = fileURLToPath(m[1]);
        const mediaType = IMAGE_MIME[extname(filePath).toLowerCase()];
        if (mediaType) add(filePath, mediaType, true);
      } catch {
        // Ignore malformed file:// URLs.
      }
    }
    const bin = BINARY_IMAGE.exec(text.trim());
    if (bin) {
      const normalized = bin[1].toLowerCase() === "image/jpg" ? "image/jpeg" : bin[1].toLowerCase();
      const filePath = filePathOf(call, folder);
      if (filePath && SAFE_IMAGE_MIMES.has(normalized)) {
        add(filePath, normalized, false);
        fromBinaryRead = true;
      }
    }
  }
  return { files, fromBinaryRead };
}

async function readLocalPicture(file: LocalPicture, keep: Keep, roots: readonly string[]): Promise<Shown["pictures"][number] | null> {
  try {
    const target = file.offloaded ? await withinAllowedRoots(file.path, roots) : file.path;
    if (!target) return null;
    const info = await stat(target);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_PICTURE_BYTES) return null;
    const bytes = await readFile(target);
    if (bytes.length === 0 || bytes.length > MAX_PICTURE_BYTES) return null;
    return keep(`data:${file.mediaType};base64,${bytes.toString("base64")}`);
  } catch {
    return null;
  }
}

function mergeCall(prev: Called, u: acp.ToolCallUpdate): Called {
  return {
    title: u.title !== undefined && u.title !== null ? u.title : prev.title,
    name: u.name !== undefined && u.name !== null ? u.name : prev.name,
    kind: u.kind !== undefined && u.kind !== null ? u.kind : prev.kind,
    locations: u.locations !== undefined && u.locations !== null ? u.locations : prev.locations,
    rawInput: u.rawInput !== undefined && u.rawInput !== null ? u.rawInput : prev.rawInput,
    _meta: u._meta !== undefined && u._meta !== null ? u._meta : prev._meta,
  };
}

/** A call cut short: no result, which a card of a turn that has ended reads as interrupted. */
function interrupted(part: Part): Part {
  const { output: _output, errorText: _error, ...rest } = part;
  return { ...rest, state: "input-available" };
}

const picturesIn = (o: Record<string, unknown>): Shown["pictures"] => (Array.isArray(o.pictures) ? (o.pictures as Shown["pictures"]) : []);

/**
 * A call's output with `more` pictures after those it has, none twice, and
 * its text without what only stood for them: an offloaded resource's line,
 * and, after a read of an image (`binaryRead`), the agent's word that it was
 * one.
 */
function withPictures(out: Record<string, unknown>, more: Shown["pictures"], binaryRead: boolean): Record<string, unknown> {
  const had = picturesIn(out);
  const seen = new Set(had.map((p) => p.hash));
  const kept: Record<string, unknown> = { ...out, pictures: [...had, ...more.filter((p) => !seen.has(p.hash))] };
  if (typeof kept.text === "string") {
    const cleaned = binaryRead && BINARY_IMAGE.test(kept.text.trim()) ? "" : stripOffloaded(kept.text);
    if (cleaned) kept.text = cleaned;
    else delete kept.text;
  }
  return kept;
}

/**
 * A tool call's part as the app knows the call (protocol.ts AcpCall): one
 * Stop or the limit cut short, interrupted; one the app refused, failed in
 * the app's words; one the domain's server answered, with what it answered
 * besides its words, as the harness's own agent's call of the tool reads, a
 * failed one's words its text. As the agent says it where nothing is known.
 */
export function known(part: Part, call: AcpCall | undefined): Part {
  if (!call) return part;
  if (call.interrupted) return interrupted(part);
  if (!call.card) return part;
  if (part.state === "output-available") {
    const base = (part.output && typeof part.output === "object" ? part.output : {}) as Record<string, unknown>;
    const out: Record<string, unknown> = { ...base, ...call.card };
    const prevPics = picturesIn(base);
    const cardPics = picturesIn(call.card);
    return { ...part, output: prevPics.length || cardPics.length ? withPictures({ ...out, pictures: prevPics }, cardPics, true) : out };
  }
  if (part.state !== "output-error") return part;
  const { errorText, ...rest } = part;
  return { ...rest, state: "output-available", output: { text: errorText, ...call.card } };
}

export class Transcript {
  readonly messages: Message[] = [];
  /** Each tool call the agent started, as it named it, by its id: a permission it asks for one may name the call by its id alone (Codex's do). */
  private readonly started = new Map<string, Called>();
  private readonly parts = new Map<string, Part>();
  /** What each command still running has printed (`printedOf`), as much of it as its card keeps. */
  private readonly printed = new Map<string, Printed>();
  private readonly pending = new Set<Promise<void>>();

  private readonly server: string;
  private readonly keep?: Keep;
  private readonly stopped?: RegExp;
  private readonly link?: MediaLink;
  private readonly folder?: string;
  private readonly agentDir?: string;

  /** `keep`: how the pictures tool calls return, and those the person sends, are kept for the page; `link`: where the page finds one the person sent; `stopped`: how the agent's replay says a turn was stopped (agents.ts); `folder`: the document's files, which a card names a file of from (`described`); `agentDir`: the app's scratch directory for agent offloads. */
  constructor(
    server: string,
    keep?: Keep,
    stopped?: RegExp,
    link?: MediaLink,
    folder?: string,
    agentDir?: string,
  ) {
    this.server = server;
    this.keep = keep;
    this.stopped = stopped;
    this.link = link;
    this.folder = folder;
    this.agentDir = agentDir;
  }

  /** Wait for any pending asynchronous local image reads to settle, then drop cached turn-only answers. */
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    this.firstWords.clear();
  }

  /**
   * Store attached media in the conversation blob store (`media.ts`) and keep
   * only its link in memory, so long-lived agent processes never retain full data URLs.
   */
  private attached(url: string): string {
    const { keep, link } = this;
    const kept = link && keep?.(url);
    return kept && link ? link(kept.hash, kept.mediaType) : url;
  }

  /** A tool call the agent started, as it named it; undefined for one it did not. */
  call(id: string): Called | undefined {
    return this.started.get(id);
  }

  /** A tool call's part as the agent's updates have drawn it; undefined for one it did not start. */
  part(id: string): Part | undefined {
    return this.parts.get(id);
  }

  /** First extracted text answer from the last `finish` of `id`, cached to avoid re-running `answerOf` / `structuredPatch`. */
  private firstWords = new Map<string, string>();

  /** Read and remove the cached first text answer for `id` so entries do not accumulate across a session. */
  takeFirstWord(id: string): string | undefined {
    const word = this.firstWords.get(id);
    if (word !== undefined) this.firstWords.delete(id);
    return word;
  }

  private loadLocalPictures(part: Part, files: LocalPicture[], fromBinaryRead: boolean): Promise<void> | undefined {
    if (!files.length || !this.keep || part.state !== "output-available") return undefined;
    const keep = this.keep;
    const roots = offloadRoots(this.folder, this.agentDir);
    const job = (async () => {
      const loaded = (await Promise.all(files.map((f) => readLocalPicture(f, keep, roots)))).filter((p): p is Shown["pictures"][number] => p !== null);
      if (!loaded.length || part.state !== "output-available") return;
      part.output = withPictures((part.output && typeof part.output === "object" ? part.output : {}) as Record<string, unknown>, loaded, fromBinaryRead);
    })().finally(() => {
      this.pending.delete(job);
    });
    this.pending.add(job);
    return job;
  }

  /** A chunk of what a command printed, after what it printed before. */
  private print(id: string, u: { _meta?: unknown }) {
    const data = printedOf(u);
    if (data) this.printed.set(id, printing(this.printed.get(id) ?? { head: "", tail: "", left: 0 }, data));
  }

  private finish(
    part: Part,
    u: { status?: acp.ToolCallStatus | null; content?: acp.ToolCallContent[] | null; rawOutput?: unknown; _meta?: unknown },
    call: Called,
  ): Promise<void> | undefined {
    const exit = exitOf(u);
    // A replayed command's output and exit come in an update after the call that started it, already ended.
    if (part.state !== "input-available" && !u.content?.length && u.rawOutput === undefined && exit === undefined && printedOf(u) === undefined) return undefined;
    const id = typeof part.toolCallId === "string" ? part.toolCallId : "";
    const printed = this.printed.get(id);
    this.printed.delete(id);
    const a = answerOf(exit === undefined ? u : { content: u.content }, this.folder);
    if (id) this.firstWords.set(id, a.words[0] ?? "");
    if ((printed || exit !== undefined) && !a.words.length && !a.pictures.length && !a.diffs.length) {
      Object.assign(part, ran(printed ? printedText(printed) : "", exit, u.status === "failed"));
      return undefined;
    }
    Object.assign(part, settled(a, u.status === "failed", this.keep));
    const { files, fromBinaryRead } = localPicturesOf(a.words, call, this.folder);
    return this.loadLocalPictures(part, files, fromBinaryRead);
  }

  /** Where the agent's replay says the turn was stopped: each call its last answer ended on that failed, cut short by the stop, is interrupted. */
  private cut() {
    const last = this.messages.at(-1);
    if (last?.role !== "assistant") return;
    for (let i = last.parts.length - 1; i >= 0 && last.parts[i].type === "dynamic-tool"; i--) {
      if (last.parts[i].state === "output-error") {
        const next = interrupted(last.parts[i]);
        last.parts[i] = next;
        if (typeof next.toolCallId === "string") this.parts.set(next.toolCallId, next);
      }
    }
  }

  /**
   * The message a chunk of `role`'s goes on: the last one where it is that
   * role's and the agent names no other message for the chunk (`chunks`), so
   * a message the person put into a running turn, replayed straight after
   * the one it went into, reads back as its own.
   */
  private last(role: Message["role"], chunks?: string | null): Message {
    let m = this.messages.at(-1);
    if (m?.role !== role || (chunks && m.chunks && m.chunks !== chunks)) {
      m = { id: crypto.randomUUID(), role, parts: [] };
      this.messages.push(m);
    }
    if (chunks) m.chunks = chunks;
    return m;
  }

  private add(role: Message["role"], type: "text" | "reasoning", text: string, chunks?: string | null) {
    const m = this.last(role, chunks);
    const tail = m.parts.at(-1);
    if (tail?.type === type) tail.text = `${tail.text as string}${text}`;
    else m.parts.push({ type, text, state: "done" });
  }

  /** The person's message, as the turn sent it. */
  said(parts: Part[]) {
    this.messages.push({ id: crypto.randomUUID(), role: "user", parts: parts.map((p) => (p.type === "file" && typeof p.url === "string" ? { ...p, url: this.attached(p.url) } : p)) });
  }

  apply(u: acp.SessionUpdate): Promise<void> | undefined {
    switch (u.sessionUpdate) {
      case "user_message_chunk":
        if (u.content.type === "text" && this.stopped?.test(u.content.text.trim())) this.cut();
        // A picture's name, handed as a block of its own before it (prompt.ts `promptOf`), stays a part of its own: the picture's, not the words'.
        else if (u.content.type === "text" && namesAttachment(u.content.text)) this.last("user", u.messageId).parts.push({ type: "text", text: u.content.text, state: "done" });
        else if (u.content.type === "text") this.add("user", "text", u.content.text, u.messageId);
        else if (u.content.type === "image") this.last("user", u.messageId).parts.push({ type: "file", mediaType: u.content.mimeType, url: this.attached(`data:${u.content.mimeType};base64,${u.content.data}`) });
        break;
      case "agent_message_chunk":
        if (u.content.type === "text") this.add("assistant", "text", u.content.text);
        break;
      case "agent_thought_chunk":
        if (u.content.type === "text") this.add("assistant", "reasoning", u.content.text);
        break;
      case "tool_call": {
        const call: Called = { title: u.title, name: u.name, kind: u.kind, locations: u.locations, _meta: u._meta, rawInput: u.rawInput };
        this.started.set(u.toolCallId, call);
        const part: Part = {
          type: "dynamic-tool",
          toolName: toolName(call, this.server),
          ...described(call, this.server, this.folder),
          toolCallId: u.toolCallId,
          state: "input-available",
          input: toolInput(call),
        };
        this.parts.set(u.toolCallId, part);
        this.last("assistant").parts.push(part);
        this.print(u.toolCallId, u);
        if (u.status === "completed" || u.status === "failed") return this.finish(part, u, call);
        break;
      }
      case "tool_call_update": {
        const part = this.part(u.toolCallId);
        if (!part) break;
        this.print(u.toolCallId, u);
        const prev = this.started.get(u.toolCallId);
        const merged = prev ? mergeCall(prev, u) : u;
        if (prev) this.started.set(u.toolCallId, merged);
        if (u.rawInput !== undefined && u.rawInput !== null) {
          part.toolName = toolName(merged, this.server);
          const desc = described(merged, this.server, this.folder);
          if (desc.title) part.title = desc.title;
          else delete part.title;
          if (desc.kind) part.kind = desc.kind;
          else delete part.kind;
          part.input = toolInput(merged);
        }
        if (u.status === "completed" || u.status === "failed") return this.finish(part, u, merged);
        break;
      }
      default:
        break;
    }
    return undefined;
  }
}

/** A message's text with what the agent was told first taken off, where it begins it. */
const unsaid = (text: string, opening: string) => (opening && text.startsWith(opening) ? text.slice(opening.length).replace(/^\n+/, "") : text);

/** The person's message as they typed it: its words those the turn kept (TurnRecord `typed`), its pictures, each after its name, as the agent replayed them; else the agent's words without what it was told first. */
function asTyped(parts: readonly Part[], typed: string | undefined, opening: string): Part[] {
  const words = (p: Part, i: number) => p.type === "text" && typeof p.text === "string" && !isLabel(parts, i);
  if (typed === undefined) return parts.map((p, i) => (words(p, i) ? { ...p, text: unsaid(p.text as string, opening) } : p));
  // The words where the agent's first text part was, the pictures around them as it replayed them.
  const at = Math.max(parts.findIndex(words), 0);
  const pictures = parts.filter((p, i) => !words(p, i));
  return [...pictures.slice(0, at), { ...(parts.find(words) ?? { type: "text", state: "done" }), text: typed }, ...pictures.slice(at)];
}

// Codex persists realtime handoffs as synthetic user messages. They have no text-turn record.
const REALTIME_DELEGATION = /^<realtime_delegation>\n(?:  <source>(handoff|transcript_tail_flush)<\/source>\n)?  <input>([\s\S]*?)<\/input>(?:\n  <transcript_delta>[\s\S]*?<\/transcript_delta>)?\n<\/realtime_delegation>$/;

/**
 * A session's messages as the panel reads them: each exchange stamped
 * with the turn it was — the session's turns on record, in order, the
 * k-th message from the person the k-th turn's — so the panel tells whose
 * model answered and how it ended, folds what came before a clear, and
 * lays it among the app's own agent's messages by time; one with no turn on
 * record is put just after the one before it, the first at the session's
 * start (`from`). The person's message reads as they typed it, where the
 * turn kept that (TurnRecord `typed`), the agent's replay holding what it
 * was handed: the opening at the head of the conversation, what they
 * pointed at, Fix's request. A turn on record from before it kept them has
 * what the agent was told once at the head of the conversation (`opening`)
 * taken off its first message, where it begins it; one whose opening's
 * words have changed since shows it.
 *
 * A message the turn sent after the person's (`TurnRecord.sent`) is no turn
 * of its own: one they queued is marked so, which the page's thread puts
 * into the answer where it went in (protocol.ts attachTurns), and the gate's
 * and the system's own (acp/refused.ts) are notes, left out as the harness's
 * own agent's are. Each is known by
 * its words, in the order the turn sent them, one the agent's replay does
 * not hold passed over; a message from the person none of them is starts
 * the next turn.
 *
 * Each tool call reads as the app knows it, from its turn's record
 * (TurnRecord `calls`, `known`), and a message another document sent as
 * that document's (TurnRecord `received`, or its follow-up's).
 */
export function stamped(messages: readonly Message[], turns: readonly TurnRecord[], opening: string, from: number, agent?: string): UIMessage[] {
  const out: UIMessage[] = [];
  const calls: Record<string, AcpCall> = Object.assign({}, ...turns.map((t) => t.calls ?? {}));
  let k = -1;
  let at = from;
  let sent: NonNullable<TurnRecord["sent"]> = [];
  let voice = false;
  let carryover = false;
  for (const m of messages) {
    const words = m.parts.flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("");
    const i = m.role === "user" ? sent.findIndex((x) => x.text === words) : -1;
    const within = i >= 0 ? sent.splice(0, i + 1)[i] : undefined;
    if (m.role === "user" && !within) {
      const delegation = agent === "codex" && turns[k + 1]?.typed !== words ? REALTIME_DELEGATION.exec(words) : null;
      voice = delegation !== null;
      carryover = delegation?.[1] === "transcript_tail_flush";
      if (carryover) continue;
      if (delegation) {
        at += 2;
        out.push({ id: m.id, role: "user", parts: [{ type: "text", text: delegation[2] }], metadata: { createdAt: at } });
        continue;
      }
      k++;
      at = turns[k]?.startedAt ?? at + 2;
      sent = [...(turns[k]?.sent ?? [])];
    }
    if (carryover) continue;
    const turn = voice ? undefined : turns[k]?.turn;
    const parts = m.role === "user" && !within ? asTyped(m.parts, turns[k]?.typed, opening) : m.parts.map((p) => (p.type === "dynamic-tool" ? known(p, calls[p.toolCallId as string]) : p));
    const marks = within ? { [within.kind === "queued" ? "queued" : "note"]: true } : {};
    // Who sent it, where another document did, is the turn's record's: the agent's replay holds only the words it read, and a follow-up another document sent holds none of the person's.
    const received = m.role !== "user" ? undefined : within ? (within.received ? [within.received] : undefined) : turns[k]?.received;
    out.push({ id: m.id, role: m.role, parts, metadata: { createdAt: m.role === "user" && !within ? at : at + 1, ...(turn ? { turn } : {}), ...marks, ...(received?.length ? { received } : {}), ...(within?.received ? { display: "" } : {}) } } as UIMessage);
  }
  return out;
}

import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { brand } from "@platform/shared/built.ts";
import { perProcess } from "@platform/shared/process.ts";
import { geminiDir } from "./antigravity";
import { claudeAdapterPath, ensureClaudeAdapter } from "./claudeAdapter";
import { INSTALLED_IN, SYSTEM_PLACES } from "./places";

/**
 * The coding agents a person may already have, which a turn can run on over
 * the Agent Client Protocol: Claude Code and Codex through their
 * adapters, opencode and Antigravity directly, and Hermes through its own
 * `acp` command. Each runs with the person's
 * real home directory, config, MCP servers, skills, rules, memory, and full
 * native tools; the document's MCP server is passed beside them per session
 * (session.ts), and the domain's guide is attached as session, process or
 * first-message instructions (`instructions`). Of the person's MCP servers, the one their
 * Settings connected to this app (`SERVER_NAME`) is left out where the agent
 * can be told to, taken the place of by the session's own under its name
 * (`serverName`), or left out of Antigravity's folder of files given it in
 * place of theirs (antigravity.ts): the session has the app's own, and a
 * second door to the same tools takes the work out of the turn.
 */
export interface AcpAgent {
  id: string;
  /** What the person knows it as. */
  name: string;
  /** Its program on this machine; null where it is not installed. */
  find(): string | null;
  /** Optional one-time async preparation (e.g., fetching an on-demand ACP adapter) before `launch()`. */
  prepare?(home: string): Promise<void>;
  /** The process that speaks ACP for it, its program at `bin`, with an app scratch dir (`home`) and the domain's guide. */
  launch(bin: string, home: string, guide: string): { command: string; args: string[]; env: Record<string, string> };
  /** Session `_meta` options, including appended instructions (`told`) when `instructions === "session"` and the document's MCP server name (`server`). */
  meta?(told?: string, server?: string): Record<string, unknown>;
  /** What each tool of the document's MCP server says of itself to it alone (`_meta`). */
  toolMeta?: Record<string, unknown>;
  /**
   * Where its instructions are set: each session's (`meta`), the process's
   * (`launch`, with opening heading the first message), or the conversation's
   * own first message (`prompt`, with the opening, for an agent whose ACP
   * session takes no system prompt: Hermes).
   */
  instructions: "session" | "process" | "prompt";
  /** Every cache write of its sessions is kept an hour, as `meta` tells them. */
  cacheHour?: true;
  /** How its replay of a conversation says a turn was stopped, in a message as if from the person. */
  stopped?: RegExp;
  /** ACP `authenticate` method id to invoke on startup, where the agent does not pick up credentials on its own. */
  authenticate?: string;
  /** The name a new session's server goes under where not the app's own: the person's own entry's, where it is as the app writes it (`plain`), which the session's then takes the place of. */
  serverName?(plain: boolean): string | undefined;
  /** Its question's box of words beside a single pick (`<key>_custom`) is read in place of the pick, so a person's pick and words both go in the box (questions.ts `wordsWithPick`). */
  wordsReplacePick?: true;
  /** Its launch reads the person's MCP configuration file, so connecting or disconnecting in Settings marks a running process stale for the next turn. */
  relaunchOnConfig?: true;
  /** Supports full-duplex realtime voice sessions outside the ACP adapter. */
  realtimeVoice?: true;
}

/**
 * What Claude Code tells the programs it starts of the session they are started in, by the variables' names. An app the
 * person's own agent started outlives that session, and the agents it runs itself are in none of theirs.
 */
export const OF_A_SESSION = /^(?:CLAUDECODE|AI_AGENT|CLAUDE_(?:PID|EFFORT|PROJECT_DIR)|CLAUDE_CODE_(?:SESSION|CHILD|LAUNCHED_BY|MESSAGING)_\w+|CLAUDE_CODE_(?:ENTRYPOINT|EXECPATH|TASK_LIST_ID))$/;

/** Listeners registered by live agent sessions (`session.ts`) when a tool's MCP config file changes (`connect.ts`). */
const configListeners = () => perProcess("acpConfigChanged", () => new Set<(id: string) => void>());

/** Register a listener for MCP config edits on agents that read their config at launch (`relaunchOnConfig`). */
export function onAgentConfigChanged(listener: (id: string) => void): void {
  configListeners().add(listener);
}

/** Notify live sessions when `connect.ts` edits a tool's MCP config, without eagerly loading `session.ts` or the ACP SDK. */
export function notifyToolConfigChanged(id: string): void {
  if (!AGENTS.find((a) => a.id === id)?.relaunchOnConfig) return;
  for (const listener of configListeners()) listener(id);
}

/** The name the app's MCP server goes under in the person's tools, where they connected it: the brand's id. */
export const SERVER_NAME = brand().id;

/** The reason an agent cannot be used, in the person's words. */
export class AcpUnavailable extends Error {}

/** It cannot be used for want of a sign-in, which signing in mends. */
export class NotSignedIn extends AcpUnavailable {}

const require = createRequire(import.meta.url);
const home = homedir();
const windows = process.platform === "win32";

/** The names a program goes by in a folder: its own, and on Windows each ending PATHEXT names (`.exe` before `.cmd`). */
function namesOf(name: string): string[] {
  if (!windows) return [name];
  return (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean)
    .map((ext) => `${name}${ext.toLowerCase()}`);
}

/**
 * A program on PATH or at one of its installer's locations, skipping
 * `node_modules/.bin` so pnpm's adapter shims are never mistaken for the user's CLI.
 */
function which(name: string, places: string[]): string | null {
  for (const dir of [...(process.env.PATH ?? "").split(delimiter), ...places, ...SYSTEM_PLACES]) {
    if (!dir || /[/\\]node_modules[/\\]\.bin$/.test(dir)) continue;
    for (const named of namesOf(name)) {
      const at = join(dir, named);
      try {
        accessSync(at, windows ? constants.F_OK : constants.X_OK);
        if (statSync(at).isFile()) return at;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

/**
 * Resolves an npm Windows `.cmd`/`.bat` launcher to the underlying `.exe` or
 * Node script so callers can spawn it directly without a shell.
 */
export function launched(at: string): { exe?: string; script?: string } {
  if (!windows || !/\.(cmd|bat)$/i.test(at)) return {};
  let text: string;
  try {
    text = readFileSync(at, "utf8");
  } catch {
    return {};
  }
  const target = [...text.matchAll(/"%~?dp0%?[\\/]([^"%]+)"/gi)]
    .map((m) => join(dirname(at), ...m[1]!.split(/[\\/]/)))
    .filter((p) => !/[\\/]node(\.exe)?$/i.test(p) && existsSync(p))
    .at(-1);
  if (!target) return {};
  if (/\.exe$/i.test(target)) return { exe: target };
  const exe = programIn(packageOf(target), `${basename(at).replace(/\.(cmd|bat)$/i, "")}.exe`);
  return { script: target, ...(exe ? { exe } : {}) };
}

function packageOf(file: string): string {
  let dir = dirname(file);
  for (let up = dirname(dir); up !== dir; dir = up, up = dirname(dir)) {
    if (basename(up) === "node_modules" || (basename(up).startsWith("@") && basename(dirname(up)) === "node_modules")) return dir;
  }
  return dirname(file);
}

function programIn(dir: string, name: string): string | undefined {
  let level = [dir];
  for (let depth = 0; depth < 8 && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const d of level) {
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(d, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return join(d, e.name);
        if (e.isDirectory()) next.push(join(d, e.name));
      }
    }
    level = next;
  }
  return undefined;
}

/** Providers configured in the user's real `~/.config/opencode/opencode.json[c]` (for status.ts detection). */
export function opencodeProviders(): string[] {
  const dir = join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "opencode");
  for (const file of ["opencode.json", "opencode.jsonc"]) {
    try {
      const errors: ParseError[] = [];
      const config = parseJsonc(readFileSync(join(dir, file), "utf8"), errors, { allowTrailingComma: true }) as { provider?: unknown } | undefined;
      if (errors.length || !config) continue;
      if (config.provider && typeof config.provider === "object" && !Array.isArray(config.provider)) {
        return Object.keys(config.provider as Record<string, unknown>);
      }
    } catch {
      // Not there, or not JSON this reads.
    }
  }
  return [];
}

/** Parse a JSON object from an env var so app overrides merge instead of replacing user config. */
export function envJsonObject(name: string): Record<string, unknown> {
  const raw = process.env[name];
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Writes the guide file referenced by opencode's `OPENCODE_CONFIG_CONTENT.instructions`. */
function opencodeGuide(at: string, guide: string): string {
  mkdirSync(at, { recursive: true });
  const file = join(at, "guide.md");
  writeFileSync(file, guide);
  return file;
}

export const AGENTS: AcpAgent[] = [
  {
    id: "claude",
    name: "Claude Code",
    find: () => {
      const at = which("claude", INSTALLED_IN.claude!(home));
      const real = at ? launched(at) : {};
      return real.exe ?? real.script ?? at;
    },
    cacheHour: true,
    // In the prompt from the first request; the person's other MCP tools wait behind its tool search.
    toolMeta: { "anthropic/alwaysLoad": true },
    stopped: /^\[Request interrupted by user[^\]\n]*\]$/,
    instructions: "session",
    prepare: (at) => ensureClaudeAdapter(at),
    launch: (bin, at) => ({ command: process.execPath, args: [claudeAdapterPath(at)], env: { CLAUDE_CODE_EXECUTABLE: bin } }),
    meta: (told) => ({
      ...(told ? { systemPrompt: { append: told } } : {}),
      claudeCode: {
        options: {
          // A denied server is never started; the person's own settings deny it to no other session.
          settings: { deniedMcpServers: [{ serverName: SERVER_NAME }] },
          thinking: { type: "adaptive", display: "summarized" },
          env: {
            CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
            CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
            CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
          },
        },
      },
    }),
  },
  {
    id: "codex",
    name: "Codex",
    realtimeVoice: true,
    find: () => {
      const at = which("codex", INSTALLED_IN.codex!(home));
      return (at && launched(at).exe) ?? at;
    },
    instructions: "process",
    launch: (bin, _at, guide) => {
      const prev = envJsonObject("CODEX_CONFIG");
      return {
        command: process.execPath,
        args: [require.resolve("@agentclientprotocol/codex-acp")],
        env: {
          CODEX_PATH: bin,
          CODEX_CONFIG: JSON.stringify({ ...prev, developer_instructions: guide }),
          // codex-acp otherwise leaves out a session's server whose name the person's config has, the app's own then never reached.
          DISABLE_MCP_CONFIG_FILTERING: "true",
        },
      };
    },
    // Codex merges the person's servers with the session's, two of a name into one with the session's address and headers, so under the name of the
    // person's entry for the app the session's is the only one; not where that entry holds more than Settings writes (switched off, tools held back), which the session's would take on.
    serverName: (plain) => (plain ? SERVER_NAME : undefined),
  },
  {
    id: "opencode",
    name: "opencode",
    // opencode 2.4.3's question tool answers with the box's words where there are any, the pick dropped.
    wordsReplacePick: true,
    find: () => {
      const at = which("opencode", INSTALLED_IN.opencode!(home));
      const real = at ? launched(at) : {};
      return real.exe ?? real.script ?? at;
    },
    instructions: "process",
    launch: (bin, at, guide) => {
      const prev = envJsonObject("OPENCODE_CONFIG_CONTENT");
      const prevInstructions = Array.isArray(prev.instructions) ? prev.instructions.filter((x): x is string => typeof x === "string") : [];
      const prevMcp = prev.mcp && typeof prev.mcp === "object" && !Array.isArray(prev.mcp) ? (prev.mcp as Record<string, unknown>) : {};
      return {
        ...(/\.(js|mjs|cjs)$/i.test(bin) || (windows && !/\.(exe|com)$/i.test(bin)) ? { command: process.execPath, args: [bin, "acp"] } : { command: bin, args: ["acp"] }),
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...prev,
            instructions: [...prevInstructions, opencodeGuide(at, guide)],
            // A whole entry, switched off: opencode 2 lets a partial one leave the person's as it was. `mcp.<name>` is the layout opencode 1 reads too.
            mcp: { ...prevMcp, [SERVER_NAME]: { type: "remote", url: "http://127.0.0.1/", oauth: false, enabled: false } },
          }),
        },
      };
    },
  },
  {
    id: "agy",
    name: "Antigravity",
    relaunchOnConfig: true,
    find: () => which("agy", INSTALLED_IN.agy!(home)),
    instructions: "session",
    authenticate: "oauth-personal",
    launch: (bin, at) => {
      const gemini = geminiDir(at, home, SERVER_NAME);
      return { command: bin, args: ["acp", "--disable-telemetry", ...(gemini ? ["--gemini-dir", gemini.dir, "--app-data-dir", gemini.appData] : [])], env: AGY_ENV };
    },
    meta: (told, server) => {
      const antigravity = {
        ...(told ? { systemPrompt: { append: told } } : {}),
        ...(server ? { eagerMcpServers: [server] } : {}),
      };
      return Object.keys(antigravity).length ? { antigravity } : {};
    },
  },
  {
    id: "hermes",
    name: "Hermes",
    find: () => {
      const at = which("hermes", INSTALLED_IN.hermes!(home));
      const real = at ? launched(at) : {};
      return real.exe ?? real.script ?? at;
    },
    instructions: "prompt",
    launch: (bin) =>
      /\.(js|mjs|cjs)$/i.test(bin) || (windows && !/\.(exe|com)$/i.test(bin))
        ? { command: process.execPath, args: [bin, "acp"], env: {} }
        : { command: bin, args: ["acp"], env: {} },
  },
];

/** Keep SSH_CONNECTION so agy never spontaneously opens a browser during auth checks. */
const AGY_ENV: Record<string, string> = { SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0" };

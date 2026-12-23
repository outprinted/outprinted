import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { applyEdits, findNodeAtLocation, getNodeValue, modify, type Node, parseTree, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { brand } from "@platform/shared/built.ts";
import { atomicWrite } from "@platform/shared/files.ts";
import { notifyToolConfigChanged, SERVER_NAME } from "./acp/agents";
import { markOf } from "./acp/marks";
import { placesOf } from "./acp/places";
import type { Clue } from "./author";
import type { Mark } from "./protocol";
import { whoBuilt } from "./resolve";

/**
 * Connecting the person's own coding agents to an app's MCP server:
 * writes how it is reached (`Reach`) into each tool's MCP configuration
 * (`~/.claude.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json`,
 * `~/.gemini/config/mcp_config.json`, `~/.config/opencode/opencode.json`),
 * and Disconnect removes only what Connect added. Pre-existing or hand-edited
 * entries of the same name are never overwritten. What it wrote where is
 * the app's to keep (`Connections`).
 */

/** How a tool reaches the app's server: at its address, while the app runs; or by the app's command, which the tool runs itself, and which starts the app. */
export type Reach = { readonly url: string } | Run;

interface Run {
  readonly command: string;
  readonly args: readonly string[];
}

/** The app's command as npm runs it, the package of its id: at a `version`, as npm asks the network for the newest of one with none each time it starts. */
export function byCommand(version: string, h: Pick<Here, "platform"> = here()): Reach {
  const args = ["-y", `${SERVER_NAME}@${version}`, "mcp"];
  // npm's own is a script of Windows' shell, which no program there starts without it.
  return h.platform === "win32" ? { command: "cmd", args: ["/c", "npx", ...args] } : { command: "npx", args };
}

/**
 * A tool's configuration the app wrote itself into: which tool, in which
 * file, how it reaches the app, and what it created so Disconnect removes
 * only that.
 */
export interface Connected {
  tool: string;
  file: string;
  /** The MCP address written there. */
  url?: string;
  /** Or the command. */
  run?: Run;
  made: "file" | "section" | "servers" | "entry";
  /** For TOML files, the exact block added. */
  text?: string;
  /** The first folder the app made for the file, where it made one. */
  folder?: string;
}

/** What the app keeps of what Connect wrote, and how long the tools that are told so wait for a call of its server. */
export interface Connections {
  readonly connected: () => readonly Connected[];
  readonly change: (next: (connected: readonly Connected[]) => Connected[]) => void;
  /** In seconds: Codex's `tool_timeout_sec`, Antigravity's `timeoutSeconds`. */
  readonly timeoutS: number;
}

/** A tool the app connects, as Settings lists it. */
export interface ToolState {
  id: string;
  name: string;
  installed: boolean;
  /** The file the app writes, as a person finds it: under `~` where it is in their home. */
  file: string;
  connected: boolean;
  /** The mark it is known by, where one is. */
  mark?: Mark;
}

/** Where a tool's configuration is, and whether it is installed, read from the environment the server runs in. */
export interface Here {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  platform: NodeJS.Platform;
}

const here = (): Here => ({ env: process.env, home: homedir(), platform: process.platform });

interface Tool {
  id: string;
  name: string;
  /** Its command: found, the tool is installed (`installed`). */
  command: string;
  /** For a tool whose program its installer may put nowhere a command is found (Cursor's on a Mac), the folder it makes for itself as it first runs, which there is the tool installed too. */
  folders?: (h: Here) => string[];
  file: (h: Here) => string;
  /** The entry for the server reached so, told to wait `timeoutS` for a call where the tool is told so: an object of JSON, or a table of TOML. */
  entry: (to: Reach, timeoutS: number) => Record<string, unknown>;
  /** The entry's field that holds the address. */
  urlKey: string;
  /** Where in its file its list of servers is. */
  servers: string[];
  /** Other places it reads servers from, where one of the name is the person's too: a file, and where its list is. */
  others?: (h: Here) => Array<{ file: string; servers: string[] }>;
  toml?: true;
}

/** opencode's global configuration files, the one its own `mcp add` writes first. */
function opencodeFiles(h: Here): [string, string] {
  const [json, jsonc] = ["opencode.json", "opencode.jsonc"].map((f) => join(h.env.XDG_CONFIG_HOME || join(h.home, ".config"), "opencode", f)) as [string, string];
  return !existsSync(json) && existsSync(jsonc) ? [jsonc, json] : [json, jsonc];
}

/** How long Codex is told to wait for the command to start, in seconds: npm downloads it the first time, and Codex gives a server ten. */
const STARTS_IN_S = 60;

const TOOLS: Tool[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    file: (h) => join(h.env.CLAUDE_CONFIG_DIR || h.home, ".claude.json"),
    entry: (to) => ("url" in to ? { type: "http", url: to.url } : { type: "stdio", ...to }),
    urlKey: "url",
    servers: ["mcpServers"],
    // A server it starts for one project has that project's own too. Those of the project's `.mcp.json` it uses only once the person allows them.
    others: (h) => {
      const file = join(h.env.CLAUDE_CONFIG_DIR || h.home, ".claude.json");
      const project = h.env.CLAUDE_PROJECT_DIR;
      return [["mcpServers"], ...(project ? [["projects", project, "mcpServers"]] : [])].map((servers) => ({ file, servers }));
    },
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    file: (h) => join(h.env.CODEX_HOME || join(h.home, ".codex"), "config.toml"),
    entry: (to, timeoutS) => ({ ...("url" in to ? to : { ...to, startup_timeout_sec: STARTS_IN_S }), tool_timeout_sec: timeoutS }),
    urlKey: "url",
    servers: ["mcp_servers"],
    toml: true,
  },
  {
    id: "cursor",
    name: "Cursor",
    command: "cursor",
    folders: (h) => [join(h.home, ".cursor")],
    file: (h) => join(h.home, ".cursor", "mcp.json"),
    entry: (to) => ({ ...to }),
    urlKey: "url",
    servers: ["mcpServers"],
  },
  {
    id: "agy",
    name: "Antigravity",
    command: "agy",
    file: (h) => join(h.home, ".gemini", "config", "mcp_config.json"),
    entry: (to, timeoutS) => ({ ...("url" in to ? { serverUrl: to.url } : to), timeoutSeconds: timeoutS }),
    urlKey: "serverUrl",
    servers: ["mcpServers"],
  },
  {
    id: "opencode",
    name: "opencode",
    command: "opencode",
    file: (h) => opencodeFiles(h)[0],
    entry: (to) => ("url" in to ? { type: "remote", url: to.url, oauth: false } : { type: "local", command: [to.command, ...to.args] }),
    urlKey: "url",
    servers: ["mcp", "servers"],
    // opencode 1's layout has its servers in `mcp` itself, which opencode 2 reads too.
    others: (h) => opencodeFiles(h).flatMap((file) => [["mcp"], ["mcp", "servers"]].map((servers) => ({ file, servers }))),
  },
];

/** Whether a tool is installed: its command on the PATH or where its installer puts it (places.ts `placesOf`), or, for a tool that has one, its own folder. */
const installed = (t: Tool, h: Here) => found(t.command, h, placesOf(t.id, h.home) ?? []) || (t.folders?.(h) ?? []).some((f) => existsSync(f));

/** Whether `command` is a program on the PATH or in one of `places`: on Windows with each of PATHEXT's endings, as the shell finds one; not a package's launcher in a node_modules/.bin, which pnpm puts first on a script's PATH. */
function found(command: string, h: Here, places: readonly string[]): boolean {
  // Windows matches names whatever their case; a test of it on Linux finds npm's claude.cmd by its own.
  const endings = h.platform === "win32" ? (h.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).flatMap((e) => [e, e.toLowerCase()]) : [""];
  const separator = h.platform === "win32" ? ";" : delimiter;
  for (const dir of [...(h.env.PATH ?? h.env.Path ?? "").split(separator), ...places].filter((d) => d && !/[/\\]node_modules[/\\]\.bin$/.test(d)))
    for (const ending of endings) {
      try {
        if (statSync(join(dir, command + ending)).isFile()) return true;
      } catch {
        // Not there.
      }
    }
  return false;
}

/** A tool's file as its person reads it: from the home's ~ on a Mac and Linux; on Windows by its whole path, as Windows writes it, ~ being no folder there. */
const shown = (file: string, h: Here) => (h.platform === "win32" ? file.replaceAll("/", "\\") : file.startsWith(h.home) ? `~${file.slice(h.home.length)}` : file);

/** What the app wrote into a tool's configuration, wherever that was. */
const connectedOf = (tool: Tool, kept: Connections): Connected | undefined => kept.connected().find((c) => c.tool === tool.id);

/** How the tool reaches the app by what was written. */
const reachOf = ({ run, url }: Connected): Reach | undefined => run ?? (url === undefined ? undefined : { url });

/** The tools, each installed or not and connected or not. */
export function toolStates(kept: Connections, h: Here = here()): ToolState[] {
  return TOOLS.map((t) => {
    const mark = markOf(t.id);
    return { id: t.id, name: t.name, installed: installed(t, h), file: shown(connectedOf(t, kept)?.file ?? t.file(h), h), connected: !!connectedOf(t, kept), ...(mark ? { mark } : {}) };
  });
}

/** The entries a tool's own configuration has for the app, one of each place it reads servers from, whoever wrote them. Throws where a file cannot be read. */
function entriesOf(tool: Tool, h: Here): unknown[] {
  const places = tool.others ? tool.others(h) : [{ file: tool.file(h), servers: tool.servers }];
  return places.flatMap(({ file, servers }) => {
    const text = textOf(file);
    if (text.trim() === "") return [];
    const node = tool.toml ? undefined : findNodeAtLocation(treeOf(text, file), [...servers, SERVER_NAME]);
    const entry: unknown = tool.toml ? (tomlOf(text, file)[servers[0]!] as Record<string, unknown> | undefined)?.[SERVER_NAME] : node && getNodeValue(node);
    return entry === undefined ? [] : [entry];
  });
}

/**
 * Whether a tool's own entry for the app holds nothing but what Settings
 * writes into one, an address, whatever its values, or there is none: an entry a
 * session's server can take the place of under its name (agents.ts
 * `serverName`) without taking anything of the person's with it, as
 * switching it off or holding some of its tools back. False where the
 * file cannot be read.
 */
export function plainEntry(id: string, h: Here = here()): boolean {
  const tool = TOOLS.find((t) => t.id === id);
  if (!tool) return false;
  try {
    const written = tool.entry({ url: "" }, 0);
    return entriesOf(tool, h).every((entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) && Object.keys(entry).every((k) => k in written));
  } catch {
    return false;
  }
}

/** Whether the tool whose MCP client is `client` has the app in its own configuration, whoever wrote it there. False for a tool the app does not connect, and where a file cannot be read. */
export function configured(client: Clue["client"], h: Here = here()): boolean {
  const { harness } = whoBuilt({ client });
  const tool = TOOLS.find((t) => t.name === harness);
  try {
    return !!tool && entriesOf(tool, h).length > 0;
  } catch {
    return false;
  }
}

/**
 * A tool's file written whole or not at all, as it was but for the text:
 * where it is a link (a person's dotfiles), the file it leads to, the link
 * kept; with the mode it had (Claude Code keeps its file its user's
 * alone), a new one its user's alone.
 */
function writeKeeping(file: string, text: string) {
  let target = file;
  let mode = 0o600;
  try {
    target = realpathSync(file);
    mode = statSync(target).mode & 0o777;
  } catch {
    // A new file.
  }
  atomicWrite(target, text, { mode });
}

/** A file's text, "" where there is none. */
function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

/** The text with a property added at the end of `object`, in the file's own layout: on lines of its own, or on the last property's line where that shares one. */
function withProperty(text: string, object: Node, name: string, value: unknown): string {
  const unit = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const before = (at: number) => text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  const put = (at: number, added: string) => text.slice(0, at) + added + text.slice(at);
  const last = object.children!.at(-1);
  const lead = last && before(last.offset);
  if (last && lead!.trim() !== "") return put(last.offset + last.length, `, ${JSON.stringify(name)}: ${JSON.stringify(value)}`);
  const outer = /^[ \t]*/.exec(before(object.offset))![0];
  const indent = lead ?? outer + unit;
  const added = `${eol}${indent}${JSON.stringify(name)}: ${JSON.stringify(value, null, unit).replaceAll("\n", eol + indent)}`;
  if (last) return put(last.offset + last.length, `,${added}`);
  const open = /^[ \t]*\}/.test(text.slice(object.offset + 1));
  return put(object.offset + 1, added + (open ? eol + outer : ""));
}

/** The text without the property at `path`, and without the comma that set it apart. */
function withoutProperty(text: string, tree: Node, path: string[]): string {
  const property = findNodeAtLocation(tree, path)!.parent!;
  const object = property.parent!;
  const all = object.children!;
  const at = all.indexOf(property);
  const end = property.offset + property.length;
  if (at > 0) return text.slice(0, all[at - 1]!.offset + all[at - 1]!.length) + text.slice(end);
  if (all.length > 1) return text.slice(0, property.offset) + text.slice(all[1]!.offset);
  const rest = text.slice(end, object.offset + object.length - 1).replace(/^\s*,/, "");
  return text.slice(0, object.offset + 1) + (rest.trim() === "" ? "" : rest) + text.slice(object.offset + object.length - 1);
}

/** A file's JSON tree, or why it cannot be changed safely. */
function treeOf(text: string, file: string) {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length || !tree || tree.type !== "object") throw new Error(`${file} is not a JSON object the app can add to: it was left as it is.`);
  return tree;
}

/** A TOML file's tables, or why it cannot be changed safely. */
function tomlOf(text: string, file: string): Record<string, unknown> {
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${file} is not TOML the app can read: it was left as it is.`);
  }
}

/** A table of TOML for the entry: its keys and values, quoted where a key is not bare. */
function tomlTable(servers: string, entry: Record<string, unknown>, eol: string): string {
  const key = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
  const value = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(value).join(", ")}]`;
    return typeof v === "string" || typeof v === "number" ? JSON.stringify(v) : `{ ${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${key(k)} = ${value(x)}`).join(", ")} }`;
  };
  return [`[${servers}.${key(SERVER_NAME)}]`, ...Object.entries(entry).map(([k, v]) => `${key(k)} = ${value(v)}`)].join(eol) + eol;
}

/**
 * Whether what the app wrote into a tool's configuration is there still, as
 * it wrote it. Throws where the file is no longer one it can read.
 */
function stands(tool: Tool, connected: Connected, { timeoutS }: Connections): boolean {
  const text = textOf(connected.file);
  if (tool.toml) return !!connected.text && text.includes(connected.text);
  const to = reachOf(connected);
  const node = to && findNodeAtLocation(treeOf(text, connected.file), [...tool.servers, SERVER_NAME]);
  return !!node && connects(getNodeValue(node), tool.entry(to, timeoutS));
}

/**
 * Write how the server is reached into the tool's configuration, in place of
 * what the app wrote there before. Throws without writing if the tool is not
 * installed, its file cannot be parsed, or it already has a server of that
 * name that the app did not write.
 */
export function connectTool(id: string, to: Reach, kept: Connections, h: Here = here()): void {
  const tool = TOOLS.find((t) => t.id === id);
  if (!tool) throw new Error(`There is no tool ${id} to connect.`);
  if (!installed(tool, h)) throw new Error(`${tool.name} is not installed on this computer.`);
  const before = connectedOf(tool, kept);
  if (before && alike(reachOf(before), to) && textOf(before.file).trim() !== "" && stands(tool, before, kept)) return;
  if (before) disconnectTool(id, kept, h);
  const file = tool.file(h);
  const text = textOf(file);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const taken = (file: string) => new Error(`${tool.name} already has a server named ${SERVER_NAME} in ${shown(file, h)}, which ${brand().name} did not write: remove it there, then connect again.`);
  for (const other of tool.others?.(h) ?? []) {
    const there = textOf(other.file);
    if (there.trim() !== "" && findNodeAtLocation(treeOf(there, shown(other.file, h)), [...other.servers, SERVER_NAME])) throw taken(other.file);
  }
  let wrote: { text: string; made: Connected["made"]; added?: string };
  if (tool.toml) {
    const servers = tomlOf(text, file)[tool.servers[0]!] as Record<string, unknown> | undefined;
    if (servers && SERVER_NAME in servers) throw taken(file);
    const added = (text === "" ? "" : text.endsWith(eol) ? eol : eol + eol) + tomlTable(tool.servers[0]!, tool.entry(to, kept.timeoutS), eol);
    wrote = { text: text + added, made: text === "" ? "file" : "entry", added };
  } else {
    const tree = text.trim() === "" ? undefined : treeOf(text, file);
    // How much of the way to the list of servers the file has.
    let has = 0;
    for (let node; tree && has < tool.servers.length && (node = findNodeAtLocation(tree, tool.servers.slice(0, has + 1))); has += 1)
      if (node.type !== "object") throw new Error(`${shown(file, h)} has an ${tool.servers.slice(0, has + 1).join(".")} that is not a list of servers: it was left as it is.`);
    const path = [...tool.servers, SERVER_NAME];
    if (tree && findNodeAtLocation(tree, path)) throw taken(file);
    const added = path.slice(has + 1).reduceRight<unknown>((inside, name) => ({ [name]: inside }), tool.entry(to, kept.timeoutS));
    if (!tree) wrote = { text: `${JSON.stringify({ [path[0]!]: added }, null, 2)}\n`, made: "file" };
    else {
      const made = has === tool.servers.length ? "entry" : has === tool.servers.length - 1 ? "servers" : "section";
      wrote = { text: withProperty(text, has === 0 ? tree : findNodeAtLocation(tree, path.slice(0, has))!, path[has]!, added), made };
    }
  }
  const folder = mkdirSync(dirname(file), { recursive: true });
  writeKeeping(file, wrote.text);
  kept.change((all) => [...all, { tool: tool.id, file, ...("url" in to ? { url: to.url } : { run: to }), made: wrote.made, ...(wrote.added !== undefined ? { text: wrote.added } : {}), ...(folder ? { folder } : {}) }]);
  notifyToolConfigChanged(tool.id);
}

/**
 * Take out of the tool's configuration what Connect wrote, and nothing else.
 * Where the entry was changed since, or is gone, the file is left as it is,
 * and the answer says so.
 */
export function disconnectTool(id: string, kept: Connections, h: Here = here()): { left?: string } {
  const tool = TOOLS.find((t) => t.id === id);
  const connected = tool && connectedOf(tool, kept);
  if (!tool || !connected) return {};
  const forget = () => kept.change((all) => all.filter((c) => c.tool !== connected.tool));
  const file = connected.file;
  const left = { left: `${shown(file, h)} was changed since ${brand().name} wrote it, so it was left as it is: the ${SERVER_NAME} entry there can be removed by hand.` };
  try {
    if (!stands(tool, connected, kept)) return left;
    const text = textOf(file);
    if (tool.toml) {
      const at = text.indexOf(connected.text!);
      const rest = text.slice(0, at) + text.slice(at + connected.text!.length);
      if (connected.made === "file" && rest === "") removeFile(connected);
      else writeKeeping(file, rest);
      notifyToolConfigChanged(tool.id);
      return {};
    }
    const tree = treeOf(text, file);
    const path = [...tool.servers, SERVER_NAME];
    // What was made around the entry goes with it, as far as nothing else has come into it since.
    const made = { file: 0, section: 1, servers: tool.servers.length, entry: path.length }[connected.made];
    let out = path.length;
    while (out > made && (out === 1 ? tree : findNodeAtLocation(tree, path.slice(0, out - 1))!).children!.length === 1) out -= 1;
    if (out === 0) removeFile(connected);
    else writeKeeping(file, withoutProperty(text, tree, path.slice(0, out)));
    notifyToolConfigChanged(tool.id);
    return {};
  } catch {
    return left;
  } finally {
    forget();
  }
}

/** A file the app made taken away, and the folders it made for it, as far as they are empty. */
function removeFile(connected: Connected) {
  rmSync(connected.file);
  if (!connected.folder) return;
  for (let dir = dirname(connected.file); dir.startsWith(connected.folder); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

/**
 * Whether `entry` is one Connect wrote, `now` being what it writes now:
 * nothing in it that Connect does not write, and that as Connect writes it,
 * so one written before Connect wrote more (Antigravity's `timeoutSeconds`)
 * is still its own.
 */
function connects(entry: unknown, now: Record<string, unknown>): boolean {
  return typeof entry === "object" && entry !== null && !Array.isArray(entry) && Object.entries(entry).every(([k, v]) => k in now && alike(v, now[k]));
}

/** Two values of JSON alike, whatever the order of their keys. */
function alike(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => alike((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * The server's MCP address as it is now, written into each tool's entry
 * that Connect wrote with another, as the server starts: a desktop app
 * starts it on its port where that is free, else on the one it had
 * before, else any (@platform/desktop/runtime.ts), and a tool still
 * pointed at the old one would reach nothing. Only an entry as
 * Connect wrote it, but for that address, and only its address; one the
 * person changed since is left as it is, and so is everything else of the
 * file. The tools it was written into, by id.
 */
export function readdressTools(url: string, kept: Connections): string[] {
  const moved: string[] = [];
  for (const connected of kept.connected()) {
    const tool = TOOLS.find((t) => t.id === connected.tool);
    if (!tool || connected.run || connected.url === url) continue;
    try {
      const text = textOf(connected.file);
      let next: string | undefined;
      let added = connected.text;
      if (tool.toml) {
        if (!connected.text) continue;
        const at = text.indexOf(connected.text);
        const was = /^url = (".*")$/m.exec(connected.text)?.[1];
        if (at < 0 || !was) continue;
        added = connected.text.replace(`url = ${was}`, `url = ${JSON.stringify(url)}`);
        next = text.slice(0, at) + added + text.slice(at + connected.text.length);
      } else {
        const node = findNodeAtLocation(treeOf(text, connected.file), [...tool.servers, SERVER_NAME]);
        const entry = node && (getNodeValue(node) as Record<string, unknown>);
        const was = entry?.[tool.urlKey];
        if (typeof was !== "string" || !connects(entry, tool.entry({ url: connected.url ?? was }, kept.timeoutS))) continue;
        next = applyEdits(text, modify(text, [...tool.servers, SERVER_NAME, tool.urlKey], url, {}));
      }
      writeKeeping(connected.file, next);
      kept.change((all) => all.map((c) => (c.tool === connected.tool ? { ...c, url, ...(added !== undefined ? { text: added } : {}) } : c)));
      moved.push(tool.id);
    } catch {
      // A file that cannot be read as it was written is left as it is, as Disconnect leaves it.
    }
  }
  return moved;
}

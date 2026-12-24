import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { beforeEach, describe, expect, it } from "vitest";
import { brand } from "@platform/shared/built.ts";
import { MARKS } from "./acp/marks";
import { byCommand, configured, type Connected, type Connections, connectTool, disconnectTool, type Here, plainEntry, readdressTools, toolStates } from "./connect";

/**
 * Connect writes the server's MCP address, or the app's command, into the
 * tool's MCP configuration, and Disconnect takes out exactly that: each on a
 * copy of a configuration as the tool itself writes it, with a person's other
 * servers and settings in it.
 */
const NAME = brand().id;
const URL_ = "http://127.0.0.1:47123/api/mcp";

/** What an app keeps of what Connect wrote, here in memory. */
let connected: readonly Connected[] = [];
const kept: Connections = { connected: () => connected, change: (next) => void (connected = next(connected)), timeoutS: 900 };

beforeEach(() => void (connected = []));

/** A home of the test's own, every tool's command on its PATH. */
function home(): Here {
  const at = mkdtempSync(join(tmpdir(), "connect-"));
  for (const command of ["claude", "codex", "cursor", "agy", "opencode"]) put(join(at, "bin", command), "#!/bin/sh\n");
  return { env: { PATH: join(at, "bin") }, home: at, platform: "linux" };
}

function put(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Claude Code's user configuration as it writes it: two spaces, and a great deal besides the servers. */
const CLAUDE = `${JSON.stringify(
  {
    numStartups: 41,
    installMethod: "native",
    autoUpdates: false,
    tipsHistory: { "new-user-warmup": 1, "shift-enter": 12 },
    mcpServers: { context7: { type: "http", url: "https://mcp.context7.com/mcp" }, playwright: { type: "stdio", command: "npx", args: ["@playwright/mcp@latest"], env: {} } },
    projects: { "/home/someone/work": { allowedTools: [], hasTrustDialogAccepted: true, mcpServers: {} } },
    userID: "0f3c",
  },
  null,
  2,
)}`;

/** Codex's config.toml as a person keeps it: settings, a server of theirs, a project's trust, and a comment. */
const CODEX = `model = "gpt-5.5-codex"
model_reasoning_effort = "high"

# my servers
[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]

[projects."/home/someone/work"]
trust_level = "trusted"
`;

/** Cursor's mcp.json, written by hand with a comment Cursor reads past, in tabs. */
const CURSOR = `{
\t// the one I use at work
\t"mcpServers": {
\t\t"github": {
\t\t\t"url": "https://api.githubcopilot.com/mcp/",
\t\t\t"headers": { "Authorization": "Bearer \${env:GITHUB_PAT}" }
\t\t}
\t}
}
`;

/** Antigravity's mcp_config.json as `agy mcp add` writes it. */
const AGY = `{
  "mcpServers": {
    "sqlite-explorer": {
      "args": [
        "/usr/local/bin/sqlite-mcp-server.js"
      ],
      "command": "node",
      "disabled": false
    }
  }
}`;

/** opencode's opencode.json: its own `mcp add`'s layout, a comment, and a server of the person's. */
const OPENCODE = `{
  "$schema": "https://opencode.ai/config.json",
  // mine
  "mcp": {
    "timeout": { "startup": 45000 },
    "servers": {
      "playwright": {
        "type": "local",
        "command": ["npx", "@playwright/mcp"]
      }
    }
  },
  "snapshots": false
}
`;

/** The app's command at a version, as a program and its arguments. */
const RUN = (version: string) => ({ command: "npx", args: ["-y", `${NAME}@${version}`, "mcp"] });

const CASES = [
  { tool: "claude", file: (h: Here) => join(h.home, ".claude.json"), folder: ".claude", text: CLAUDE, entry: (t: string) => (JSON.parse(t) as { mcpServers: Record<string, { type: string; url: string }> }).mcpServers[NAME], url: "url", run: (v: string) => ({ type: "stdio", ...RUN(v) }) },
  { tool: "codex", file: (h: Here) => join(h.home, ".codex", "config.toml"), folder: ".codex", text: CODEX, entry: (t: string) => (parseToml(t) as { mcp_servers: Record<string, { url: string }> }).mcp_servers[NAME], url: "url", run: (v: string) => ({ ...RUN(v), startup_timeout_sec: 60, tool_timeout_sec: 900 }) },
  { tool: "cursor", file: (h: Here) => join(h.home, ".cursor", "mcp.json"), folder: ".cursor", text: CURSOR, entry: (t: string) => (parseJsonc(t) as { mcpServers: Record<string, { url: string }> }).mcpServers[NAME], url: "url", run: RUN },
  { tool: "agy", file: (h: Here) => join(h.home, ".gemini", "config", "mcp_config.json"), folder: ".gemini/antigravity-cli", text: AGY, entry: (t: string) => (JSON.parse(t) as { mcpServers: Record<string, { serverUrl: string }> }).mcpServers[NAME], url: "serverUrl", run: (v: string) => ({ ...RUN(v), timeoutSeconds: 900 }) },
  { tool: "opencode", file: (h: Here) => join(h.home, ".config", "opencode", "opencode.json"), folder: ".opencode", text: OPENCODE, entry: (t: string) => (parseJsonc(t) as { mcp: { servers: Record<string, { type: string; url: string }> } }).mcp.servers[NAME], url: "url", run: (v: string) => ({ type: "local", command: [RUN(v).command, ...RUN(v).args] }) },
] as const;

describe.each(CASES)("connecting $tool", ({ tool, file, folder, text, entry, url, run }) => {
  it("adds the server to the person's configuration with no key headers, and Disconnect leaves the file as it was, byte for byte", () => {
    const h = home();
    put(file(h), text);
    mkdirSync(join(h.home, folder), { recursive: true });
    connectTool(tool, { url: URL_ }, kept, h);
    const after = readFileSync(file(h), "utf8");
    const added = entry(after) as Record<string, unknown> | undefined;
    expect(added?.[url]).toBe(URL_);
    expect(added?.headers).toBeUndefined();
    expect(added?.http_headers).toBeUndefined();
    // Everything of the person's is still there.
    if (tool === "codex") expect(parseToml(after)).toMatchObject(parseToml(text));
    else expect(parseJsonc(after)).toMatchObject(parseJsonc(text));
    expect(toolStates(kept, h).find((t) => t.id === tool)?.connected).toBe(true);

    expect(disconnectTool(tool, kept, h)).toEqual({});
    expect(readFileSync(file(h), "utf8")).toBe(text);
    expect(toolStates(kept, h).find((t) => t.id === tool)?.connected).toBe(false);
  });

  it("makes the file where there was none, and takes it away again", () => {
    const h = home();
    mkdirSync(join(h.home, folder), { recursive: true });
    connectTool(tool, { url: URL_ }, kept, h);
    expect((entry(readFileSync(file(h), "utf8")) as Record<string, unknown> | undefined)?.[url]).toBe(URL_);
    disconnectTool(tool, kept, h);
    expect(existsSync(file(h))).toBe(false);
    // A folder made for it goes with it; the tool's own stays.
    expect(existsSync(join(h.home, folder))).toBe(true);
    if (tool === "agy") expect(existsSync(join(h.home, ".gemini", "config"))).toBe(false);
    if (tool === "opencode") expect(existsSync(join(h.home, ".config"))).toBe(false);
  });

  it("leaves a server of that name it did not write as it is", () => {
    const h = home();
    const servers = { [NAME]: { [url]: "http://localhost:3300/api/mcp" } };
    const theirs = tool === "codex" ? `${CODEX}\n[mcp_servers.${NAME}]\nurl = "http://localhost:3300/api/mcp"\n` : JSON.stringify(tool === "opencode" ? { mcp: { servers } } : { mcpServers: servers }, null, 2);
    put(file(h), theirs);
    mkdirSync(join(h.home, folder), { recursive: true });
    expect(() => connectTool(tool, { url: URL_ }, kept, h)).toThrow(/already has a server named/);
    expect(readFileSync(file(h), "utf8")).toBe(theirs);
  });

  it("writes the address the server starts at into the entry it wrote, and nothing else of the file, and Disconnect still takes it out", () => {
    const h = home();
    put(file(h), text);
    mkdirSync(join(h.home, folder), { recursive: true });
    connectTool(tool, { url: URL_ }, kept, h);
    const connected = readFileSync(file(h), "utf8");
    const moved = "http://127.0.0.1:51234/api/mcp";
    expect(readdressTools(moved, kept)).toEqual([tool]);
    expect(readFileSync(file(h), "utf8")).toBe(connected.replace(URL_, moved));
    expect((entry(readFileSync(file(h), "utf8")) as Record<string, unknown>)[url]).toBe(moved);
    // At the same address again, nothing is written.
    expect(readdressTools(moved, kept)).toEqual([]);
    expect(disconnectTool(tool, kept, h)).toEqual({});
    expect(readFileSync(file(h), "utf8")).toBe(text);
  });

  it("by the app's command, puts it in place of what it wrote before, leaves it as the address moves, writes it again where the person took it out, and Disconnect leaves the file as it was", () => {
    const h = home();
    put(file(h), text);
    mkdirSync(join(h.home, folder), { recursive: true });
    connectTool(tool, { url: URL_ }, kept, h);
    for (const version of ["1.2.3", "1.3.0"]) {
      connectTool(tool, byCommand(version, h), kept, h);
      expect(entry(readFileSync(file(h), "utf8"))).toEqual(run(version));
      expect(kept.connected()).toHaveLength(1);
    }
    const connected = readFileSync(file(h), "utf8");
    expect(readdressTools("http://127.0.0.1:51234/api/mcp", kept)).toEqual([]);
    connectTool(tool, byCommand("1.3.0", h), kept, h);
    expect(readFileSync(file(h), "utf8")).toBe(connected);
    writeFileSync(file(h), text);
    connectTool(tool, byCommand("1.3.0", h), kept, h);
    expect(readFileSync(file(h), "utf8")).toBe(connected);
    expect(disconnectTool(tool, kept, h)).toEqual({});
    expect(readFileSync(file(h), "utf8")).toBe(text);
  });

  it("leaves an entry the person changed when the address moves", () => {
    const h = home();
    put(file(h), text);
    mkdirSync(join(h.home, folder), { recursive: true });
    connectTool(tool, { url: URL_ }, kept, h);
    const changed = readFileSync(file(h), "utf8").replace(URL_, "http://192.168.1.5:47123/api/mcp");
    writeFileSync(file(h), changed);
    expect(readdressTools("http://127.0.0.1:51234/api/mcp", kept)).toEqual([]);
    expect(readFileSync(file(h), "utf8")).toBe(changed);
  });

  it("leaves an entry changed since it wrote it", () => {
    const h = home();
    put(file(h), text);
    connectTool(tool, { url: URL_ }, kept, h);
    const changed = readFileSync(file(h), "utf8").replace(URL_, "http://127.0.0.1:9/api/mcp");
    writeFileSync(file(h), changed);
    expect(disconnectTool(tool, kept, h).left).toMatch(/was changed since/);
    expect(readFileSync(file(h), "utf8")).toBe(changed);
  });
});

describe("a JSON configuration", () => {
  it.each([
    ["its servers on a line each", `{\n  "mcpServers": {\n    "github": { "url": "https://api.githubcopilot.com/mcp/" } // work\n  }\n}\n`],
    ["all of it on one line", `{"mcpServers":{"github":{"url":"https://api.githubcopilot.com/mcp/"}},"a":1}`],
    ["Windows line ends", `{\r\n  "mcpServers": {\r\n    "github": { "url": "https://api.githubcopilot.com/mcp/" }\r\n  }\r\n}\r\n`],
  ])("with %s keeps the person's own text while connected, and is as it was after Disconnect, byte for byte", (_, text) => {
    const h = home();
    const file = join(h.home, ".cursor", "mcp.json");
    put(file, text);
    connectTool("cursor", { url: URL_ }, kept, h);
    const after = readFileSync(file, "utf8");
    expect(after).toContain(text.slice(text.indexOf(`"github"`), text.indexOf("mcp/") + 5));
    if (text.includes("\r\n")) expect(after).not.toMatch(/[^\r]\n/);
    expect((parseJsonc(after) as { mcpServers: Record<string, unknown> }).mcpServers[NAME]).toEqual({ url: URL_ });
    expect(disconnectTool("cursor", kept, h)).toEqual({});
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("stays JSON where the person added a server after it, or a comma, since", () => {
    for (const [change, left] of [
      [(t: string) => t.replace(/\}\n {2}\}\n\}\n$/, `},\n    "mine": { "url": "x" }\n  }\n}\n`), { mcpServers: { mine: { url: "x" } } }],
      [(t: string) => `{ "a": 1, ${t.slice(1).replace(/\}\n {2}\}/, "},\n  }")}`, { a: 1 }],
    ] as const) {
      const h = home();
      const file = join(h.home, ".cursor", "mcp.json");
      connectTool("cursor", { url: URL_ }, kept, h);
      const changed = change(readFileSync(file, "utf8"));
      writeFileSync(file, changed);
      expect(disconnectTool("cursor", kept, h)).toEqual({});
      expect(JSON.parse(readFileSync(file, "utf8").replace(/,(\s*\})/g, "$1"))).toEqual(left);
    }
  });
});

describe("an entry a session's server can take the place of", () => {
  it("is none, or one holding only what Settings writes, whatever its address; not one the person switched off or held tools back in, nor one in a file that cannot be read", () => {
    const h = home();
    const codex = join(h.home, ".codex", "config.toml");
    expect(plainEntry("codex", h)).toBe(true);
    put(codex, CODEX);
    expect(plainEntry("codex", h)).toBe(true);
    connectTool("codex", { url: URL_ }, kept, h);
    const connected = readFileSync(codex, "utf8");
    expect(plainEntry("codex", h)).toBe(true);
    writeFileSync(codex, connected.replace(URL_, "http://127.0.0.1:47124/api/mcp"));
    expect(plainEntry("codex", h)).toBe(true);
    for (const theirs of ["enabled = false", `enabled_tools = ["look"]`, `bearer_token_env_var = "KEY"`]) {
      writeFileSync(codex, `${connected}${theirs}\n`);
      expect(plainEntry("codex", h)).toBe(false);
    }
    writeFileSync(codex, `${connected}[`);
    expect(plainEntry("codex", h)).toBe(false);

    const claude = join(h.home, ".claude.json");
    put(claude, CLAUDE);
    connectTool("claude", { url: URL_ }, kept, h);
    expect(plainEntry("claude", h)).toBe(true);
    const entry = (JSON.parse(readFileSync(claude, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> }).mcpServers;
    writeFileSync(claude, JSON.stringify({ mcpServers: { ...entry, [NAME]: { ...entry[NAME], headers: { Authorization: "Bearer x" } } } }));
    expect(plainEntry("claude", h)).toBe(false);

    // opencode reads both opencode.json and opencode.jsonc, in either layout.
    const ocV1 = join(h.home, ".config", "opencode", "opencode.jsonc");
    put(ocV1, JSON.stringify({ mcp: { [NAME]: { type: "remote", url: URL_, enabled: false } } }));
    expect(plainEntry("opencode", h)).toBe(false);
  });
});

describe("a tool that has the app in its own configuration", () => {
  const claude = { name: "claude-code", version: "2" };
  const client = { claude, codex: { name: "codex-mcp-client" }, none: { name: "another" } };

  it("is known by its MCP client's name, whoever wrote the entry; a tool the app does not connect has none, nor one whose file cannot be read", () => {
    const h = home();
    const file = join(h.home, ".claude.json");
    expect(configured(claude, h)).toBe(false);
    put(file, CLAUDE);
    expect(configured(claude, h)).toBe(false);
    connectTool("claude", byCommand("1.2.3", h), kept, h);
    expect(Object.values(client).map((c) => configured(c, h))).toEqual([true, false, false]);
    put(join(h.home, ".codex", "config.toml"), `${CODEX}\n[mcp_servers.${NAME}]\nurl = "${URL_}"\nenabled = false\n`);
    expect(configured(client.codex, h)).toBe(true);
    writeFileSync(file, "{");
    expect(configured(claude, h)).toBe(false);
  });

  it("is each the app connects, by the name its client gives", () => {
    const h = home();
    const clients: Record<string, string> = { claude: "claude-code", codex: "codex-mcp-client", cursor: "cursor-vscode", agy: "antigravity-client", opencode: "opencode" };
    expect(toolStates(kept, h).map((t) => t.id)).toEqual(Object.keys(clients));
    for (const id of Object.keys(clients)) connectTool(id, { url: URL_ }, kept, h);
    expect(Object.values(clients).filter((name) => !configured({ name }, h))).toEqual([]);
  });

  it("has one of the project it works in, which it has in no other", () => {
    const h = home();
    const project = join(h.home, "work");
    put(join(h.home, ".claude.json"), JSON.stringify({ projects: { [project]: { mcpServers: { [NAME]: { type: "http", url: URL_ } } } } }));
    expect(configured(claude, h)).toBe(false);
    expect(configured(claude, { ...h, env: { ...h.env, CLAUDE_PROJECT_DIR: project } })).toBe(true);
    expect(configured(claude, { ...h, env: { ...h.env, CLAUDE_PROJECT_DIR: h.home } })).toBe(false);
  });
});

describe("how long a tool is told to wait for a call", () => {
  it("is past Codex's own five minutes, as long as one of the app's can take", () => {
    const h = home();
    const file = join(h.home, ".codex", "config.toml");
    put(file, CODEX);
    connectTool("codex", { url: URL_ }, kept, h);
    expect((parseToml(readFileSync(file, "utf8")) as { mcp_servers: Record<string, unknown> }).mcp_servers[NAME]).toEqual({ url: URL_, tool_timeout_sec: kept.timeoutS });
  });

  it("is past Antigravity's own three minutes, and an entry written before it was said is still the app's to move and take out", () => {
    const h = home();
    const file = join(h.home, ".gemini", "config", "mcp_config.json");
    put(file, AGY);
    connectTool("agy", { url: URL_ }, kept, h);
    const servers = () => (JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers;
    expect(servers()[NAME]).toEqual({ serverUrl: URL_, timeoutSeconds: kept.timeoutS });
    // As Connect wrote it before it said how long to wait.
    writeFileSync(file, readFileSync(file, "utf8").replace(/,\s*"timeoutSeconds": \d+/, ""));
    expect(servers()[NAME]).toEqual({ serverUrl: URL_ });
    const moved = "http://127.0.0.1:51234/api/mcp";
    expect(readdressTools(moved, kept)).toEqual(["agy"]);
    expect(servers()[NAME]).toEqual({ serverUrl: moved });
    expect(disconnectTool("agy", kept, h)).toEqual({});
    expect(readFileSync(file, "utf8")).toBe(AGY);
  });
});

describe("opencode's configuration", () => {
  const dir = (h: Here) => join(h.home, ".config", "opencode");

  it.each([
    ["no servers", `{\n  "snapshots": false\n}\n`],
    ["an empty mcp", `{\n  "mcp": {}\n}\n`],
    ["opencode 1's servers, in mcp itself", `{\n  "mcp": {\n    "playwright": { "type": "local", "command": ["npx", "@playwright/mcp"], "enabled": true }\n  }\n}\n`],
    ["trailing commas", `{\n  "mcp": {\n    "servers": {\n      "context7": { "type": "remote", "url": "https://mcp.context7.com/mcp" },\n    },\n  },\n}\n`],
  ])("with %s, gets the server where opencode 2 reads it, and is as it was after Disconnect, byte for byte", (_, text) => {
    const h = home();
    const file = join(dir(h), "opencode.json");
    put(file, text);
    connectTool("opencode", { url: URL_ }, kept, h);
    const after = parseJsonc(readFileSync(file, "utf8")) as { mcp: { servers: Record<string, unknown> } };
    expect(after).toMatchObject(parseJsonc(text));
    expect(after.mcp.servers[NAME]).toEqual({ type: "remote", url: URL_, oauth: false });
    expect(disconnectTool("opencode", kept, h)).toEqual({});
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("keeps what the person added beside the server since", () => {
    const h = home();
    const file = join(dir(h), "opencode.json");
    connectTool("opencode", { url: URL_ }, kept, h);
    const added = JSON.parse(readFileSync(file, "utf8")) as { mcp: Record<string, unknown> };
    added.mcp.timeout = { startup: 45000 };
    writeFileSync(file, JSON.stringify(added, null, 2));
    expect(disconnectTool("opencode", kept, h)).toEqual({});
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcp: { timeout: { startup: 45000 } } });
  });

  it("is opencode.jsonc where that alone is there, in XDG_CONFIG_HOME where that is set", () => {
    const h = home();
    put(join(dir(h), "opencode.jsonc"), OPENCODE);
    expect(toolStates(kept, h).find((t) => t.id === "opencode")?.file).toBe("~/.config/opencode/opencode.jsonc");
    put(join(dir(h), "opencode.json"), "{}");
    expect(toolStates(kept, h).find((t) => t.id === "opencode")?.file).toBe("~/.config/opencode/opencode.json");
    const xdg = { ...h, env: { ...h.env, XDG_CONFIG_HOME: join(h.home, "xdg") } };
    expect(toolStates(kept, xdg).find((t) => t.id === "opencode")?.file).toBe("~/xdg/opencode/opencode.json");
  });

  it.each([
    ["in opencode 1's layout", "opencode.json", { mcp: { [NAME]: { type: "remote", url: URL_ } } }],
    ["in its other file", "opencode.jsonc", { mcp: { servers: { [NAME]: { type: "remote", url: URL_ } } } }],
  ])("is left as it is with a server of that name %s", (_, name, theirs) => {
    const h = home();
    put(join(dir(h), "opencode.json"), "{}");
    put(join(dir(h), name), JSON.stringify(theirs));
    expect(() => connectTool("opencode", { url: URL_ }, kept, h)).toThrow(`~/.config/opencode/${name}`);
    expect(readFileSync(join(dir(h), name), "utf8")).toBe(JSON.stringify(theirs));
  });
});

describe("the tools the door lists", () => {
  it("are installed where their command is, and Cursor where its own folder is in the home, and are not connected where they are not", () => {
    const h = home();
    const bin = join(h.home, "only");
    put(join(bin, "codex"), "#!/bin/sh\n");
    mkdirSync(join(h.home, ".cursor"));
    // A coding agent's folder and configuration, its command gone: not installed, as Settings' Coding agents says.
    mkdirSync(join(h.home, ".claude"));
    put(join(h.home, ".claude.json"), CLAUDE);
    mkdirSync(join(h.home, ".gemini", "antigravity-cli"), { recursive: true });
    const only = { ...h, env: { PATH: bin } };
    const states = toolStates(kept, only);
    expect(Object.fromEntries(states.map((t) => [t.id, t.installed]))).toEqual({ claude: false, codex: true, cursor: true, agy: false, opencode: false });
    expect(states.find((t) => t.id === "cursor")?.file).toBe("~/.cursor/mcp.json");
    expect(() => connectTool("claude", { url: URL_ }, kept, only)).toThrow(/not installed/);
  });

  it("says each tool's mark, the agent's, as the model picker draws them: Antigravity's by its program's name, and Cursor's", () => {
    const marks = Object.fromEntries(toolStates(kept, home()).map((t) => [t.id, t.mark]));
    expect(marks).toEqual({ claude: MARKS.claude, codex: MARKS.codex, cursor: MARKS.cursor, agy: MARKS.agy, opencode: MARKS.opencode });
    expect(new Set(Object.values(marks).map((mark) => mark?.body)).size).toBe(5);
  });

  it("finds a coding agent's command where its installer puts it, off the PATH, as Settings' Coding agents does", () => {
    const h = home();
    put(join(h.home, ".local", "bin", "claude"), "#!/bin/sh\n");
    expect(toolStates(kept, { ...h, env: { PATH: "" } }).find((t) => t.id === "claude")?.installed).toBe(true);
  });

  it("are given the app's command on Windows through its shell, which npm's own is a script of", () => {
    expect(byCommand("1.2.3", { platform: "win32" })).toEqual({ command: "cmd", args: ["/c", RUN("1.2.3").command, ...RUN("1.2.3").args] });
  });

  it("finds a Windows command by PATHEXT's endings", () => {
    const h = home();
    put(join(h.home, "npm", "claude.cmd"), "@echo off\n");
    expect(toolStates(kept, { ...h, platform: "win32", env: { PATH: join(h.home, "npm"), PATHEXT: ".COM;.EXE;.CMD" } }).find((t) => t.id === "claude")?.installed).toBe(true);
  });

  it("names a file on Windows by its whole path, as Windows writes it, and elsewhere from the home's ~", () => {
    const files = (h: Here) => Object.fromEntries(toolStates(kept, h).map((t) => [t.id, t.file]));
    expect(files({ env: { PATH: "" }, home: "C:\\Users\\Tester", platform: "win32" })).toMatchObject({ claude: "C:\\Users\\Tester\\.claude.json", codex: "C:\\Users\\Tester\\.codex\\config.toml" });
    expect(files({ env: { PATH: "" }, home: "/home/tester", platform: "linux" })).toMatchObject({ claude: "~/.claude.json", codex: "~/.codex/config.toml" });
  });

  it("keeps a file its user's alone, and a configuration that is a link to a person's dotfiles a link", () => {
    const h = home();
    put(join(h.home, ".claude.json"), CLAUDE);
    chmodSync(join(h.home, ".claude.json"), 0o600);
    put(join(h.home, "dotfiles", "mcp.json"), AGY);
    mkdirSync(join(h.home, ".cursor"));
    symlinkSync(join(h.home, "dotfiles", "mcp.json"), join(h.home, ".cursor", "mcp.json"));
    connectTool("claude", { url: URL_ }, kept, h);
    connectTool("cursor", { url: URL_ }, kept, h);
    expect(statSync(join(h.home, ".claude.json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(h.home, ".cursor", "mcp.json")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(h.home, "dotfiles", "mcp.json"), "utf8")).toContain(URL_);
    disconnectTool("claude", kept, h);
    disconnectTool("cursor", kept, h);
    expect(statSync(join(h.home, ".claude.json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(h.home, ".cursor", "mcp.json")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(h.home, "dotfiles", "mcp.json"), "utf8")).toBe(AGY);
  });

  it("keeps a Windows file's line ends", () => {
    const h = home();
    const crlf = CODEX.replace(/\n/g, "\r\n");
    put(join(h.home, ".codex", "config.toml"), crlf);
    connectTool("codex", { url: URL_ }, kept, h);
    expect(readFileSync(join(h.home, ".codex", "config.toml"), "utf8")).not.toMatch(/[^\r]\n/);
    readdressTools("http://127.0.0.1:51234/api/mcp", kept);
    expect(readFileSync(join(h.home, ".codex", "config.toml"), "utf8")).not.toMatch(/[^\r]\n/);
    disconnectTool("codex", kept, h);
    expect(readFileSync(join(h.home, ".codex", "config.toml"), "utf8")).toBe(crlf);
  });
});

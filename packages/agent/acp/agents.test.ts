import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => `${process.env.TMPDIR ?? "/tmp"}/agents-test-${process.pid}`);
vi.mock("node:os", async (original) => ({ ...(await original<typeof import("node:os")>()), homedir: () => home }));
const { AGENTS, BUILTIN_AGENTS, instructionsOf, setCustomAgents } = await import("./agents");
const { agentChildEnv } = await import("./session");
const { brand } = await import("@platform/shared/built.ts");
/** The name the person's tools have the app's MCP server under (`SERVER_NAME`). */
const NAME = brand().id;

afterAll(() => rmSync(home, { recursive: true, force: true }));

const release = join(home, ".codex/packages/standalone/releases/1.0");
beforeAll(() => {
  mkdirSync(join(release, "bin"), { recursive: true });
  writeFileSync(join(release, "bin/codex"), "");
});

it("an agent is started in no session of the one that started the app, and with what the person set for it", async () => {
  const theirs = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/config", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_OAUTH_TOKEN: "token", ANTHROPIC_API_KEY: "key" };
  const session = { CLAUDECODE: "1", AI_AGENT: "agent", CLAUDE_PID: "1", CLAUDE_EFFORT: "max", CLAUDE_PROJECT_DIR: "/work", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS: "s", CLAUDE_CODE_MESSAGING_TOKEN: "t", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_EXECPATH: "/claude" };
  expect(await agentChildEnv({ ...theirs, ...session })).toEqual(theirs);
});

describe("un-nerfed ACP agent launches and instructions", () => {
  it("runs all 5 agents with real user homes and no tool/MCP/setting stripping but the app's own server", () => {
    const [claude, codex, opencode, agy, hermes] = ["claude", "codex", "opencode", "agy", "hermes"].map((id) => AGENTS.find((a) => a.id === id)!);

    // Claude Code: real settings/MCP/tools/memory preserved; thinking & prompt cache env kept.
    const claudeLaunch = claude.launch("/usr/local/bin/claude", `${home}-data/claude`, "GUIDE");
    expect(claudeLaunch.env).toEqual({ CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude" });
    const claudeMeta = claude.meta!("OPENING\nGUIDE") as { systemPrompt?: { append: string }; claudeCode: { options: Record<string, unknown> } };
    expect(claudeMeta.systemPrompt).toEqual({ append: "OPENING\nGUIDE" });
    expect(claudeMeta.claudeCode.options).toEqual({
      settings: { deniedMcpServers: [{ serverName: NAME }] },
      thinking: { type: "adaptive", display: "summarized" },
      env: {
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
        CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
        CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h",
      },
    });
    expect(claude.meta!()).not.toHaveProperty("systemPrompt");

    // Codex: no CODEX_HOME override, no feature stripping, only developer_instructions.
    const codexLaunch = codex.launch(join(release, "bin/codex"), `${home}-data/codex`, "GUIDE");
    expect(codexLaunch.env).not.toHaveProperty("CODEX_HOME");
    expect(JSON.parse(codexLaunch.env.CODEX_CONFIG)).toEqual({ developer_instructions: "GUIDE" });

    // opencode: no XDG_CONFIG_HOME override, no CLAUDE_CODE disable, no tool deny list.
    const ocLaunch = opencode.launch("opencode", `${home}-data/opencode`, "GUIDE");
    expect(ocLaunch.env).not.toHaveProperty("XDG_CONFIG_HOME");
    expect(ocLaunch.env).not.toHaveProperty("OPENCODE_DISABLE_CLAUDE_CODE");
    const ocConfig = JSON.parse(ocLaunch.env.OPENCODE_CONFIG_CONTENT) as { instructions: string[]; permission?: unknown };
    expect(ocConfig.permission).toBeUndefined();
    expect(readFileSync(ocConfig.instructions[0], "utf8")).toBe("GUIDE");

    // Antigravity: uses real ~/.gemini where it has no entry for the app (no --gemini-dir / --app-data-dir), keeps SSH_CONNECTION.
    const agyLaunch = agy.launch("agy", `${home}-data/agy`, "GUIDE");
    expect(agyLaunch.args).toEqual(["acp", "--disable-telemetry"]);
    expect(agyLaunch.env).toHaveProperty("SSH_CONNECTION");
    expect(agy.meta!("OPENING\nGUIDE")).toEqual({ antigravity: { systemPrompt: { append: "OPENING\nGUIDE" } } });
    expect(agy.meta!("OPENING\nGUIDE", "demo_app")).toEqual({
      antigravity: { systemPrompt: { append: "OPENING\nGUIDE" }, eagerMcpServers: ["demo_app"] },
    });
    expect(agy.meta!(undefined, "demo_app")).toEqual({
      antigravity: { eagerMcpServers: ["demo_app"] },
    });
    expect(agy.meta!()).toEqual({});

    // Hermes: its own `acp`, no session meta or env at launch; the guide goes in the first message (turn.ts), marked "prompt".
    const hermesLaunch = hermes.launch("/usr/local/bin/hermes", `${home}-data/hermes`, "GUIDE");
    expect(hermesLaunch).toEqual({ command: "/usr/local/bin/hermes", args: ["acp"], env: {} });
    expect(hermes.meta).toBeUndefined();

    expect([claude.instructions, codex.instructions, opencode.instructions, agy.instructions, hermes.instructions]).toEqual(["session", "process", "process", "session", "prompt"]);
  });

  it("gives a session no second door to the app: the person's own entry for it is switched off where the agent can be told to", () => {
    const [claude, opencode] = ["claude", "opencode"].map((id) => AGENTS.find((a) => a.id === id)!);
    // Claude Code never starts a server its settings deny, its own settings' others left as they are.
    expect((claude.meta!() as { claudeCode: { options: { settings: unknown } } }).claudeCode.options.settings).toEqual({ deniedMcpServers: [{ serverName: NAME }] });
    // opencode takes the person's entry over by a whole one of the name, switched off (a partial one leaves theirs on).
    const ocConfig = JSON.parse(opencode.launch("opencode", `${home}-data/opencode`, "GUIDE").env.OPENCODE_CONFIG_CONTENT) as { mcp: unknown };
    expect(ocConfig.mcp).toEqual({ [NAME]: { type: "remote", url: "http://127.0.0.1/", oauth: false, enabled: false } });
  });

  it("has Codex's session server take the place of the person's own entry under its name, where that holds nothing of theirs the session's would take on", () => {
    const codex = AGENTS.find((a) => a.id === "codex")!;
    expect(codex.launch(join(release, "bin/codex"), `${home}-data/codex`, "GUIDE").env.DISABLE_MCP_CONFIG_FILTERING).toBe("true");
    expect(codex.serverName!(true)).toBe(NAME);
    expect(codex.serverName!(false)).toBeUndefined();
  });

  it("gives Antigravity its folder of files as the person's but for their entry for the app, their own linked and its data reached by a path to theirs", () => {
    const agy = AGENTS.find((a) => a.id === "agy")!;
    const gemini = join(home, ".gemini");
    const at = `${home}-data/agy`;
    const dir = join(at, "gemini");
    const devtools = { command: "npx", args: ["chrome-devtools-mcp"] };
    const theirs = `${JSON.stringify({ mcpServers: { "chrome-devtools": devtools, [NAME]: { serverUrl: "http://127.0.0.1:47124/api/mcp", timeoutSeconds: 900 } } }, null, 2)}\n`;
    mkdirSync(join(gemini, "config/skills/mine"), { recursive: true });
    mkdirSync(join(gemini, "antigravity-cli"), { recursive: true });
    writeFileSync(join(gemini, "AGENTS.md"), "rules");
    writeFileSync(join(gemini, "config/.migrated"), "");
    writeFileSync(join(gemini, "config/mcp_config.json"), theirs);
    const linked = (path: string) => realpathSync(join(dir, path)) === realpathSync(join(gemini, path));
    try {
      const { args } = agy.launch("agy", at, "GUIDE");
      expect(args).toEqual(["acp", "--disable-telemetry", "--gemini-dir", dir, "--app-data-dir", relative(dir, join(gemini, "antigravity-cli"))]);
      expect(resolve(dir, args[5]!)).toBe(join(gemini, "antigravity-cli"));
      expect(JSON.parse(readFileSync(join(dir, "config/mcp_config.json"), "utf8"))).toEqual({ mcpServers: { "chrome-devtools": devtools } });
      expect(["AGENTS.md", "antigravity-cli", "config/skills", "config/.migrated"].filter(linked)).toHaveLength(4);
      expect(readFileSync(join(gemini, "config/mcp_config.json"), "utf8")).toBe(theirs);

      // The next launch, as one runs on it: a link that is right stays as it is, Antigravity's own file there is kept, a link or Windows fallback copy to one of theirs gone (or broken) is taken out, and one of theirs come since is linked.
      const skills = lstatSync(join(dir, "config/skills")).ino;
      writeFileSync(join(dir, "config/config.json"), "{}");
      writeFileSync(join(dir, "stale-copy.txt"), "old");
      writeFileSync(join(at, "gemini-copied.json"), JSON.stringify(["stale-copy.txt"]));
      rmSync(join(gemini, "AGENTS.md"));
      symlinkSync(join(gemini, "nowhere"), join(gemini, "config/.migrated-broken"));
      mkdirSync(join(gemini, "config/projects"));
      agy.launch("agy", at, "GUIDE");
      expect(lstatSync(join(dir, "config/skills")).ino).toBe(skills);
      expect(readFileSync(join(dir, "config/config.json"), "utf8")).toBe("{}");
      expect(lstatSync(join(dir, "AGENTS.md"), { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(dir, "stale-copy.txt"), { throwIfNoEntry: false })).toBeUndefined();
      expect(existsSync(join(at, "gemini-copied.json"))).toBe(false);
      expect(lstatSync(join(dir, "config/.migrated-broken"), { throwIfNoEntry: false })).toBeUndefined();
      expect(linked("config/projects")).toBe(true);
      expect(agy.relaunchOnConfig).toBe(true);

      // Relative `at` resolves cleanly to absolute `--gemini-dir` and valid relative `--app-data-dir`.
      const relAt = relative(process.cwd(), at);
      const relLaunch = agy.launch("agy", relAt, "GUIDE");
      expect(relLaunch.args).toEqual(["acp", "--disable-telemetry", "--gemini-dir", resolve(dir), "--app-data-dir", relative(resolve(dir), join(resolve(gemini), "antigravity-cli"))]);

      // With no entry for the app, or a list it cannot read, Antigravity has their folder as it is.
      writeFileSync(join(gemini, "config/mcp_config.json"), JSON.stringify({ mcpServers: { "chrome-devtools": devtools } }));
      expect(agy.launch("agy", at, "GUIDE").args).toEqual(["acp", "--disable-telemetry"]);
      writeFileSync(join(gemini, "config/mcp_config.json"), `{ "mcpServers": { "${NAME}": {`);
      expect(agy.launch("agy", at, "GUIDE").args).toEqual(["acp", "--disable-telemetry"]);
      expect(existsSync(join(gemini, "config/config.json"))).toBe(false);
    } finally {
      rmSync(gemini, { recursive: true, force: true });
      rmSync(at, { recursive: true, force: true });
    }
  });

  it("reads opencode providers from real ~/.config/opencode/opencode.jsonc", () => {
    const dir = join(home, ".config/opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "opencode.jsonc"), `{ /* comment */ "provider": { "local": {}, "custom": {}, }, }`);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    try {
      const read = AGENTS.find((a) => a.id === "opencode")!.setup!.status!.read;
      expect(read("No authenticated providers.", 0)).toMatchObject({ signedIn: true, account: "local, custom in its settings" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the agents on Windows", () => {
  const appData = join(home, "AppData", "Roaming");
  const npm = join(appData, "npm");
  const shim = (target: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
  const file = (at: string, text = "") => (mkdirSync(join(at, ".."), { recursive: true }), writeFileSync(at, text));

  beforeAll(() => {
    vi.stubEnv("PATH", join(home, "bin"));
    vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
    vi.stubEnv("APPDATA", appData);
    vi.stubEnv("LOCALAPPDATA", join(home, "AppData", "Local"));
  });
  afterAll(() => void vi.unstubAllEnvs());

  async function onWindows() {
    vi.resetModules();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      return (await import("./agents")).AGENTS;
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  }

  it("finds each by PATHEXT's endings and in npm's folder, and starts what npm's launchers start: the agent's own program, else its script", async () => {
    file(join(npm, "claude.cmd"), shim("node_modules\\@anthropic-ai\\claude-code\\cli.js"));
    file(join(npm, "node_modules/@anthropic-ai/claude-code/cli.js"));
    file(join(npm, "codex.cmd"), shim("node_modules\\@openai\\codex\\bin\\codex.js"));
    file(join(npm, "node_modules/@openai/codex/bin/codex.js"));
    file(join(npm, "node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex/codex.exe"));
    file(join(home, "bin/opencode.exe"));
    file(join(home, "AppData/Local/agy/bin/agy.exe"));
    file(join(home, "AppData/Local/hermes/bin/hermes.exe"));
    const [claude, codex, opencode, agy, hermes] = await onWindows();
    expect(claude!.find()).toBe(join(npm, "node_modules/@anthropic-ai/claude-code/cli.js"));
    expect(codex!.find()).toBe(join(npm, "node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/codex/codex.exe"));
    expect(opencode!.find()).toBe(join(home, "bin/opencode.exe"));
    expect(agy!.find()).toBe(join(home, "AppData/Local/agy/bin/agy.exe"));
    expect(hermes!.find()).toBe(join(home, "AppData/Local/hermes/bin/hermes.exe"));

    file(join(npm, "node_modules/@anthropic-ai/claude-code/bin/claude.exe"));
    expect((await onWindows())[0]!.find()).toBe(join(npm, "node_modules/@anthropic-ai/claude-code/bin/claude.exe"));
    rmSync(join(npm), { recursive: true });
    rmSync(join(home, "bin"), { recursive: true });
    rmSync(join(home, "AppData/Local/agy"), { recursive: true });
    rmSync(join(home, "AppData/Local/hermes"), { recursive: true });
  });

  it("starts opencode's script with Node, where its launcher has no program of its own", async () => {
    file(join(npm, "opencode.cmd"), shim("node_modules\\opencode-ai\\bin\\opencode"));
    file(join(npm, "node_modules/opencode-ai/bin/opencode"));
    const opencode = (await onWindows())[2]!;
    const script = join(npm, "node_modules/opencode-ai/bin/opencode");
    expect(opencode.find()).toBe(script);
    expect(opencode.launch(script, `${home}-data/opencode`, "GUIDE")).toMatchObject({ command: process.execPath, args: [script, "acp"] });
    rmSync(join(npm), { recursive: true });
  });
});

describe("a person's own ACP agent", () => {
  it("joins the built-in ones by a command line, taking the guide in the first message", () => {
    setCustomAgents([{ id: "custom-mine", name: "Mine", command: process.execPath, args: ["-e", "process.exit(0)", "--acp"] }]);
    try {
      expect(AGENTS.map((a) => a.id)).toEqual([...BUILTIN_AGENTS.map((a) => a.id), "custom-mine"]);
      const mine = AGENTS.at(-1)!;
      expect(mine.custom).toBe(true);
      expect(instructionsOf(mine)).toBe("prompt");
      expect(mine.find()).toBe(process.execPath);
      expect(mine.launch(process.execPath, `${home}-data/mine`, "GUIDE").args).toEqual(["-e", "process.exit(0)", "--acp"]);
    } finally {
      setCustomAgents([]);
    }
    expect(AGENTS.map((a) => a.id)).toEqual(BUILTIN_AGENTS.map((a) => a.id));
  });
});

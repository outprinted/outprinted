import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => `${process.env.TMPDIR ?? "/tmp"}/acp-status-test-${process.pid}`);
vi.mock("node:os", async (original) => ({ ...(await original<typeof import("node:os")>()), homedir: () => home }));
const { installCommands, loginCommands, setupStatus } = await import("./status");
const { keepAgentsIn } = await import("./session");

const bin = join(home, "bin");
afterAll(() => rmSync(home, { recursive: true, force: true }));

function program(name: string, script: string, dir = bin): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, name), 0o755);
}

const CLAUDE = `case "$1 $2" in
  "--version ") echo "2.1.999 (Claude Code)" ;;
  "auth --help") echo "Usage: claude auth [options] [command]" ;;
  "auth status") if [ -f "$HOME/claude-signed" ]; then echo '{ "loggedIn": true, "email": "someone@example.com" }'; else echo '{ "loggedIn": false }'; exit 1; fi ;;
esac`;
const CODEX = `case "$1 $2" in
  "--version ") echo "codex-cli 0.999.0" ;;
  "login status") if [ -f "$HOME/codex-signed" ]; then echo "Logged in using ChatGPT"; else echo "Not logged in"; exit 1; fi ;;
esac`;
const OPENCODE = `case "$1 $2" in
  "--version ") echo "opencode v2.9.9" ;;
  "acp --help") echo "Start an Agent Client Protocol server" ;;
  "auth list") if [ -f "$HOME/oc-signed" ]; then echo "anthropic  oauth"; else echo "No authenticated integrations"; fi ;;
  "auth login") if [ "$3" = --help ]; then echo "  --standalone  Run with a private server"; fi ;;
esac`;
const AGY = `case "$1" in
  --version) echo "1.5.99" ;;
  acp)
    case " $* " in
      *" --help "*) echo "Start the Agent Client Protocol (ACP) stdio server" ;;
      *) [ -f "$HOME/agy-signed" ] || export SIGNED_OUT=1
        exec "${process.execPath}" "${join(home, "acp.cjs")}" ;;
    esac ;;
esac`;
/** Antigravity asked over ACP whether it is signed in (session.ts `signedInBy`): signed out, it refuses to authenticate, as 1.5.20 did. */
const AGY_ACP = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const answer = method === "authenticate" && process.env.SIGNED_OUT ? { error: { code: -32603, message: "No browser is available here" } } : { result: method === "initialize" ? { protocolVersion: 1 } : {} };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\\n");
});`;

const HERMES = `case "$1" in
  --version) echo "Hermes Agent v1.1.999 (2026.1.1) · stable" ;;
  acp)
    if [ "$2" = "--help" ]; then echo "Start Hermes Agent in ACP mode for editor integration"; exit 0; fi
    exec "${process.execPath}" "${join(home, "hermes-acp.cjs")}" ;;
esac`;
/** Hermes names a provider of its own at initialize only where its credentials resolve (session.ts `signedInBy`). */
const HERMES_ACP = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  const signed = require("node:fs").existsSync(process.env.HOME + "/hermes-signed");
  const authMethods = [
    ...(signed ? [{ id: "deepseek", name: "deepseek runtime credentials" }] : []),
    { id: "hermes-setup", name: "Configure Hermes provider", type: "terminal", args: ["--setup"] },
  ];
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: 1, authMethods } : {} }) + "\\n");
});`;

/** A command a person added themselves: its version, and the ACP auth methods HERMES_ACP names. */
const CUSTOM_ACP = `case "$1" in
  --version) echo "custom 1.2.3" ;;
  *) exec "${process.execPath}" "${join(home, "hermes-acp.cjs")}" ;;
esac`;

beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(home, "acp.cjs"), AGY_ACP);
  writeFileSync(join(home, "hermes-acp.cjs"), HERMES_ACP);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
  keepAgentsIn({ dir: join(home, "agents"), told: { opening: () => "", guide: () => "" }, blobs: { get: async () => null, put: async () => undefined }, open: async () => home, hidden: [] });
  return () => vi.unstubAllEnvs();
});

const status = async () => Object.fromEntries((await setupStatus(true)).map((a) => [a.id, a]));

describe("platform CLI commands", () => {
  it("returns POSIX install commands on linux/darwin and PowerShell commands on win32, plus login commands for every agent", () => {
    const posix = installCommands("linux");
    const mac = installCommands("darwin");
    const win = installCommands("win32");
    const login = loginCommands();
    for (const id of ["claude", "codex", "opencode", "agy", "hermes"]) {
      expect(posix[id]).toContain("curl ");
      expect(mac[id]).toEqual(posix[id]);
      expect(win[id]).toContain("irm ");
      expect(login[id]).toBeTruthy();
    }
  });
});

describe.skipIf(process.platform === "win32")("read-only coding agent status", () => {
  it("reports uninstalled, installed/signed-out, and signed-in states with marks and copyable commands", async () => {
    const empty = await setupStatus(true);
    expect(empty.map((a) => a.id)).toEqual(["claude", "codex", "opencode", "agy", "hermes"]);
    for (const a of empty) {
      expect(a.installed).toBe(false);
      expect(a.version).toBeNull();
      expect(a.signedIn).toBeNull();
      expect(a.mark).toBeTruthy();
      expect(a.installCmd).toBeTruthy();
      expect(a.loginCmd).toBeTruthy();
    }

    program("claude", CLAUDE);
    program("codex", CODEX);
    program("opencode", OPENCODE);
    program("agy", AGY);
    program("hermes", HERMES);
    expect(await status()).toMatchObject({
      claude: { installed: true, version: "2.1.999", signedIn: false },
      codex: { installed: true, version: "0.999.0", signedIn: false },
      opencode: { installed: true, version: "2.9.9", signedIn: false, free: expect.any(String) },
      agy: { installed: true, version: "1.5.99", signedIn: false },
      hermes: { installed: true, version: "1.1.999", signedIn: false },
    });

    writeFileSync(join(home, "claude-signed"), "");
    writeFileSync(join(home, "codex-signed"), "");
    writeFileSync(join(home, "agy-signed"), "");
    writeFileSync(join(home, "hermes-signed"), "");
    mkdirSync(join(home, ".config/opencode"), { recursive: true });
    writeFileSync(join(home, ".config/opencode/opencode.json"), JSON.stringify({ provider: { "local-proxy": { options: { baseURL: "http://127.0.0.1:8080/v1" } } } }));
    expect(await status()).toMatchObject({
      claude: { signedIn: true, account: "someone@example.com" },
      codex: { signedIn: true, account: "Logged in using ChatGPT" },
      opencode: { signedIn: true, account: "local-proxy in its settings" },
      agy: { signedIn: true },
      hermes: { signedIn: true },
    });
  });

  it("checks a person's own ACP agent by its command and the auth methods it names", async () => {
    program("custom-acp", CUSTOM_ACP);
    const { setCustomAgents } = await import("./agents");
    setCustomAgents([{ id: "custom-mine", name: "Mine", command: join(bin, "custom-acp") }]);
    try {
      expect((await status())["custom-mine"]).toMatchObject({ installed: true, version: "1.2.3", signedIn: false, custom: true });
      writeFileSync(join(home, "hermes-signed"), "");
      expect((await status())["custom-mine"]).toMatchObject({ installed: true, signedIn: true });
    } finally {
      setCustomAgents([]);
    }
  });

  it("flags an outdated binary when required CLI help flags are missing", async () => {
    program(
      "agy",
      `case "$1" in
        --version) echo "1.1.24" ;;
        acp) echo "Usage: agy [options]" ;;
      esac`,
    );
    const agy = (await status()).agy;
    expect(agy).toMatchObject({ installed: true, version: "1.1.24", signedIn: null });
    expect(agy.tooOld).toContain("Antigravity 1.1.24 is too old to run here");
  });
});

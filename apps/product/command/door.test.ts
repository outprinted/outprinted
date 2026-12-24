import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { appVersion } from "@platform/desktop/built.ts";
import { brand } from "@platform/shared/built.ts";
import { HANDLERS } from "../../../src/routes/api/mcp-door.ts";
import { changeSetup, setup } from "../../../src/store/setup.ts";
import { AGENTS, elsewhere, starDue } from "./door.ts";

/** The command at the app's own door (src/routes/api/mcp-door.ts), as the desktop app's server has it, for a person with two of the agents. */

/** A folder of the test's own. */
function folder() {
  const at = mkdtempSync(join(tmpdir(), "command-door-"));
  onTestFinished(() => rmSync(at, { recursive: true, force: true }));
  return at;
}

/** The app's door on a port. */
async function door() {
  const server = createServer(async (asked, response) => {
    const parts: Buffer[] = [];
    for await (const part of asked) parts.push(part as Buffer);
    const method = asked.method as "GET" | "POST";
    const answer = await HANDLERS[method]({ params: {}, request: new Request(`http://${asked.headers.host}${asked.url}`, { method, ...(parts.length ? { body: Buffer.concat(parts), headers: { "content-type": "application/json" } } : {}) }) });
    response.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A person's home with Claude Code and Codex in it, and what is in a configuration there. */
function person() {
  const home = folder();
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const agent of ["claude", "codex"]) {
    writeFileSync(join(bin, agent), "#!/bin/sh\n");
    chmodSync(join(bin, agent), 0o755);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("PATH", bin);
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, undefined);
  return { has: (file: string) => readFileSync(join(home, file), "utf8") };
}

beforeEach(() => {
  vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:9/desktop");
  changeSetup(() => ({ asked: false, agent: true, tools: false, connected: [] }));
});
afterEach(() => void vi.unstubAllEnvs());

describe("the command", () => {
  it("has the app let agents in where the person asks for it, or was never asked, and leaves their no a no", async () => {
    const at = await door();
    expect(await AGENTS.letIn(at, false)).toBe(true);
    expect(setup()).toMatchObject({ asked: true, tools: true });
    changeSetup((was) => ({ ...was, tools: false }));
    expect(await AGENTS.letIn(at, false)).toBe(false);
    expect(setup().tools).toBe(false);
    expect(await AGENTS.letIn(at, true)).toBe(true);
    expect(setup().tools).toBe(true);
  });

  it("has a star asked for once, whichever of the terminal and the page asks first, and never where the app cannot keep that it was", async () => {
    const at = await door();
    expect(await starDue(at)).toBe(true);
    expect(setup().starAsked).toBe(true);
    expect(await starDue(at)).toBe(false);
    changeSetup(({ starAsked: _, ...was }) => was);
    vi.stubEnv("APP_DESKTOP", undefined);
    expect(await starDue(at)).toBe(false);
  });

  it("connects every agent there is, or those named, by itself at its version, which the app keeps as its own to take out", async () => {
    const at = await door();
    const { has } = person();
    await AGENTS.letIn(at, true);
    expect(await AGENTS.connect(at, [])).toEqual({ said: ["Claude Code: connected, in ~/.claude.json", "Codex: connected, in ~/.codex/config.toml"], failed: false });
    const run = [`${brand().id}@${appVersion()}`, "mcp"];
    for (const file of [".claude.json", ".codex/config.toml"]) for (const word of run) expect(has(file)).toContain(`"${word}"`);
    expect(setup().connected.map((c) => c.tool)).toEqual(["claude", "codex"]);

    expect(await AGENTS.disconnect(at, ["codex"])).toEqual({ said: ["Codex: taken out of ~/.codex/config.toml"], failed: false });
    expect(await AGENTS.disconnect(at, [])).toEqual({ said: ["Claude Code: taken out of ~/.claude.json"], failed: false });
    expect(setup().connected).toEqual([]);
    expect((await AGENTS.disconnect(at, [])).said[0]).toMatch(/^It is connected to none/);
  });

  it("says why one could not be connected, and which there are where it knows none of that name", async () => {
    const at = await door();
    person();
    await AGENTS.letIn(at, true);
    expect(await AGENTS.connect(at, ["cursor"])).toEqual({ said: ["Cursor: Cursor is not installed on this computer."], failed: true });
    expect(await AGENTS.connect(at, ["vim"])).toEqual({ said: ["There is no vim here: it is one of claude, codex, cursor, agy, opencode."], failed: true });
    vi.stubEnv("PATH", "");
    expect(await AGENTS.connect(at, [])).toEqual({ said: ["None of the coding agents it connects is on this computer (claude, codex, cursor, agy, opencode)."], failed: false });
  });
});

describe("an agent that has the app's tools from elsewhere", () => {
  it("is one the app runs, known by the folder of tools it finds first, which is in the app's home", () => {
    const home = folder();
    expect(elsewhere(home, undefined, false)).toBe(false);
    vi.stubEnv("PATH", [join(home, "documents", "agents", "codex", "bin"), "/usr/bin"].join(delimiter));
    expect(elsewhere(home, undefined, false)).toBe(true);
    expect(elsewhere(folder(), undefined, false)).toBe(false);
  });

  it("is one the app's plugin is in, and which the person connected as well: the plugin's server steps aside, and the other stays", async () => {
    const at = await door();
    const home = folder();
    const client = { name: "claude-code", version: "2" };
    person();
    expect(elsewhere(home, client, true)).toBe(false);
    await AGENTS.letIn(at, true);
    await AGENTS.connect(at, ["claude"]);
    expect(elsewhere(home, client, true)).toBe(true);
    expect(elsewhere(home, client, false)).toBe(false);
    expect(elsewhere(home, { name: "codex-mcp-client" }, true)).toBe(false);
    expect(elsewhere(home, undefined, true)).toBe(false);
  });
});

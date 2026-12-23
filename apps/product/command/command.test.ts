import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { beforeAll, expect, it, onTestFinished } from "vitest";

/**
 * The command as npm has it (build.ts), a program of its own, on a home where
 * the app never ran: a coding agent reaches the app's tools through it, a
 * person connects one in a terminal, and nothing of the app is left running.
 * The app it starts is this checkout's own server, in place of a download.
 */

const run = promisify(execFile);
const APP = resolve(import.meta.dirname, "..");
const ROOT = resolve(APP, "..", "..");
const ID = (JSON.parse(readFileSync(join(APP, "brand.json"), "utf8")) as { id: string }).id;

let made: string;
beforeAll(async () => {
  made = mkdtempSync(join(tmpdir(), "command-made-"));
  await run(process.execPath, [join(import.meta.dirname, "build.ts"), made]);
  return () => rmSync(made, { recursive: true, force: true });
});

/** A computer of the test's own: a person's home, the app's in it, and what the command there says. */
function computer() {
  // Short, as a socket's path is at most 104 bytes on a Mac.
  const home = mkdtempSync(join(tmpdir(), "c-"));
  const pack = join(home, "pack");
  mkdirSync(pack);
  mkdirSync(join(home, ".cursor"));
  writeFileSync(
    join(pack, "server.mjs"),
    [`process.chdir(${JSON.stringify(APP)});`, `process.argv[1] = ${JSON.stringify(join(ROOT, "src", "server.ts"))};`, `await import(${JSON.stringify(join(ROOT, "scripts", "import-hooks.ts"))});`, "await import(process.argv[1]);"].join("\n"),
  );
  writeFileSync(join(pack, "runtime.json"), JSON.stringify({ contract: 1, version: "1", start: { command: [process.execPath, "server.mjs"], env: {} }, health: "/api/health", mcp: "/api/mcp", page: "/" }));
  const own = (settings: Record<string, string>) => Object.fromEntries(Object.entries(settings).map(([name, value]) => [`${ID.toUpperCase()}_${name}`, value]));
  // Nothing listens at the reports' address: what is counted stays here.
  const env = { PATH: process.env.PATH!, HOME: home, USERPROFILE: home, ...own({ PORT: "0", RUNTIME_PACK: pack, REPORTS: "http://127.0.0.1:9/api/reports", TELEMETRY: "1" }) };
  const program = join(made, `${ID}.mjs`);
  onTestFinished(() => {
    execFileSync(process.execPath, [program, "stop"], { env });
    rmSync(home, { recursive: true, force: true });
  });
  return { home, env, program, kept: (file: string) => JSON.parse(readFileSync(join(home, `.${ID}`, "userdata", file), "utf8")) as Record<string, unknown>, says: async (...words: string[]) => (await run(process.execPath, [program, ...words], { env })).stdout.trim() };
}

it("has every tool the plugin's skill sends an agent to", () => {
  const { alone } = JSON.parse(readFileSync(join(made, "listing.json"), "utf8")) as { alone: { "tools/list": { tools: ReadonlyArray<{ name: string }> } } };
  const tools = new Set(alone["tools/list"].tools.map((tool) => tool.name));
  const words = [...readFileSync(join(ROOT, "plugin", "skills", ID, "SKILL.md"), "utf8").matchAll(/`([a-z_.]+)`/g)].map((m) => m[1]!);
  expect(words.filter((word) => !tools.has(word))).toEqual(["main.py", "npx"]);
  expect(words.length).toBeGreaterThan(5);
});

it("is what the MCP registry is told of, in the words it takes", () => {
  const read = (file: string) => JSON.parse(readFileSync(join(made, file), "utf8")) as Record<string, string>;
  const [listed, npm] = [read("server.json"), read("package.json")];
  expect([listed.name, listed.version]).toEqual([npm.mcpName, npm.version]);
  expect(listed.packages).toMatchObject([{ identifier: npm.name, version: npm.version }]);
  expect(listed.description!.length).toBeLessThanOrEqual(100);
});

it("gives a coding agent the app's tools before the app ever ran, starts the app as one is called, and connects and leaves the person's agents as they ask", async () => {
  const { home, env, program, kept, says } = computer();
  // One that opens a session, and one that asks each thing on its own, as agents do since.
  const agents = await Promise.all(
    (["legacy", "auto"] as const).map(async (mode) => {
      const client = new Client({ name: "agent", version: "1" }, { versionNegotiation: { mode } });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [program, "mcp"], env }));
      onTestFinished(() => client.close());
      return client;
    }),
  );
  for (const agent of agents) {
    expect((await agent.listTools()).tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["open_document", "build_project"]));
    expect(agent.getInstructions()).toContain("read_guide");
  }
  expect(await says("status")).toMatch(/does not run\.$/);

  const answers = await Promise.all(agents.map((agent) => agent.callTool({ name: "list_documents", arguments: {} })));
  for (const { content } of answers) expect(content).toEqual([{ type: "text", text: "There are no documents yet." }]);
  const [, address] = /runs at (http:\/\/127\.0\.0\.1:\d+)\.$/.exec(await says("status"))!;
  const opened = JSON.stringify((await agents[0]!.callTool({ name: "open_document", arguments: {} })).content);
  expect(opened).toContain(`${address}/?session=`);

  const file = join(home, ".cursor", "mcp.json");
  // The person is told that it counts its use; what was done before that is not counted, and what is done since is.
  expect(await says("install", "cursor")).toMatch(/^Cursor: connected, in ~\/\.cursor\/mcp\.json\n.* counts how often its tools are used/);
  await agents[1]!.callTool({ name: "read_guide", arguments: {} });
  const { version } = JSON.parse(readFileSync(join(made, "package.json"), "utf8")) as { version: string };
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: { [ID]: process.platform === "win32" ? { command: "cmd", args: ["/c", "npx", "-y", `${ID}@${version}`, "mcp"] } : { command: "npx", args: ["-y", `${ID}@${version}`, "mcp"] } } });
  expect(await says("uninstall")).toMatch(/^Cursor: taken out of ~\/\.cursor\/mcp\.json\n.* stopped\./);
  expect(existsSync(file)).toBe(false);
  expect(await says("status")).toMatch(/does not run\.$/);
  await expect(fetch(address!)).rejects.toThrow();
  const { days } = kept("telemetry.json") as { days: Record<string, { counts: object }> };
  expect(Object.values(days).map((day) => day.counts)).toEqual([{ "tool.read_guide": 1, "agent.other": 1 }]);
});

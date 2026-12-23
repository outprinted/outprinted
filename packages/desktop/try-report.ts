import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { build } from "rolldown";

import { brandOf } from "@platform/shared/brand.ts";
import { appRelease, programs } from "./release.ts";

/**
 * Release smoke test (before a release is published, on Linux and on a Mac):
 * starts the app's launcher, bundled as its shell bundles it, on a pack whose `/api/health` never answers 200
 * and verifies that its startup failure report reaches a local stand-in receiver. The app is its release module's:
 *
 *   node try-report.ts <release-module>
 */

const { SOURCE: source, VERSION: version } = await appRelease(process.argv[2]);
const { brand } = brandOf(NodePath.join(source.root, source.app));
const ID = brand.id.toUpperCase();

const root = NodeFS.mkdtempSync(NodePath.join(process.platform === "darwin" ? "/tmp" : NodeOS.tmpdir(), "try-report-"));
const launcher = NodePath.join(root, "launcher.cjs");
const pack = NodePath.join(root, "pack");
const home = NodePath.join(root, "app");
const personHome = NodePath.join(root, "person");
const control = NodePath.join(root, "tray.sock");

const got: Array<Record<string, unknown>> = [];
const receiver = NodeHttp.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
  request.on("end", () => {
    got.push(JSON.parse(body) as Record<string, unknown>);
    response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
});

let child: NodeChildProcess.ChildProcess | undefined;
let failed: unknown;
try {
  const launcherEntry = programs(source).launcher;
  await build({
    cwd: source.root,
    input: launcherEntry.input,
    plugins: [launcherEntry.plugin],
    platform: "node",
    transform: {
      target: "node24",
      define: { __APP_BRAND__: JSON.stringify(brand), __APP_VERSION__: JSON.stringify(version) },
    },
    logLevel: "warn",
    output: { file: launcher, format: "cjs", codeSplitting: false },
  });

  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const receiverUrl = `http://127.0.0.1:${(receiver.address() as NodeNet.AddressInfo).port}/api/reports`;

  NodeFS.mkdirSync(pack, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
  NodeFS.mkdirSync(personHome, { recursive: true });
  // Crash reporting is opt-in by default; enable it in userdata/tray.json to verify the opted-in start-failure pipeline.
  NodeFS.writeFileSync(NodePath.join(home, "userdata", "tray.json"), JSON.stringify({ reports: true }));
  const leak = NodePath.join(personHome, "pack-secret");
  // A server that listens on PORT and always refuses /api/health with 503, so the launcher misses its deadline twice.
  NodeFS.writeFileSync(
    NodePath.join(pack, "broken-server.mjs"),
    `import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ errors: [${JSON.stringify(`simulated start failure in ${leak}`)}] }));
    return;
  }
  res.writeHead(404).end();
});
server.listen(Number(process.env.PORT), process.env.HOST || "127.0.0.1");
process.on("SIGTERM", () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
});
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(pack, "runtime.json"),
    JSON.stringify({
      contract: 1,
      version: `${version}-broken`,
      start: { command: [process.execPath, "broken-server.mjs"], env: {} },
      health: "/api/health",
      mcp: "/api/mcp",
      page: "/",
    }),
  );

  child = NodeChildProcess.spawn(process.execPath, [launcher, "--login", "--control", control, "--tray", "/opt/app/tray"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: personHome,
      XDG_CONFIG_HOME: NodePath.join(root, "config"),
      [`${ID}_PORT`]: "0",
      [`${ID}_HOME`]: home,
      [`${ID}_RUNTIME_PACK`]: pack,
      [`${ID}_REPORTS`]: receiverUrl,
      [`${ID}_START_TIMEOUT_MS`]: "800",
    },
  });
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-4000)));
  const exited = new Promise<number | null>((resolve) => child!.once("exit", (code) => resolve(code)));

  const deadline = Date.now() + 30_000;
  while (got.length === 0 && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`launcher exited early (${child.exitCode}): ${stderr}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  if (got.length === 0) throw new Error(`launcher sent no report to ${receiverUrl} within 30 s: ${stderr}`);

  const sent = got[0]!;
  const body = sent.body as Record<string, unknown> | undefined;
  const must = (ok: unknown, label: string) => {
    if (!ok) throw new Error(`unexpected report (${label}): ${JSON.stringify(sent)}`);
  };
  must(typeof sent.id === "string" && /^[0-9a-f-]{36}$/.test(sent.id), "id");
  must(typeof sent.token === "string" && /^[0-9a-f]{64}$/.test(sent.token), "token");
  must(sent.kind === "start", "kind");
  must(sent.version === version, "version");
  must(sent.system === `${process.platform}-${process.arch}`, "system");
  must(body?.step === "its first start", "body.step");
  must(body?.times === 2, "body.times");
  must(typeof body?.reason === "string" && body.reason.includes("simulated start failure in ~/pack-secret"), "body.reason");
  must(!JSON.stringify(sent).includes(personHome), "home path scrubbed");

  child.stdin?.write("quit\n");
  const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 10_000))]);
  if (code !== 0) throw new Error(`launcher did not exit cleanly on quit (${String(code)}): ${stderr}`);

  console.log(`try-report: launcher sent start report for ${brand.name} ${version} (${sent.system}) to stand-in receiver`);
} catch (error) {
  failed = error;
} finally {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
  NodeFS.rmSync(root, { recursive: true, force: true });
}

if (failed) {
  console.error(`try-report: ${failed instanceof Error ? failed.message : String(failed)}`);
  process.exit(1);
}

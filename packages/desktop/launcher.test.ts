import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { type BuildOptions, build } from "rolldown";
import { beforeAll, expect, it, onTestFinished } from "vitest";

import { brand } from "@platform/shared/built.ts";
import { controlAddress, sendControlOpen } from "./core.ts";
import { programs } from "./release.ts";
import { fakes } from "./fakes.testing.ts";
import { SHELL } from "./fixtures/app.ts";
import { type AppState, EVENTS, RETRY, STATE, type Told, UPDATE, type UpdateAsked, UPDATING_HEADER } from "./protocol.ts";
import { alive } from "./sidecar.ts";
import { linuxFeed, standInWsl } from "./wsl.testing.ts";

/**
 * The launcher as the tray runs it (launcher.ts), started by an app's own
 * program (`programs`, fixtures/app.ts): a real process on this machine's Node,
 * its pack a stand-in server (fixtures/fake-runtime.mjs) that answers the
 * launcher as the app's server does, the browser a
 * stand-in for the system's opener (`xdg-open`, which writes down what it
 * was asked to open), Start at login the desktop's autostart folder of a
 * home of the test's own. What the tray is told, it reads from its stdout;
 * what the person clicks, it writes on its stdin, and a second start is a
 * second launcher at the same address, as the tray starts one. On Linux
 * and a Mac, whose openers and login entries it stands in for.
 */

const ID = brand().id.toUpperCase();
/** An app link, as the system hands one to the shell, and the app's home page that carries it to the server (core.ts `homePage`). */
const LINK = `${brand().id}://p/Shar3d2345`;
const LINKED = `${SHELL.home}?${new URLSearchParams([["link", LINK]])}`;
let launcher: string;
/** The launcher again, the feed's public key in it the test's own (feed.ts `FEED_PUBLIC_KEY`), and that key's private half, which signs the test's feeds. */
let keyed: { launcher: string; privateKey: NodeCrypto.KeyObject };

beforeAll(async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-launcher-"));
  launcher = NodePath.join(dir, "launcher.cjs");
  const entry = programs({ root: import.meta.dirname, shell: "fixtures/app.ts" }).launcher;
  const options: BuildOptions = {
    cwd: import.meta.dirname,
    input: entry.input,
    platform: "node",
    transform: { define: { __APP_BRAND__: JSON.stringify(brand()), __APP_VERSION__: JSON.stringify("0.5.4") } },
    logLevel: "warn",
  };
  await build({ ...options, plugins: [entry.plugin], output: { file: launcher, format: "cjs", codeSplitting: false } });
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  keyed = { launcher: NodePath.join(dir, "keyed.cjs"), privateKey };
  await build({
    ...options,
    output: { file: keyed.launcher, format: "cjs", codeSplitting: false },
    plugins: [
      entry.plugin,
      {
        name: "the test's feed key",
        load(id) {
          if (!/desktop[\\/]feed\.ts$/.test(id)) return null;
          const text = NodeFS.readFileSync(id, "utf8");
          const code = text.replace(/const FEED_PUBLIC_KEY = `[^`]*`;/, `const FEED_PUBLIC_KEY = ${JSON.stringify(pem)};`);
          if (code === text) throw new Error("feed.ts names no FEED_PUBLIC_KEY to replace");
          return { code, moduleType: "ts" };
        },
      },
    ],
  });
  return () => NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** A machine of the test's own: the app's home, a person's home and config, a pack, an opener that writes down what it opens. */
function machine() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-machine-"));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const pack = NodePath.join(root, "pack");
  NodeFS.mkdirSync(pack);
  NodeFS.copyFileSync(NodePath.join(import.meta.dirname, "fixtures", "fake-runtime.mjs"), NodePath.join(pack, "fake-runtime.mjs"));
  NodeFS.writeFileSync(NodePath.join(pack, "runtime.json"), JSON.stringify({ contract: 1, version: "1", start: { command: [process.execPath, "fake-runtime.mjs"], env: {} }, health: "/health", mcp: "/mcp", page: "/" }));
  const bin = NodePath.join(root, "bin");
  NodeFS.mkdirSync(bin);
  const opened = NodePath.join(root, "opened.txt");
  for (const opener of ["xdg-open", "open"]) NodeFS.writeFileSync(NodePath.join(bin, opener), `#!/bin/sh\nprintf '%s\\n' "$1" >> "${opened}"\n`, { mode: 0o755 });
  const home = NodePath.join(root, "app");
  return {
    home,
    // A socket's path is short on a Mac (104 bytes): in the system's temporary folder, by the test's own name.
    control: NodePath.join(root, "tray.sock"),
    tray: "/opt/app/tray",
    script: launcher,
    // Its server on any free port, never the app's own, and ended with the test.
    env: { ...process.env, ...fakes(), [`${ID}_PORT`]: "0", [`${ID}_HOME`]: home, [`${ID}_RUNTIME_PACK`]: pack, HOME: NodePath.join(root, "person"), XDG_CONFIG_HOME: NodePath.join(root, "config"), PATH: `${bin}:${process.env.PATH}`, SHELL: "/bin/sh" },
    opened: () => (NodeFS.existsSync(opened) ? NodeFS.readFileSync(opened, "utf8").split("\n").filter(Boolean) : []),
    autostart: NodePath.join(root, "config", "autostart", `com.${brand().id}.app.desktop`),
    plist: NodePath.join(root, "person", "Library", "LaunchAgents", `com.${brand().id}.app.plist`),
  };
}

type Said = { tooltip?: string; login?: boolean; quit?: boolean; other?: boolean; notify?: { title: string; body: string }; runs?: { on: string; title: string; places: Array<{ id: string; title: string }> }; open?: string };

/** A launcher started as the tray starts it: what it says, line by line, and a way to wait for a line. */
function launch(on: ReturnType<typeof machine>, ...extra: string[]) {
  const child = NodeChildProcess.spawn(process.execPath, [on.script, "--control", on.control, "--tray", on.tray, ...extra], { env: on.env, stdio: ["pipe", "pipe", "inherit"] });
  onTestFinished(() => void child.kill("SIGKILL"));
  const said: Said[] = [];
  let waiters: Array<() => void> = [];
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    said.push(JSON.parse(line) as Said);
    for (const wake of waiters.splice(0)) wake();
  });
  const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return {
    child,
    said,
    ended,
    tell: (word: string) => child.stdin.write(`${word}\n`),
    until: async (find: (s: Said) => boolean, ms = 20_000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = said.find(find);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`not said in ${ms} ms: ${JSON.stringify(said)}`);
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 200);
        });
      }
    },
  };
}

const runtimePid = (home: string) => Number(NodeFS.readFileSync(NodePath.join(home, "runtime", "runtime.pid"), "utf8").split("\n")[0]);
const answers = (control: string) => new Promise<boolean>((resolve) => NodeNet.connect(control, function (this: NodeNet.Socket) { this.end(); resolve(true); }).once("error", () => resolve(false)));
/**
 * The addresses a process and those it started listen at, other than this
 * computer's own (Linux's /proc): one on a network is what makes Windows's
 * firewall ask the person, for the same Node, as the app starts.
 */
function listensOutside(pid: number): string[] {
  const tree = [pid];
  for (let i = 0; i < tree.length; i++) {
    for (const task of NodeFS.readdirSync(`/proc/${tree[i]}/task`)) tree.push(...NodeFS.readFileSync(`/proc/${tree[i]}/task/${task}/children`, "utf8").split(" ").filter(Boolean).map(Number));
  }
  const sockets = new Set<string>();
  for (const one of tree) for (const fd of NodeFS.readdirSync(`/proc/${one}/fd`)) sockets.add(/^socket:\[(\d+)\]$/.exec(NodeFS.readlinkSync(`/proc/${one}/fd/${fd}`, { encoding: "utf8" }) ?? "")?.[1] ?? "");
  const loopback = new Set(["0100007F", "00000000000000000000000001000000"]);
  return ["tcp", "tcp6"].flatMap((file) =>
    NodeFS.readFileSync(`/proc/net/${file}`, "utf8")
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((f) => f[3] === "0A" && sockets.has(f[9]!) && !loopback.has(f[1]!.split(":")[0]!))
      .map((f) => f[1]!),
  );
}
const until = async (holds: () => boolean, ms = 10_000) => {
  for (const deadline = Date.now() + ms; !holds(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > deadline) throw new Error("not in time");
};

it.skipIf(process.platform === "win32")("opens the browser at once at a first start on the app's address, which goes on to the app's home once the server answers; a second start opens it again and ends, one at login opens nothing; About opens the About page; a link opens the home with the link; Quit leaves nothing running, asked by the tray or over the control address as the installer asks, and a tab open on the app is never told it updates; a start where a tab is left open on the app opens no other", async () => {
  const on = machine();
  // A first start long enough to be seen even under parallel CI load: the browser opens before the server answers.
  on.env.HEALTH_DELAY_MS = "3000";
  const first = launch(on);
  await until(() => on.opened().length === 1, 30_000);
  expect(on.opened()[0]).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+${SHELL.home}$`));
  expect(first.said.some((s) => s.tooltip?.endsWith("is running"))).toBe(false);
  // Meanwhile the app's address answers a page with how far it is.
  const app = new URL(on.opened()[0]!).origin;
  const waiting = await fetch(`${app}/`, { headers: { accept: "text/html" } });
  expect(waiting.status).toBe(503);
  expect(await waiting.text()).toContain(">Getting ready<");
  // The page is told each step, and once the server answers, the page to go on to: the app's home.
  const page = listenTo(app);
  await expect.poll(() => page.events.find((e) => e.ready)?.ready, { timeout: 30_000 }).toEqual({ to: SHELL.home });
  expect(page.events.some((e) => e.starting?.step)).toBe(true);
  await first.until((s) => s.tooltip?.endsWith("is running") === true);
  // Running, it listens on this computer alone, so no firewall asks the person at a start.
  if (process.platform === "linux") expect(listensOutside(first.child.pid!)).toEqual([]);

  const second = launch(on);
  expect(await second.ended).toBe(0);
  expect(second.said).toContainEqual({ other: true });
  await until(() => on.opened().length === 2);
  expect(on.opened()[1]).toBe(`${app}${SHELL.home}`);

  const atLogin = launch(on, "--login");
  expect(await atLogin.ended).toBe(0);
  await new Promise((r) => setTimeout(r, 500));
  expect(on.opened()).toHaveLength(2);

  // The tray's About: the browser on the About page.
  first.tell("about");
  await until(() => on.opened().length === 3);
  expect(on.opened()[2]).toBe(`${app}${SHELL.about}`);

  // An app link (electron.ts hands it over as it came): the home, which the link goes with for the server to read; what is no link of the app's opens nothing.
  first.tell("open link ../../etc");
  first.tell("open link https://example.com/p/Shar3d2345");
  first.tell(`open link ${LINK}`);
  await until(() => on.opened().length === 4);
  expect(on.opened()[3]).toBe(`${app}${LINKED}`);

  const pid = runtimePid(on.home);
  // A tab open on the app as it quits (asking as NotRunning.tsx does): never told it updates, which it would go on saying.
  const address = `http://127.0.0.1:${(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "runtime", "front.json"), "utf8")) as { port: number }).port}`;
  let asking = true;
  const said: string[] = [];
  const asker = (async () => {
    while (asking) {
      const answer = await fetch(`${address}/favicon.svg`, { method: "HEAD" }).catch(() => undefined);
      said.push(answer ? (answer.headers.has(UPDATING_HEADER) ? "updating" : String(answer.status)) : "nothing");
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  first.tell("quit");
  await first.until((s) => s.quit === true);
  expect(await first.ended).toBe(0);
  asking = false;
  await asker;
  expect(said).toContain("nothing");
  expect(said).not.toContain("updating");
  expect(alive(pid)).toBe(false);
  expect(await answers(on.control)).toBe(false);
  expect(NodeFS.existsSync(on.control)).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(on.home, "runtime", "runtime.pid"))).toBe(false);

  // A restart at login starts cleanly without opening a browser.
  const again = launch(on, "--login");
  await again.until((s) => s.tooltip?.endsWith("is running") === true);
  again.child.stdin.end();
  expect(await again.ended).toBe(0);

  // A start where a tab is left open on the app (it listens again by itself, as the page does): one tab, so nothing more
  // is opened; with none left open, the browser opens.
  // At the address it had: the one the tab is on.
  const tab = new AbortController();
  onTestFinished(() => tab.abort());
  void (async () => {
    while (!tab.signal.aborted) {
      const answer = await fetch(`${app}${EVENTS}`, { signal: tab.signal }).catch(() => undefined);
      if (answer?.ok) for await (const _ of answer.body!);
      await new Promise((r) => setTimeout(r, 300));
    }
  })().catch(() => {});
  const opened = on.opened().length;
  const kept = launch(on);
  await kept.until((s) => s.tooltip?.endsWith("is running") === true);
  await new Promise((r) => setTimeout(r, 500));
  expect(on.opened()).toHaveLength(opened);
  kept.tell("quit");
  expect(await kept.ended).toBe(0);
  tab.abort();
  const fresh = launch(on);
  await until(() => on.opened().length === opened + 1, 20_000);
  fresh.tell("quit");
  expect(await fresh.ended).toBe(0);

  // Quit as the installer asks it (the tray's --quit, tray/control_*.go `quit`): over the control address, whose
  // connection ends once all is stopped, at once, not when the asker gives up.
  const asked = launch(on, "--login");
  await asked.until((s) => s.tooltip?.endsWith("is running") === true);
  const since = Date.now();
  await new Promise<void>((resolve, reject) => {
    const asker = NodeNet.connect(on.control, () => asker.write("quit\n"));
    asker.on("data", () => {});
    asker.once("close", () => resolve());
    asker.once("error", reject);
  });
  expect(Date.now() - since).toBeLessThan(10_000);
  expect(await asked.ended).toBe(0);
}, 90_000);

it.skipIf(process.platform === "win32")("takes an app link to the app's home: with the window it opens before the app answers, sent on where no page listens yet; clicked twice; and from a second start over the control address", async () => {
  const on = machine();
  on.env.HEALTH_DELAY_MS = "3000";
  const first = launch(on);
  await until(() => on.opened().length === 1, 30_000);
  const app = new URL(on.opened()[0]!).origin;
  // Before the app answers, the link goes with the window, for the page that reaches the server before it hears where to go.
  first.tell(`open link ${LINK}`);
  await until(() => on.opened().length === 2);
  expect(on.opened()[1]).toBe(`${app}${LINKED}`);
  // Once it answers, with no page listening to be told, the window goes on to the home with the link.
  await until(() => on.opened().length === 3, 30_000);
  expect(on.opened()[2]).toBe(`${app}${LINKED}`);
  // Clicked twice at once: each opens on the home with the link.
  first.tell(`open link ${LINK}`);
  first.tell(`open link ${LINK}`);
  await until(() => on.opened().length === 5);
  expect(on.opened().slice(3)).toEqual([`${app}${LINKED}`, `${app}${LINKED}`]);
  // A second start, as one finds the control address held, hands the link on.
  expect(await sendControlOpen(on.control, { link: LINK })).toBe(true);
  await until(() => on.opened().length === 6);
  expect(on.opened()[5]).toBe(`${app}${LINKED}`);
  first.tell("quit");
  expect(await first.ended).toBe(0);
}, 90_000);

it.skipIf(process.platform === "win32")("says the engine is being set up the first time only at the first start here; a new version's pack, there before its first start as after an update, is started without it", async () => {
  const on = machine();
  // A first start long enough to be seen, as a real one is.
  on.env.HEALTH_DELAY_MS = "1500";
  const first = launch(on, "--login");
  await first.until((s) => s.tooltip?.endsWith("is running") === true);
  expect(first.said.filter((s) => s.notify).map((s) => s.notify?.title)).toEqual([`${brand().name} is getting ready`]);
  first.tell("quit");
  expect(await first.ended).toBe(0);

  // The new version's pack, started at login as the tray starts after an update.
  const pack = NodePath.join(NodePath.dirname(on.home), "pack-2");
  NodeFS.cpSync(on.env[`${ID}_RUNTIME_PACK`]!, pack, { recursive: true });
  const runtime = NodePath.join(pack, "runtime.json");
  NodeFS.writeFileSync(runtime, JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(runtime, "utf8")), version: "2" }));
  on.env[`${ID}_RUNTIME_PACK`] = pack;
  const next = launch(on, "--login");
  await next.until((s) => s.tooltip?.endsWith("is running") === true);
  expect(next.said.filter((s) => s.notify)).toEqual([]);
  expect(next.said.map((s) => s.tooltip ?? "").filter((t) => t.includes("first time"))).toEqual([]);
  expect(next.said).toContainEqual({ tooltip: expect.stringMatching(/starting the new version/) });
  next.tell("quit");
  expect(await next.ended).toBe(0);
}, 60_000);

it.skipIf(process.platform === "win32")("leaves Start at login off by default on first launch until turned on, then keeps the choice across restarts; a start at login opens nothing; the tray gone, nothing is left running; on Linux registers in the app menu", async () => {
  const on = machine();
  const entry = process.platform === "darwin" ? on.plist : on.autostart;
  const installDir = NodePath.join(NodePath.dirname(on.home), "install");
  NodeFS.mkdirSync(NodePath.join(installDir, "resources"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(installDir, "resources", "icon.png"), "icon");
  on.tray = NodePath.join(installDir, "tray");
  Object.assign(on.env, { XDG_DATA_HOME: NodePath.join(NodePath.dirname(on.home), "data") });
  const first = launch(on, "--login");
  await first.until((s) => s.login === false);
  if (process.platform === "linux") {
    expect(NodeFS.readFileSync(NodePath.join(on.env.XDG_DATA_HOME!, "applications", `com.${brand().id}.app.desktop`), "utf8")).toContain(`Exec="${on.tray}"`);
    expect(NodeFS.readFileSync(NodePath.join(on.env.XDG_DATA_HOME!, "icons", "hicolor", "512x512", "apps", `${brand().id}.png`), "utf8")).toBe("icon");
  }
  expect(NodeFS.existsSync(entry)).toBe(false);
  first.tell("login on");
  await first.until((s) => s.login === true);
  expect(NodeFS.readFileSync(entry, "utf8")).toContain(on.tray);
  expect(NodeFS.readFileSync(entry, "utf8")).toContain("--login");
  await first.until((s) => s.tooltip?.endsWith("is running") === true);
  const pid = runtimePid(on.home);
  // The tray gone: its pipe to the launcher ends.
  first.child.stdin.end();
  expect(await first.ended).toBe(0);
  expect(alive(pid)).toBe(false);
  expect(on.opened()).toEqual([]);

  // Turned on, it stays on at the next start; turned off, it is removed and stays off.
  const next = launch(on, "--login");
  await next.until((s) => s.login !== undefined);
  expect(next.said.find((s) => s.login !== undefined)?.login).toBe(true);
  expect(NodeFS.existsSync(entry)).toBe(true);
  next.tell("login off");
  await next.until((s) => s.login === false);
  expect(NodeFS.existsSync(entry)).toBe(false);
  next.tell("quit");
  expect(await next.ended).toBe(0);

  const after = launch(on, "--login");
  await after.until((s) => s.login !== undefined);
  expect(after.said.find((s) => s.login !== undefined)?.login).toBe(false);
  expect(NodeFS.existsSync(entry)).toBe(false);
  after.tell("quit");
  expect(await after.ended).toBe(0);
}, 60_000);

it.skipIf(process.platform === "win32")("keeps crash reporting opt-in by default, exposes the receiver URL for explicit failed-start reports and Settings, and sends automatically only once turned on", async () => {
  const on = machine();
  const got: Array<Record<string, unknown>> = [];
  const receiver = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => (got.push(JSON.parse(body) as Record<string, unknown>), response.writeHead(200).end("{}")));
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => receiver.close(() => resolve())));
  on.env[`${ID}_REPORTS`] = `http://127.0.0.1:${(receiver.address() as NodeNet.AddressInfo).port}/api/reports`;
  const runtime = NodePath.join(on.env[`${ID}_RUNTIME_PACK`]!, "runtime.json");
  const pack = NodeFS.readFileSync(runtime, "utf8");
  const appOf = () => `http://127.0.0.1:${(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "runtime", "front.json"), "utf8")) as { port: number }).port}`;
  const startPage = async () => (await fetch(`${appOf()}/`, { headers: { accept: "text/html" } })).text();

  // Opt-in default off: a failed start sends nothing silently, and the failed-start page offers an explicit Send crash report button.
  NodeFS.rmSync(runtime);
  const broken = launch(on, "--login");
  await broken.until((s) => s.tooltip?.includes("did not start") === true);
  await new Promise((r) => setTimeout(r, 800));
  expect(got).toHaveLength(0);
  const failedHtml = await startPage();
  expect(failedHtml).not.toContain("tells the people who build it");
  expect(failedHtml).toContain("Send crash report");
  expect(failedHtml).toContain("Retry");
  expect(failedHtml).toContain("Copy error");

  // Clicking Send crash report explicitly sends the scrubbed start failure report.
  const appUrl = appOf();
  expect((await fetch(`${appUrl}/api/desktop/report`, { method: "POST", headers: { origin: appUrl } })).status).toBe(200);
  await expect.poll(() => got.length).toBe(1);
  expect(got[0]).toMatchObject({ kind: "start", version: "0.5.4", system: `${process.platform}-${process.arch}`, body: { step: "getting ready", times: 1, runs: process.platform === "darwin" ? "macOS" : "Linux" } });
  expect((got[0]!.body as { reason: string }).reason).toContain("runtime.json");

  // Restoring runtime.json and clicking Retry recovers the server in place.
  NodeFS.writeFileSync(runtime, pack);
  expect((await fetch(`${appUrl}/api/desktop/retry`, { method: "POST", headers: { origin: appUrl } })).status).toBe(200);
  await broken.until((s) => s.tooltip?.endsWith("is running") === true);
  const desktop = ((await (await fetch(`${appOf()}/env`)).json()) as { env: Record<string, string> }).env.APP_DESKTOP!;
  expect(((await (await fetch(desktop)).json()) as { reports?: unknown }).reports).toEqual({ on: false, to: on.env[`${ID}_REPORTS`] });
  expect((await fetch(desktop, { method: "POST", body: JSON.stringify({ reports: true }) })).status).toBe(200);
  expect(((await (await fetch(desktop)).json()) as { reports?: unknown }).reports).toEqual({ on: true, to: on.env[`${ID}_REPORTS`] });
  expect(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "userdata", "tray.json"), "utf8"))).toMatchObject({ reports: true });
  broken.tell("quit");
  expect(await broken.ended).toBe(0);

  // Opted in: a failed start sends automatically once, and the start page notes that reporting is on.
  NodeFS.rmSync(runtime);
  const optedIn = launch(on, "--login");
  await optedIn.until((s) => s.tooltip?.includes("did not start") === true);
  await expect.poll(() => got.length).toBe(2);
  expect(await startPage()).toContain(`If it does not start, ${brand().name} tells the people who build it why`);
  optedIn.tell("quit");
  expect(await optedIn.ended).toBe(0);

  // A pack whose health never answers misses twice and sends a start report with the health error scrubbed once opted in.
  const on2 = machine();
  const got2: Array<Record<string, unknown>> = [];
  const receiver2 = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => (got2.push(JSON.parse(body) as Record<string, unknown>), response.writeHead(200).end("{}")));
  });
  await new Promise<void>((resolve) => receiver2.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => receiver2.close(() => resolve())));
  const refused = NodePath.join(on2.home, "refuse-health");
  NodeFS.mkdirSync(NodePath.join(on2.home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(on2.home, "userdata", "tray.json"), JSON.stringify({ reports: true }));
  NodeFS.writeFileSync(refused, `engine missing in ${on2.env.HOME}/store`);
  on2.env[`${ID}_REPORTS`] = `http://127.0.0.1:${(receiver2.address() as NodeNet.AddressInfo).port}/api/reports`;
  on2.env[`${ID}_START_TIMEOUT_MS`] = "500";
  on2.env.HEALTH_REFUSED_WHILE = refused;
  const stuck = launch(on2, "--login");
  await expect.poll(() => got2.length, { timeout: 20_000 }).toBe(1);
  expect(got2[0]).toMatchObject({
    kind: "start",
    version: "0.5.4",
    system: `${process.platform}-${process.arch}`,
    body: { step: "its first start", times: 2, reason: "engine missing in ~/store" },
  });
  stuck.tell("quit");
  expect(await stuck.ended).toBe(0);
}, 60_000);

it.skipIf(process.platform === "win32")("counts what the server says was done once the person was told, sends it, and has it deleted when they turn it off", async () => {
  const on = machine();
  const got: Array<{ method?: string; url?: string; counts?: unknown }> = [];
  const receiver = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => (got.push({ method: request.method, url: request.url, ...(body ? (JSON.parse(body) as object) : {}) }), response.writeHead(200).end("{}")));
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => receiver.close(() => resolve())));
  Object.assign(on.env, { [`${ID}_REPORTS`]: `http://127.0.0.1:${(receiver.address() as NodeNet.AddressInfo).port}/api/reports`, [`${ID}_TELEMETRY`]: "1" });
  const started = launch(on, "--login");
  await started.until((s) => s.tooltip?.endsWith("is running") === true);
  const front = JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "runtime", "front.json"), "utf8")) as { port: number };
  const desktop = ((await (await fetch(`http://127.0.0.1:${front.port}/env`)).json()) as { env: Record<string, string> }).env.APP_DESKTOP!;
  const telemetry = async () => ((await (await fetch(desktop)).json()) as { telemetry?: unknown }).telemetry;
  const say = async (telemetry: object) => (await fetch(desktop, { method: "POST", body: JSON.stringify({ telemetry }) })).status;

  expect(await telemetry()).toEqual({ on: true, told: false });
  expect(await say({ counts: { "tool.look": 1 } })).toBe(200);
  expect(await say({ told: true })).toBe(200);
  expect(await telemetry()).toEqual({ on: true, told: true });
  expect(await say({ counts: { build: 2 } })).toBe(200);
  await expect.poll(() => got).toEqual([expect.objectContaining({ method: "POST", url: "/api/telemetry", counts: { build: 2 }, system: `${process.platform}-${process.arch}` })]);
  // More of them wait for their quarter of an hour, and go with a no.
  expect(await say({ counts: { build: 1 } })).toBe(200);
  expect(await say({ on: false })).toBe(200);
  expect(await telemetry()).toEqual({ on: false, told: true });
  await expect.poll(() => got.slice(1)).toEqual([{ method: "DELETE", url: `/api/telemetry/${(got[0] as { id?: string }).id}` }]);
  // Nothing it could have said.
  expect(await say({ on: "no" })).toBe(405);
  started.tell("quit");
  expect(await started.ended).toBe(0);
}, 60_000);

/** A headless start, as an agent's tool starts the app: its address, once it holds it, and its end. */
function headless(on: ReturnType<typeof machine>) {
  const child = NodeChildProcess.spawn(process.execPath, [on.script, "--headless", "--control", on.control], { env: on.env, stdio: ["ignore", "pipe", "inherit"] });
  onTestFinished(() => void child.kill("SIGKILL"));
  const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const origin = new Promise<string>((resolve) => NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => resolve(/ listening at (\S+)$/.exec(line)?.[1] ?? line)));
  return { ended, origin };
}

const stateOf = async (app: string) => (await (await fetch(`${app}${STATE}`)).json()) as AppState;

it.skipIf(process.platform === "win32")("started headless, opens nothing, and a second start of it ends; its server rests once nothing uses it, not while a page is open, and the next request starts it again and is answered; a start with a window has it leave and takes its address, and so does the server Windows starts in WSL", async () => {
  const on = machine();
  on.control = controlAddress(on.home);
  on.env[`${ID}_REST_MS`] = "1000";
  const first = headless(on);
  const app = await first.origin;
  const at = async () => (await stateOf(app)).state;
  await expect.poll(at, { timeout: 30_000 }).toBe("ready");
  const page = listenTo(app);
  const pid = runtimePid(on.home);
  expect(await headless(on).ended).toBe(0);
  await new Promise((r) => setTimeout(r, 2_500));
  expect(await at()).toBe("ready");
  page.close();
  await expect.poll(at, { timeout: 10_000 }).toBe("resting");
  await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
  const woken = (await (await fetch(`${app}/env`)).json()) as { pid: number };
  expect(woken.pid).toBe(runtimePid(on.home));
  expect(woken.pid).not.toBe(pid);
  expect(await at()).toBe("ready");
  expect(on.opened()).toEqual([]);

  const window = launch(on);
  await window.until((s) => s.tooltip?.endsWith("is running") === true);
  expect(await first.ended).toBe(0);
  expect(alive(woken.pid)).toBe(false);
  await until(() => on.opened().length === 1);
  expect(on.opened()).toEqual([`${app}${SHELL.home}`]);
  window.tell("quit");
  expect(await window.ended).toBe(0);

  const second = headless(on);
  await second.origin;
  const backend = NodeChildProcess.spawn(process.execPath, [on.script, "--backend"], { env: on.env, stdio: ["pipe", "pipe", "inherit"] });
  onTestFinished(() => void backend.kill("SIGKILL"));
  const ready = new Promise<boolean>((resolve) => NodeReadline.createInterface({ input: backend.stdout }).on("line", (line) => (JSON.parse(line) as { ready?: object }).ready && resolve(true)));
  backend.stdin.write('start {"port":0}\n');
  expect(await ready).toBe(true);
  expect(await second.ended).toBe(0);
  const gone = new Promise<void>((resolve) => backend.once("exit", () => resolve()));
  backend.stdin.write("quit\n");
  await gone;
}, 90_000);

it.skipIf(process.platform === "win32")("started headless and failing, says why at its address, with nothing of an icon it does not have, and starts again when asked", async () => {
  const on = machine();
  const runtime = NodePath.join(on.env[`${ID}_RUNTIME_PACK`]!, "runtime.json");
  NodeFS.renameSync(runtime, `${runtime}.away`);
  const app = await headless(on).origin;
  await expect.poll(() => stateOf(app), { timeout: 20_000 }).toEqual({ app: brand().id, state: "failed", step: expect.stringContaining("runtime.json") });
  const page = await (await fetch(app, { headers: { accept: "text/html" } })).text();
  expect(page).toContain("What happened is written in ");
  expect(page).not.toContain("from its icon");
  NodeFS.renameSync(`${runtime}.away`, runtime);
  expect((await fetch(`${app}${RETRY}`, { method: "POST", headers: { origin: app } })).status).toBe(200);
  await expect.poll(async () => (await stateOf(app)).state, { timeout: 30_000 }).toBe("ready");
}, 60_000);

/** What a page of the app's asks of its updates, at the app's address. */
const askUpdate = async (app: string, asked: UpdateAsked) => expect((await fetch(`${app}${UPDATE}`, { method: "POST", headers: { origin: app }, body: JSON.stringify(asked) })).status).toBe(200);

/** What a page is told at the app's address by the launcher (`EVENTS`), as it comes. */
function listenTo(app: string) {
  const events: Told[] = [];
  const stop = new AbortController();
  void (async () => {
    const answer = await fetch(`${app}${EVENTS}`, { signal: stop.signal });
    let kept = "";
    for await (const chunk of answer.body!) {
      kept += Buffer.from(chunk).toString("utf8");
      for (let at = kept.indexOf("\n\n"); at >= 0; at = kept.indexOf("\n\n")) {
        events.push(JSON.parse(kept.slice(0, at).replace(/^data: /, "")));
        kept = kept.slice(at + 2);
      }
    }
  })().catch(() => {});
  onTestFinished(() => stop.abort());
  return { events, close: () => stop.abort() };
}

it.skipIf(process.platform === "win32")("a start in WSL that WSL failed is tried again by itself after a pause, said meanwhile with Start again in the menu, which starts it at once; a one-off <ID>_UPDATES env override does not stick in tray.json", async () => {
  const on = machine();
  on.script = keyed.launcher;
  const wslHome = NodePath.join(NodePath.dirname(on.home), "wsl-home");
  const feedDir = (await linuxFeed(NodePath.join(NodePath.dirname(on.home), "feed"), keyed.privateKey, { launcher: keyed.launcher, version: "0.5.4" })).dir;
  on.env[`${ID}_UPDATES`] = feedDir;
  // WSL fails extraction three times in a row, as many as wsl.ts retries: the first start fails.
  const wsl = standInWsl(NodePath.dirname(on.home), { distros: ["Ubuntu"], home: wslHome, env: { FAKES_DIR: on.env.FAKES_DIR!, [`${ID}_RUNTIME_PACK`]: on.env[`${ID}_RUNTIME_PACK`]!, SHELL: "/bin/sh" }, failing: { word: "tar", times: 3 } });
  on.env[`${ID}_WSL`] = wsl.program;
  NodeFS.mkdirSync(NodePath.join(on.home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(on.home, "userdata", "tray.json"), JSON.stringify({ startAtLogin: false, runsOn: "wsl:Ubuntu" }));

  const app = launch(on, "--login");
  await app.until((s) => s.tooltip?.includes("did not start in WSL (Ubuntu): failed to extract WSL shell layer into Ubuntu. Trying again in") === true);
  await app.until((s) => s.open === "Start again");
  expect(app.said.some((s) => s.notify?.title.endsWith("did not start"))).toBe(false);
  // Start again: at once, not after the pause; and it runs in WSL.
  app.tell("open");
  await app.until((s) => s.tooltip?.endsWith("is running") === true);
  expect(app.said.filter((s) => s.open !== undefined).at(-1)?.open).toBe("");
  expect(NodeFS.existsSync(NodePath.join(wslHome, `.${brand().id}`, "store", "current.json"))).toBe(true);
  app.tell("quit");
  expect(await app.ended).toBe(0);

  // One-off `<ID>_UPDATES` env override must not overwrite tray.json permanently.
  expect(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "userdata", "tray.json"), "utf8"))).not.toHaveProperty("updates");

  // Explicit `updates` written in tray.json is still honored when `<ID>_UPDATES` is unset.
  delete on.env[`${ID}_UPDATES`];
  NodeFS.writeFileSync(NodePath.join(on.home, "userdata", "tray.json"), JSON.stringify({ startAtLogin: false, runsOn: "wsl:Ubuntu", updates: feedDir }));
  NodeFS.rmSync(NodePath.join(wslHome, `.${brand().id}`, "store"), { recursive: true });
  const again = launch(on, "--login");
  await again.until((s) => s.tooltip?.endsWith("is running") === true);
  expect(NodeFS.existsSync(NodePath.join(wslHome, `.${brand().id}`, "store", "current.json"))).toBe(true);
  again.tell("quit");
  expect(await again.ended).toBe(0);
}, 120_000);

it.skipIf(process.platform === "win32")("offers Run on where WSL has a distribution: a move tells a page each step and that it is done, starts the new server before the one running stops, at the same address, what the person chose carried and the place kept, the browser opened only where no page listens; WSL shut down is said and started again by Start again alone; a start at login runs there; the log says where it runs once it answers, after a start as after a move; moved back from Settings, it runs here again and opens nothing", async () => {
  const on = machine();
  on.script = keyed.launcher;
  const wslHome = NodePath.join(NodePath.dirname(on.home), "wsl-home");
  on.env[`${ID}_UPDATES`] = (await linuxFeed(NodePath.join(NodePath.dirname(on.home), "feed"), keyed.privateKey, { launcher: keyed.launcher, version: "0.5.4" })).dir;
  const wsl = standInWsl(NodePath.dirname(on.home), { distros: ["Ubuntu"], home: wslHome, env: { FAKES_DIR: on.env.FAKES_DIR!, [`${ID}_RUNTIME_PACK`]: on.env[`${ID}_RUNTIME_PACK`]!, SHELL: "/bin/sh" } });
  on.env[`${ID}_WSL`] = wsl.program;
  const here = process.platform === "darwin" ? "macOS" : "Linux";
  const wslApp = NodePath.join(wslHome, `.${brand().id}`);
  const running = (s: Said) => s.tooltip?.endsWith("is running") === true;
  const appOf = () => `http://127.0.0.1:${(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "runtime", "front.json"), "utf8")) as { port: number }).port}`;
  /** What the server that answers the app's address was started with. */
  const behind = async (app: string) => ((await (await fetch(`${app}/env`)).json()) as { env: Record<string, string> }).env;
  const chosenAt = async (app: string) => (await fetch(`${app}/chosen`)).json();
  const answersHere = async (app: string) => expect.poll(async () => (await behind(app).catch(() => ({}) as Record<string, string>)).APP_DOCS, { timeout: 30_000 }).toBe(NodePath.join(on.home, "documents"));
  const answersInWsl = async (app: string) => expect.poll(async () => (await behind(app).catch(() => ({}) as Record<string, string>)).APP_DOCS, { timeout: 30_000 }).toBe(NodePath.join(wslApp, "documents"));

  const first = launch(on, "--login");
  expect((await first.until((s) => s.runs !== undefined)).runs).toEqual({ on: "here", title: here, places: [{ id: "here", title: here }, { id: "wsl:Ubuntu", title: "WSL (Ubuntu)" }] });
  await first.until(running);
  const app = appOf();
  // What the person chose, set where it runs now.
  await fetch(`${app}/chosen`, { method: "POST", body: JSON.stringify({ theme: "dark", asked: true }) });
  const herePid = runtimePid(on.home);
  // The address the person's tools reach the server at: here, the app's.
  expect((await behind(app)).APP_ADDRESS).toBe(app);
  const page = listenTo(app);
  first.tell("run on wsl:Ubuntu");
  await expect.poll(() => page.events.some((e) => e.moved), { timeout: 30_000 }).toBe(true);
  expect(page.events.find((e) => e.moving)?.moving).toMatchObject({ to: "wsl:Ubuntu", title: "WSL (Ubuntu)" });
  expect(page.events.find((e) => e.moved)?.moved).toEqual({ to: "wsl:Ubuntu", title: "WSL (Ubuntu)" });
  // The same address, WSL's server behind it: WSL's documents, what the person chose, and for its tools its own address,
  // which tools in WSL reach where Windows's is not.
  const there = await behind(app);
  expect(there.APP_DOCS).toBe(NodePath.join(wslApp, "documents"));
  expect(there.APP_ADDRESS).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(there.APP_ADDRESS).not.toBe(app);
  expect(await chosenAt(app)).toEqual({ theme: "dark", asked: true });
  // The one before stopped once the new one answered; the choice kept; a page listened, so nothing opened.
  await expect.poll(() => alive(herePid), { timeout: 10_000 }).toBe(false);
  expect(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "userdata", "tray.json"), "utf8"))).toMatchObject({ runsOn: "wsl:Ubuntu" });
  await new Promise((r) => setTimeout(r, 1_000));
  expect(on.opened()).toEqual([]);
  page.close();

  // WSL shut down under it: said once, Open becomes Start again, and nothing starts it by itself; Start again does, and
  // opens the browser on it, at the same address.
  const shutDown = runtimePid(wslApp);
  // Windows's log says where the server runs once it answers, after a start as after a move.
  const logged = () => NodeFS.readFileSync(NodePath.join(on.home, "runtime", "desktop.log"), "utf8").split("\n").filter((l) => / runs on WSL \(Ubuntu\) at http:\/\/127\.0\.0\.1:\d+$/.test(l)).length;
  const moved = logged();
  expect(moved).toBeGreaterThan(0);
  first.said.length = 0;
  for (const pid of [wsl.backend(), shutDown]) process.kill(pid, "SIGKILL");
  await first.until((s) => s.open === "Start again");
  expect((await first.until((s) => s.notify !== undefined)).notify).toEqual({ title: `${brand().name} stopped`, body: "WSL (Ubuntu) was shut down. Click Start again in its menu to start it there again." });
  await new Promise((r) => setTimeout(r, 2_000));
  expect(first.said.filter((s) => s.notify)).toHaveLength(1);
  expect(on.opened()).toEqual([]);
  first.tell("open");
  await first.until((s) => s.open === "");
  await until(() => on.opened().length === 1, 20_000);
  expect(on.opened()[0]).toBe(`${app}${SHELL.home}`);
  expect(logged()).toBe(moved + 1);
  const wslPid = runtimePid(wslApp);
  first.tell("quit");
  expect(await first.ended).toBe(0);
  expect(alive(wslPid)).toBe(false);
  await expect(fetch(`${app}/env`)).rejects.toThrow();

  // At login, where it was left: in WSL, at the same address. Settings' Runs on, as the server in WSL asks the app, moves it
  // back, and opens nothing; the tray's, with no page listening, opens the browser.
  const next = launch(on, "--login");
  expect((await next.until((s) => s.runs !== undefined)).runs?.on).toBe("wsl:Ubuntu");
  await answersInWsl(app);
  await expect.poll(logged).toBe(moved + 2);
  const desktop = (await behind(app)).APP_DESKTOP!;
  await expect.poll(async () => ((await (await fetch(desktop)).json()) as { runs?: { on: string } }).runs?.on).toBe("wsl:Ubuntu");
  next.said.length = 0;
  expect((await fetch(desktop, { method: "POST", body: JSON.stringify({ runOn: "here" }) })).status).toBe(200);
  expect((await next.until((s) => s.runs !== undefined)).runs?.on).toBe("here");
  await answersHere(app);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(on.opened()).toHaveLength(1);
  next.tell("run on wsl:Ubuntu");
  await until(() => on.opened().length === 2, 30_000);
  await answersInWsl(app);
  next.tell("quit");
  expect(await next.ended).toBe(0);
}, 120_000);

it.skipIf(process.platform === "win32")("says the version that runs in WSL, whatever a stale local current.json says; an update in WSL is downloaded and unpacked there while the old server goes on answering, untold to open tabs, a cut-off download leaving it running on WSL's store as it was, and only then hot-swapped, streaming progress to them; a shell restart has WSL's new layers in place, its store still on the version that ran, as it relaunches the replaced tray only after closing the control socket", async () => {
  const on = machine();
  const root = NodePath.dirname(on.home);
  const installDir = NodePath.join(root, "installed shell");
  NodeFS.mkdirSync(NodePath.join(installDir, "resources"), { recursive: true });
  on.script = NodePath.join(installDir, "resources", "launcher.cjs");
  NodeFS.copyFileSync(keyed.launcher, on.script);
  on.tray = NodePath.join(installDir, "tray-bin");
  NodeFS.writeFileSync(on.tray, "#!/bin/sh\necho old\n", { mode: 0o755 });
  NodeFS.writeFileSync(
    NodePath.join(installDir, "resources", "shell.json"),
    JSON.stringify({ version: "0.5.4", system: "linux-x64", hash: "222222222222" }),
  );

  const feedDir = NodePath.join(root, "feed");
  const wslHome = NodePath.join(root, "wsl-home");
  const wslStore = NodePath.join(wslHome, `.${brand().id}`, "store");
  await linuxFeed(feedDir, keyed.privateKey, { launcher: keyed.launcher, version: "0.5.4" });
  const wsl = standInWsl(root, { distros: ["Ubuntu"], home: wslHome, env: { FAKES_DIR: on.env.FAKES_DIR!, [`${ID}_RUNTIME_PACK`]: on.env[`${ID}_RUNTIME_PACK`]!, SHELL: "/bin/sh" } });
  delete on.env[`${ID}_RUNTIME_PACK`];
  on.env[`${ID}_UPDATES`] = feedDir;
  on.env[`${ID}_WSL`] = wsl.program;

  // Seed stale local store/current.json (0.0.1), with automatic updates off.
  NodeFS.mkdirSync(NodePath.join(on.home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(on.home, "userdata", "tray.json"), JSON.stringify({ startAtLogin: false, runsOn: "wsl:Ubuntu" }));
  NodeFS.writeFileSync(NodePath.join(on.home, "userdata", "update.json"), JSON.stringify({ automatic: false }));
  NodeFS.mkdirSync(NodePath.join(on.home, "store"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(on.home, "store", "current.json"),
    JSON.stringify({ schema: 1, version: "0.0.1", system: "linux-x64", app: "000000000000", shell: "000000000000", node: "000000000000", engine: "000000000000", deps: "000000000000" }),
  );

  const app = launch(on, "--login");
  await app.until((s) => s.tooltip?.endsWith("is running") === true);

  const frontOrigin = `http://127.0.0.1:${(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "runtime", "front.json"), "utf8")) as { port: number }).port}`;
  /** The server in WSL that answers the app's address, by its pid; none while the front answers for it. */
  const answering = async () => ((await (await fetch(`${frontOrigin}/env`)).json()) as { pid?: number }).pid;
  const current = () => (JSON.parse(NodeFS.readFileSync(NodePath.join(wslStore, "current.json"), "utf8")) as { version: string }).version;
  const hashes = (kind: string) => NodeFS.readdirSync(NodePath.join(wslStore, kind)).sort();
  const old = await answering();
  expect(old).toBeGreaterThan(0);
  const page = listenTo(frontOrigin);
  const update = () => page.events.at(-1)?.update;
  await expect.poll(update, { timeout: 10_000 }).toMatchObject({ runs: "0.5.4", automatic: false });
  const toldUpdating = () => page.events.some((e) => e.starting?.step.includes("Updating to 0.5.5"));

  // 0.5.5 changes the app and the engine, whose download is cut off: the old server goes on, on WSL's store as it was.
  const cut = await linuxFeed(feedDir, keyed.privateKey, { launcher: keyed.launcher, version: "0.5.5", appHash: "666666666666", engineHash: "777777777777" });
  NodeFS.truncateSync(NodePath.join(feedDir, cut.manifest.systems["linux-x64"]!.engine.file), 16);
  await askUpdate(frontOrigin, { do: "install" });
  await expect.poll(update, { timeout: 20_000 }).toMatchObject({ runs: "0.5.4", version: "0.5.5", ready: false, failed: expect.any(String) });
  expect(await answering()).toBe(old);
  expect(current()).toBe("0.5.4");
  expect([hashes("app"), hashes("engine"), hashes("native")]).toEqual([["111111111111"], ["444444444444"], ["444444444444-555555555555"]]);

  // Asked again, whole: while its layers unpack in WSL, the old server answers and no tab is told it updates; then it is
  // hot-swapped, the tabs told each step, onto WSL's store switched to it, the hashes before pruned.
  await linuxFeed(feedDir, keyed.privateKey, { launcher: keyed.launcher, version: "0.5.5", appHash: "666666666666", engineHash: "777777777777" });
  const held = wsl.hold();
  await askUpdate(frontOrigin, { do: "install" });
  await until(held.reached, 20_000);
  expect(await answering()).toBe(old);
  expect(current()).toBe("0.5.4");
  expect(toldUpdating()).toBe(false);
  held.release();
  await expect.poll(() => [update()?.runs, update()?.version, update()?.doing], { timeout: 30_000 }).toEqual(["0.5.5", undefined, undefined]);
  // The app says its updates on its pages alone.
  expect(app.said.some((s) => JSON.stringify(s).includes("0.5.5") && !s.tooltip?.includes("updating to"))).toBe(false);
  await expect.poll(toldUpdating, { timeout: 10_000 }).toBe(true);
  await expect.poll(() => page.events.some((e) => e.ready !== undefined), { timeout: 10_000 }).toBe(true);
  page.close();
  expect(await answering()).not.toBe(old);
  expect(current()).toBe("0.5.5");
  expect([hashes("app"), hashes("engine"), hashes("native")]).toEqual([["666666666666"], ["777777777777"], ["777777777777-555555555555"]]);

  if (process.platform !== "linux") {
    app.tell("quit");
    expect(await app.ended).toBe(0);
    return;
  }

  // Publish shell-changing 0.5.6 update: launcher closes control socket before relaunching the replaced tray binary,
  // WSL's new shell already unpacked there and its store still on 0.5.5, with all 0.5.5 ran on.
  const marker = NodePath.join(root, "restarted.txt");
  const newTray = [
    "#!/bin/sh",
    `if [ -e "${on.control}" ]; then state="socket-still-open"; else state="socket-closed"; fi`,
    `printf '%s|%s\\n' "$state" "$*" > "${marker}"`,
    "",
  ].join("\n");
  await linuxFeed(feedDir, keyed.privateKey, {
    launcher: keyed.launcher,
    version: "0.5.6",
    appHash: "666666666666",
    engineHash: "777777777777",
    shellHash: "999999999999",
    tray: { name: "tray-bin", content: newTray },
  });
  await askUpdate(frontOrigin, { do: "install" });
  await app.until((s) => s.quit === true);
  expect(await app.ended).toBe(0);
  await expect.poll(() => (NodeFS.existsSync(marker) ? NodeFS.readFileSync(marker, "utf8").trim() : ""), { timeout: 15_000 }).toBe("socket-closed|");
  expect(NodeFS.existsSync(NodePath.join(wslStore, "shell", "999999999999", ".ready"))).toBe(true);
  expect(current()).toBe("0.5.5");
  expect(hashes("shell")).toEqual(["222222222222", "999999999999"]);
}, 120_000);

it.skipIf(process.platform === "win32")("takes an app link clicked while an update is swapped in to the app's home, where no page listens to be told, as at a start", async () => {
  const on = machine();
  const root = NodePath.dirname(on.home);
  const installDir = NodePath.join(root, "installed shell");
  NodeFS.mkdirSync(NodePath.join(installDir, "resources"), { recursive: true });
  on.script = NodePath.join(installDir, "resources", "launcher.cjs");
  NodeFS.copyFileSync(keyed.launcher, on.script);
  on.tray = NodePath.join(installDir, "tray-bin");
  NodeFS.writeFileSync(on.tray, "#!/bin/sh\n", { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(installDir, "resources", "shell.json"), JSON.stringify({ version: "0.5.4", system: "linux-x64", hash: "222222222222" }));
  const feedDir = NodePath.join(root, "feed");
  await linuxFeed(feedDir, keyed.privateKey, { launcher: keyed.launcher, version: "0.5.4" });
  // Every server started in WSL answers 3 s after it is asked, the one swapped in too: time to click the link meanwhile.
  const wsl = standInWsl(root, { distros: ["Ubuntu"], home: NodePath.join(root, "wsl-home"), env: { FAKES_DIR: on.env.FAKES_DIR!, [`${ID}_RUNTIME_PACK`]: on.env[`${ID}_RUNTIME_PACK`]!, SHELL: "/bin/sh", HEALTH_DELAY_MS: "3000" } });
  delete on.env[`${ID}_RUNTIME_PACK`];
  on.env[`${ID}_UPDATES`] = feedDir;
  on.env[`${ID}_WSL`] = wsl.program;
  NodeFS.mkdirSync(NodePath.join(on.home, "userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(on.home, "userdata", "tray.json"), JSON.stringify({ startAtLogin: false, runsOn: "wsl:Ubuntu" }));
  NodeFS.writeFileSync(NodePath.join(on.home, "userdata", "update.json"), JSON.stringify({ automatic: false }));

  const app = launch(on, "--login");
  await app.until((s) => s.tooltip?.endsWith("is running") === true, 30_000);
  const front = `http://127.0.0.1:${(JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "runtime", "front.json"), "utf8")) as { port: number }).port}`;
  await linuxFeed(feedDir, keyed.privateKey, { launcher: keyed.launcher, version: "0.5.5", appHash: "666666666666", engineHash: "777777777777" });
  await askUpdate(front, { do: "install" });
  // The swap under way, the app's address answering that it updates; no page listens.
  await expect.poll(async () => decodeURIComponent((await fetch(`${front}/env`)).headers.get(UPDATING_HEADER) ?? ""), { timeout: 30_000 }).toBe("Updating to 0.5.5");
  app.tell(`open link ${LINK}`);
  await until(() => on.opened().length === 1);
  expect(on.opened()[0]).toBe(`${front}${LINKED}`);
  // Once the server swapped in answers, the window goes on to the home with the link.
  await until(() => on.opened().length === 2, 30_000);
  expect(on.opened()[1]).toBe(`${front}${LINKED}`);
  app.tell("quit");
  expect(await app.ended).toBe(0);
}, 90_000);

it.skipIf(process.platform === "win32")("loads <home>/.env on startup before front validates Host headers at the app's door, while letting pre-existing env vars win", async () => {
  const askHost = (port: number, host: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = NodeHttp.request({ host: "127.0.0.1", port, method: "GET", path: SHELL.doors[0].path, headers: { host }, agent: false }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });

  const on = machine();
  delete on.env.APP_HOSTS;
  NodeFS.mkdirSync(on.home, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(on.home, ".env"), "APP_HOSTS=.ts.net\n", "utf8");

  const app = launch(on, "--login");
  await app.until((s) => s.tooltip?.endsWith("is running") === true);
  const port = (JSON.parse(NodeFS.readFileSync(NodePath.join(on.home, "runtime", "front.json"), "utf8")) as { port: number }).port;

  expect(await askHost(port, "mybox.ts.net")).toEqual({ status: 200, body: JSON.stringify({ door: true }) });
  expect((await askHost(port, "evil.example")).status).toBe(421);
  app.tell("quit");
  expect(await app.ended).toBe(0);

  // An already-set APP_HOSTS in the environment wins over <home>/.env.
  const on2 = machine();
  on2.env.APP_HOSTS = "override.internal";
  NodeFS.mkdirSync(on2.home, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(on2.home, ".env"), "APP_HOSTS=.ts.net\n", "utf8");

  const app2 = launch(on2, "--login");
  await app2.until((s) => s.tooltip?.endsWith("is running") === true);
  const port2 = (JSON.parse(NodeFS.readFileSync(NodePath.join(on2.home, "runtime", "front.json"), "utf8")) as { port: number }).port;

  expect((await askHost(port2, "override.internal")).status).toBe(200);
  expect((await askHost(port2, "mybox.ts.net")).status).toBe(421);
  app2.tell("quit");
  expect(await app2.ended).toBe(0);
}, 60_000);

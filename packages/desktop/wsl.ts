import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import type { BackendStart } from "./backend.ts";
import { downloadArtifact, readManifest } from "./feed.ts";
import { envValue, homeFolder } from "./home.ts";
import type { Artifact, InstalledState, ReleaseManifest } from "./manifest.ts";
import type { PackProgress, Runtime, RuntimeStatus } from "./runtime.ts";
import type { TelemetryAsked } from "./telemetry.ts";
import { compareVersions } from "./version.ts";

/**
 * Runs the Linux server inside a WSL 2 distribution while the tray, Start at
 * login, and browser stay on Windows.
 *
 * Reads the same Ed25519-signed `manifest.json` (`linux-x64` + `app`), checks
 * which content-addressed layers are missing in WSL's `~/.<id>/store/`,
 * downloads and streams only the missing `.tar.gz` archives into WSL,
 * assembles the zero-copy hardlinked `native/` root there, and launches
 * Linux's `launcher.cjs --backend` over `wsl.exe --exec`. An update's layers
 * are fetched so beside the server that runs (`prepareWsl`), into folders of
 * their own hashes; only a start switches `current.json` to them and prunes
 * the hashes before, once no server there uses them.
 */

export function wslProgram(env: Readonly<Record<string, string | undefined>>, platform: string): string | undefined {
  const named = envValue(env, "WSL");
  if (named) return named;
  if (platform !== "win32") return undefined;
  return NodePath.join(env.SystemRoot ?? env.windir ?? "C:\\Windows", "System32", "wsl.exe");
}

function run(program: string, args: readonly string[], ms: number, input?: Buffer): Promise<{ code: number | null; out: Buffer } | null> {
  return new Promise((resolve) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(program, args, { stdio: [input ? "pipe" : "ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      return resolve(null);
    }
    const out: Buffer[] = [];
    child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
    const timer = setTimeout(() => (child.kill(), resolve(null)), ms);
    child.once("error", () => (clearTimeout(timer), resolve(null)));
    child.once("close", (code) => (clearTimeout(timer), resolve({ code, out: Buffer.concat(out) })));
    if (input) {
      child.stdin!.on("error", () => {});
      child.stdin!.end(input);
    }
  });
}

const WSL_TRIES = 3;
const WSL_RETRY_MS = 1_000;

function wslFailed(said: { code: number | null; out: Buffer } | null): boolean {
  if (!said || said.code === null) return true;
  if (said.code === 4294967295 || said.code === -1 || said.code === 255) return true;
  return said.code !== 0 && /\bWsl\/\w|Error code:/.test(text(said.out));
}

async function runWsl(program: string, args: readonly string[], ms: number, input?: Buffer) {
  for (let tried = 1; ; tried += 1) {
    const said = await run(program, args, ms, input);
    if (!wslFailed(said) || tried >= WSL_TRIES) return said;
    await new Promise((resolve) => setTimeout(resolve, WSL_RETRY_MS * tried));
  }
}

const text = (out: Buffer) => (out.includes(0) ? out.toString("utf16le") : out.toString("utf8")).replace(/^\uFEFF/, "");

export async function distros(program: string): Promise<string[]> {
  const said = await runWsl(program, ["-l", "-v"], 20_000);
  if (!said || said.code !== 0) return [];
  return text(said.out)
    .split(/\r?\n/)
    .slice(1)
    .flatMap((line) => {
      const row = /^\s*(\*)?\s*(\S+)\s.*\s(\d+)\s*$/.exec(line);
      return row && row[3] === "2" && !/^docker-desktop/i.test(row[2]!) ? [{ name: row[2]!, first: row[1] === "*" }] : [];
    })
    .sort((a, b) => Number(b.first) - Number(a.first))
    .map((row) => row.name);
}

async function inWsl(program: string, distro: string, args: readonly string[], ms = 60_000, input?: Buffer) {
  const said = await runWsl(program, ["-d", distro, "--exec", ...args], ms, input);
  return said && { code: said.code, out: said.out.toString("utf8").trim() };
}

/** Stream a verified `.tar.gz` archive from Windows into WSL and extract it atomically into `dest`, retrying transient WSL errors. */
async function extractTarInWsl(program: string, distro: string, archive: string, dest: string): Promise<boolean> {
  const once = () =>
    new Promise<number | null>((resolve) => {
      // A cut-off unpack leaves no half folder behind for each try to add to.
      const script = 'partial="$1.$$.partial"; rm -rf "$partial"; mkdir -p "$partial" && tar -xzf - -C "$partial" && touch "$partial/.ready" && rm -rf "$1" && mv "$partial" "$1" || { rm -rf "$partial"; exit 1; }';
      const child = NodeChildProcess.spawn(program, ["-d", distro, "--exec", "sh", "-c", script, "sh", dest], {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      });
      child.once("error", () => resolve(null));
      child.once("close", (code) => resolve(code));
      child.stdin!.on("error", () => {});
      NodeFS.createReadStream(archive)
        .on("error", () => child.kill())
        .pipe(child.stdin!);
    });
  for (let tried = 1; ; tried += 1) {
    const code = await once();
    if (code === 0) return true;
    const transient = code === null || code === 4294967295 || code === -1 || code === 255;
    if (!transient || tried >= WSL_TRIES) return false;
    await new Promise((resolve) => setTimeout(resolve, WSL_RETRY_MS * tried));
  }
}

interface LinuxApp {
  readonly node: string;
  readonly script: string;
  readonly version: string;
  readonly state: InstalledState;
}

interface LinuxAppInput {
  readonly program: string;
  readonly distro: string;
  readonly feed: string;
  readonly runtimeDir: string;
  readonly log: (line: string) => void;
  readonly progress?: (progress: PackProgress) => void;
  readonly setUpBefore?: (was: boolean) => void;
}

/** A release fetched into WSL's store: the app it starts and the store it is in. */
interface Fetched {
  readonly app: LinuxApp;
  readonly store: string;
  /** Nothing was missing and `current.json` names it: the store runs it as it is. */
  readonly upToDate: boolean;
}

/**
 * Fetches into WSL's store what `given` (else the feed's release) needs that
 * is missing: each layer downloaded, verified and unpacked into a folder of
 * its own hash, and its native root assembled. Nothing the version that runs
 * there uses is touched, and `current.json` still names it.
 */
async function fetchWslApp(input: LinuxAppInput, given?: ReleaseManifest): Promise<Fetched> {
  const said = await inWsl(input.program, input.distro, ["env"]);
  const env: Record<string, string> = {};
  for (const line of (said?.out ?? "").split("\n")) {
    const named = /^([A-Za-z_]\w*)=(.*)$/.exec(line);
    if (named) env[named[1]!] = named[2]!;
  }
  if (!said || said.code !== 0 || !env.HOME?.startsWith("/")) throw new Error(`WSL (${input.distro}) did not answer`);

  const manifest = given ?? (await readManifest(input.feed)).manifest;
  const linux = manifest.systems["linux-x64"];
  if (!linux) throw new Error(`release ${manifest.version} has no linux-x64 build for WSL`);

  const wslHome = homeFolder(env, "posix");
  const store = `${wslHome}/store`;
  const layers: Array<{ kind: "shell" | "node" | "deps" | "engine" | "app"; artifact: Artifact; dir: string }> = [
    { kind: "shell", artifact: linux.shell, dir: `${store}/shell/${linux.shell.hash}` },
    { kind: "node", artifact: linux.node, dir: `${store}/node/${linux.node.hash}` },
    { kind: "deps", artifact: linux.deps, dir: `${store}/deps/${linux.deps.hash}` },
    { kind: "engine", artifact: linux.engine, dir: `${store}/engine/${linux.engine.hash}` },
    { kind: "app", artifact: manifest.app, dir: `${store}/app/${manifest.app.hash}` },
  ];
  const nativeDir = `${store}/native/${linux.engine.hash}-${linux.deps.hash}`;
  const stateFile = `${store}/current.json`;

  const probeScript = [
    'state="$1"; shift',
    'for p in "$@"; do if [ -f "$p/.ready" ]; then echo "1"; else echo "0"; fi; done',
    'if [ -f "$state" ]; then cat "$state"; fi',
  ].join("\n");
  const probe = await inWsl(input.program, input.distro, ["sh", "-c", probeScript, "sh", stateFile, ...layers.map((l) => l.dir), nativeDir]);
  if (!probe || probe.code !== 0) throw new Error(`WSL (${input.distro}) did not answer store check`);
  const probeLines = probe.out.split("\n");
  const missing = layers.filter((_, i) => probeLines[i] !== "1");
  const nativeReady = probeLines[layers.length] === "1";
  const currentJson = probeLines.slice(layers.length + 1).join("\n");
  let current: Partial<InstalledState> | undefined;
  try {
    current = currentJson.trim() ? (JSON.parse(currentJson) as Partial<InstalledState>) : undefined;
  } catch {
    current = undefined;
  }
  // Tell the caller before any download progress fires so update downloads are not announced as a first-time setup.
  input.setUpBefore?.(current !== undefined);
  if (current?.version && envValue(process.env, "ALLOW_DOWNGRADE") !== "1" && compareVersions(manifest.version, current.version) < 0) {
    throw new Error(`refusing to downgrade WSL from ${current.version} to ${manifest.version}`);
  }
  const stateUpToDate =
    current?.version === manifest.version &&
    current.app === manifest.app.hash &&
    current.shell === linux.shell.hash &&
    current.node === linux.node.hash &&
    current.engine === linux.engine.hash &&
    current.deps === linux.deps.hash;

  const state: InstalledState = {
    schema: 1,
    version: manifest.version,
    system: "linux-x64",
    app: manifest.app.hash,
    shell: linux.shell.hash,
    node: linux.node.hash,
    engine: linux.engine.hash,
    deps: linux.deps.hash,
  };
  const app: LinuxApp = {
    node: `${store}/node/${linux.node.hash}/node/bin/node`,
    script: `${store}/shell/${linux.shell.hash}/resources/launcher.cjs`,
    version: manifest.version,
    state,
  };
  if (missing.length === 0 && nativeReady) return { app, store, upToDate: stateUpToDate };

  const staging = NodePath.join(input.runtimeDir, "wsl");
  NodeFS.mkdirSync(staging, { recursive: true });
  const totalBytes = missing.reduce((sum, item) => sum + item.artifact.size, 0);
  if (missing.length > 0) {
    input.log(`downloading ${missing.length} WSL layer(s) for ${manifest.version} (${Math.round(totalBytes / 1e6)} MB): ${missing.map((m) => m.kind).join(", ")}`);
  }

  let doneBytes = 0;
  for (let i = 0; i < missing.length; i++) {
    const item = missing[i]!;
    const archive = NodePath.join(staging, `${item.kind}-${item.artifact.hash}.tar.gz`);
    try {
      await downloadArtifact(input.feed, item.artifact, archive, (received) => {
        input.progress?.({ phase: "downloading", version: manifest.version, received: doneBytes + received, total: totalBytes });
      });
      doneBytes += item.artifact.size;
      input.progress?.({ phase: "unpacking", version: manifest.version, received: i, total: missing.length });
      if (!(await extractTarInWsl(input.program, input.distro, archive, item.dir))) {
        throw new Error(`failed to extract WSL ${item.kind} layer into ${input.distro}`);
      }
    } finally {
      NodeFS.rmSync(archive, { force: true });
    }
  }
  if (missing.length > 0) {
    input.progress?.({ phase: "unpacking", version: manifest.version, received: missing.length, total: missing.length });
  }

  if (!nativeReady) {
    // The zero-copy native root of this engine and deps, a folder of its own beside the one running.
    const assembleScript = `
set -e
DEPS="$1"
ENGINE="$2"
NATIVE="$3"
partial="$NATIVE.$$.partial"
trap 'rm -rf "$partial"' EXIT
rm -rf "$partial"
mkdir -p "$partial"
if cp -alf "$DEPS/." "$partial/" 2>/dev/null; then
  cp -alf "$ENGINE/." "$partial/"
else
  cp -Rf "$DEPS/." "$partial/"
  cp -Rf "$ENGINE/." "$partial/"
fi
rm -f "$partial/.ready"
touch "$partial/.ready"
rm -rf "$NATIVE"
mv "$partial" "$NATIVE"
`;
    const assembled = await inWsl(input.program, input.distro, ["sh", "-c", assembleScript, "sh", `${store}/deps/${linux.deps.hash}`, `${store}/engine/${linux.engine.hash}`, nativeDir], 5 * 60_000);
    if (!assembled || assembled.code !== 0) throw new Error(`failed to assemble the WSL native root in ${input.distro}`);
  }
  input.log(`WSL layers for ${manifest.version} ready in ${input.distro}`);
  return { app, store, upToDate: false };
}

/**
 * Switches WSL's store to a fetched release, once no server there runs on
 * the one before: `active-node` and `current.json` written, and every other
 * hash pruned.
 */
async function switchWslApp(input: LinuxAppInput, { app, store }: Fetched): Promise<void> {
  const { state } = app;
  const switchScript = `
set -e
STORE="$1"
NODEBIN="$2"
printf '%s\\n' "$NODEBIN" > "$STORE/active-node"
cat > "$STORE/current.json.tmp"
mv "$STORE/current.json.tmp" "$STORE/current.json"
prune() { [ -d "$1" ] || return 0; for d in "$1"/*; do [ -e "$d" ] || continue; [ "$(basename "$d")" = "$2" ] || rm -rf "$d"; done; }
prune "$STORE/shell" "${state.shell}"
prune "$STORE/node" "${state.node}"
prune "$STORE/deps" "${state.deps}"
prune "$STORE/engine" "${state.engine}"
prune "$STORE/app" "${state.app}"
prune "$STORE/native" "${state.engine}-${state.deps}"
`;
  const switched = await inWsl(
    input.program,
    input.distro,
    ["sh", "-c", switchScript, "sh", store, app.node],
    5 * 60_000,
    Buffer.from(`${JSON.stringify(state)}\n`, "utf8"),
  );
  if (!switched || switched.code !== 0) throw new Error(`failed to switch the WSL store in ${input.distro}`);
  input.log(`WSL store switched to ${app.version} in ${input.distro}`);
}

/** The release to start in WSL (`given`, else the feed's): fetched where it is missing, then switched to. */
async function ensureWslApp(input: LinuxAppInput, given?: ReleaseManifest): Promise<LinuxApp> {
  const fetched = await fetchWslApp(input, given);
  if (!fetched.upToDate) await switchWslApp(input, fetched);
  return fetched.app;
}

/**
 * Fetches an update's layers into WSL's store while the server there goes on
 * running on the version before, which keeps everything it uses: the next
 * start (`startWsl` given the same manifest) only switches to them.
 */
export async function prepareWsl(input: LinuxAppInput, manifest: ReleaseManifest): Promise<void> {
  await fetchWslApp(input, manifest);
}

function notStarted(distro: string, said: string, code: number | null): string {
  const lib = /error while loading shared libraries: ([^:\s]+)/.exec(said)?.[1];
  if (lib) {
    const [, base, major] = /^(.+)\.so\.(\d+)/.exec(lib) ?? [];
    return `WSL (${distro}) lacks ${lib}, which the app needs there${base ? `: install it in WSL (sudo apt install ${base}${major})` : ""}`;
  }
  return `the server did not start in WSL (${distro})${said ? `: ${said}` : ` (it ended with ${code})`}`;
}

interface Said {
  readonly status?: RuntimeStatus;
  readonly setUpBefore?: boolean;
  readonly ready?: { readonly origin: string };
  readonly notify?: { readonly title: string; readonly body: string };
  readonly runOn?: string;
  readonly reports?: boolean;
  readonly telemetry?: TelemetryAsked;
}

export interface WslInput extends Omit<LinuxAppInput, "progress" | "setUpBefore"> {
  readonly start: BackendStart;
  readonly notify: (title: string, body: string) => void;
  readonly runOn: (on: string) => void;
  readonly reports: (on: boolean) => void;
  readonly telemetry: (asked: TelemetryAsked) => void;
  readonly reachMs?: number;
  /** The release to start, an update's that `prepareWsl` fetched; else the feed's. */
  readonly manifest?: ReleaseManifest;
}

export interface WslRuntime extends Runtime {
  readonly desktop: (about: unknown) => void;
  readonly ended: () => boolean;
  readonly installed: () => InstalledState | undefined;
}

export function startWsl(input: WslInput): WslRuntime {
  let status: RuntimeStatus = { phase: "preparing" };
  let setUpBefore = false;
  let installed: InstalledState | undefined;
  let child: NodeChildProcess.ChildProcess | undefined;
  let stopped = false;
  let ended = false;
  let origin: string | undefined;
  let lastAbout = "";
  let endedNow = () => {};
  const exited = new Promise<void>((resolve) => (endedNow = resolve));
  const tell = (line: string) => {
    if (child?.stdin?.writable) child.stdin.write(`${line}\n`);
  };
  const reached = async (at: string): Promise<string> => {
    for (const deadline = Date.now() + (input.reachMs ?? 15_000); ; ) {
      const answered = await fetch(at, { method: "HEAD", signal: AbortSignal.timeout(3_000) }).then(
        () => true,
        () => false,
      );
      if (answered) return at;
      if (Date.now() > deadline || stopped) throw new Error(`Windows does not reach the server in WSL (${at}): WSL's localhost forwarding may be off (localhostForwarding in .wslconfig)`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  const started = (async (): Promise<string> => {
    const app = await ensureWslApp(
      { ...input, progress: (progress) => (status = progress), setUpBefore: (was) => (setUpBefore = was) },
      input.manifest,
    );
    installed = app.state;
    if (stopped) throw new Error("stopped");
    input.log(`starting the server in WSL (${input.distro}), version ${app.version}`);
    const spawned = NodeChildProcess.spawn(input.program, ["-d", input.distro, "--cd", "~", "--exec", app.node, app.script, "--backend"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child = spawned;
    spawned.stdin.on("error", () => {});
    let said = "";
    NodeReadline.createInterface({ input: spawned.stderr }).on("line", (line) => {
      said = line;
      input.log(`wsl: ${line}`);
    });
    let answered = false;
    const ready = new Promise<string>((resolve, reject) => {
      spawned.once("exit", (code) => {
        input.log(`the server in WSL (${input.distro}) ended (${code})`);
        const why = answered ? `WSL (${input.distro}) stopped` : notStarted(input.distro, said, code);
        if (!stopped) {
          ended = answered;
          origin = undefined;
          status = { phase: "failed", error: why };
        }
        endedNow();
        reject(new Error(why));
      });
      spawned.once("error", (error) => reject(error));
      NodeReadline.createInterface({ input: spawned.stdout }).on("line", (line) => {
        let parsed: Said;
        try {
          parsed = JSON.parse(line) as Said;
        } catch {
          return input.log(`wsl said: ${line.slice(0, 200)}`);
        }
        if (parsed.status) status = parsed.status;
        if (parsed.setUpBefore !== undefined) setUpBefore = parsed.setUpBefore;
        if (parsed.notify) input.notify(parsed.notify.title, parsed.notify.body);
        if (parsed.runOn) input.runOn(parsed.runOn);
        if (typeof parsed.reports === "boolean") input.reports(parsed.reports);
        if (parsed.telemetry) input.telemetry(parsed.telemetry);
        if (parsed.ready) {
          answered = true;
          resolve(parsed.ready.origin);
        }
      });
    });
    tell(`start ${JSON.stringify(input.start)}`);
    if (lastAbout) tell(`desktop ${lastAbout}`);
    return (origin = await reached(await ready));
  })();
  started.catch((error: unknown) => {
    if (stopped) return;
    const why = error instanceof Error ? error.message : String(error);
    if (!ended) status = { phase: "failed", error: why };
    input.log(`not started in WSL (${input.distro}): ${why}`);
  });

  return {
    // The server says it is ready before Windows reaches it, and it runs for the person only then.
    status: () => (status.phase === "ready" && !origin ? { phase: "starting", version: status.version } : status),
    ready: async () => {
      await started;
      if (!origin) throw new Error(ended ? `WSL (${input.distro}) stopped` : "the server in WSL did not start");
      return origin;
    },
    get setUpBefore() {
      return setUpBefore;
    },
    stop: async () => {
      stopped = true;
      if (!child || child.exitCode !== null) return;
      tell("quit");
      const timer = setTimeout(() => child?.kill(), 20_000);
      await exited;
      clearTimeout(timer);
    },
    desktop: (about) => {
      const now = JSON.stringify(about);
      if (now === lastAbout) return;
      lastAbout = now;
      tell(`desktop ${now}`);
    },
    ended: () => ended,
    installed: () => installed,
  };
}

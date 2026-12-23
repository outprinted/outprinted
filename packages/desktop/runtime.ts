import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { type RuntimeJson, parseRuntimeJson } from "./contract.ts";
import { readManifest } from "./feed.ts";
import { envValue, readJson, runtimePaths, writeJson } from "./home.ts";
import { currentSystem } from "./manifest.ts";
import { type Missed, type Sidecar, freePort, startSidecar, stopLeftover } from "./sidecar.ts";
import { packFromStore, pruneStore, readInstalled, syncLayers, writeInstalled } from "./store.ts";
import { type TelemetryAsked, telemetryAsked } from "./telemetry.ts";
import { compareVersions } from "./version.ts";

/**
 * The app's server: started either from an explicit local pack (`<ID>_RUNTIME_PACK`
 * or a sibling `pack/runtime.json`) or from the content-addressed layer store
 * (`<home>/store/`, downloading missing layers from the signed manifest on first boot).
 */

export interface Pack {
  readonly dir: string;
  readonly runtime: RuntimeJson;
}

/** Explicit local pack folder (`<ID>_RUNTIME_PACK`, or a sibling `pack/runtime.json`); undefined when running from the layer store. */
export function packOf(env: Readonly<Record<string, string | undefined>>, script: string): string | undefined {
  const override = envValue(env, "RUNTIME_PACK");
  if (override) return override;
  const beside = NodePath.join(NodePath.dirname(script), "pack");
  return NodeFS.existsSync(NodePath.join(beside, "runtime.json")) ? beside : undefined;
}

function readPack(dir: string): Pack {
  return { dir, runtime: parseRuntimeJson(JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "runtime.json"), "utf8"))) };
}

export interface PackProgress {
  readonly phase: "downloading" | "unpacking";
  readonly version: string;
  readonly received: number;
  readonly total: number | null;
}

export type RuntimeStatus =
  | { readonly phase: "preparing" }
  | PackProgress
  | { readonly phase: "first-start"; readonly version: string; readonly seconds: number; readonly missed?: Missed }
  | { readonly phase: "starting"; readonly version: string; readonly missed?: Missed }
  | { readonly phase: "ready" | "restarting"; readonly version: string }
  | { readonly phase: "failed"; readonly error: string };

/**
 * Whether no one can be using the server: it did not start, or it missed a
 * start's deadline since it last answered. An update is then installed
 * without waiting for the app to be quiet, and looked for often (core.ts),
 * so a release whose server never answers is replaced by the next one.
 */
export const unanswered = (status: RuntimeStatus): boolean =>
  status.phase === "failed" || status.phase === "restarting" || ((status.phase === "first-start" || status.phase === "starting") && status.missed !== undefined);

export interface RuntimeInput {
  readonly home: string;
  /** Explicit local pack folder override; omit to boot from `<home>/store/` (fetching layers from `feed` if needed). */
  readonly pack?: string;
  /** Signed release feed URL used to populate `<home>/store/` on first boot when `pack` is omitted. */
  readonly feed?: string;
  /** Active shell hash recorded when initializing `<home>/store/current.json`. */
  readonly shellHash?: string;
  readonly path: string;
  readonly log: (message: string) => void;
  readonly platform: string;
  readonly port: number;
  readonly address?: string;
  readonly desktop?: () => unknown;
  readonly runOn?: (on: string) => void;
  /** Settings' switch for the reports sent to the people who build the app, turned (reports.ts). */
  readonly reports?: (on: boolean) => void;
  /** What is said of the usage counts (telemetry.ts), kept. */
  readonly telemetry?: (asked: TelemetryAsked) => void;
  /** What the app's server is started with beside the shell's own (app.ts `serverEnv`). */
  readonly serverEnv?: Readonly<Record<string, string>>;
}

export interface Runtime {
  readonly status: () => RuntimeStatus;
  readonly ready: () => Promise<string>;
  readonly setUpBefore: boolean;
  readonly stop: () => Promise<void>;
}

interface Record_ {
  readonly port?: number;
  readonly answered?: string;
}

function readRecord(path: string): Record_ {
  const record = readJson(path);
  return { ...(typeof record.port === "number" ? { port: record.port } : {}), ...(typeof record.answered === "string" ? { answered: record.answered } : {}) };
}

/** Start the runtime in the background; failures are reported in `status()` and logs rather than thrown synchronously. */
export function startRuntime(input: RuntimeInput): Runtime {
  const paths = runtimePaths(input.home);
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  let sidecar: Sidecar | undefined;
  let version = "";
  let preparing: RuntimeStatus = { phase: "preparing" };
  let stopped = false;
  const setUpBefore = readRecord(paths.state).answered !== undefined;
  const secret = NodeCrypto.randomBytes(24).toString("hex");

  const runOn = (on: unknown) => {
    if (typeof on !== "string" || !input.runOn) return undefined;
    setImmediate(() => input.runOn?.(on));
    return { moving: on };
  };

  const secretBytes = Buffer.from(secret);
  const knows = (url: URL) => {
    const key = Buffer.from(url.searchParams.get("key") ?? "");
    return key.length === secretBytes.length && NodeCrypto.timingSafeEqual(key, secretBytes);
  };
  const asked = NodeHttp.createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "malformed request URL" }));
      return;
    }
    const known = knows(url);
    const reply = (answer: unknown) => {
      response.writeHead(answer ? 200 : known ? 405 : 401, { "content-type": "application/json" });
      response.end(JSON.stringify(answer ?? { error: known ? "GET or POST" : "not this app's" }));
    };
    if (!known || url.pathname !== "/desktop") return reply(undefined);
    if (request.method !== "POST") return reply(request.method === "GET" ? (input.desktop?.() ?? {}) : undefined);
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body = (body + chunk).slice(0, 10_000)));
    request.on("end", () => {
      let said: { runOn?: unknown; reports?: unknown; telemetry?: unknown } = {};
      try {
        said = JSON.parse(body) as typeof said;
      } catch {
        // Ignore malformed body.
      }
      if (typeof said.reports === "boolean" && input.reports) {
        input.reports(said.reports);
        return reply({ reports: said.reports });
      }
      const telemetry = telemetryAsked(said.telemetry);
      if (telemetry && input.telemetry) {
        try {
          input.telemetry(telemetry);
        } catch (error) {
          response.writeHead(500, { "content-type": "application/json" });
          return void response.end(JSON.stringify({ error: message(error) }));
        }
        return reply({ telemetry });
      }
      reply(runOn(said.runOn));
    });
  });
  const askedAt = new Promise<string>((resolve, reject) => {
    asked.once("error", reject);
    asked.listen(0, "127.0.0.1", () => {
      const address = asked.address();
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`);
    });
  });

  async function resolvePack(): Promise<Pack> {
    if (input.pack) return readPack(input.pack);
    const installed = readInstalled(input.home);
    if (installed) {
      const cached = packFromStore(input.home, installed, input.platform);
      if (cached) {
        // Reclaim layers kept across a prior restart-update (e.g. old Node binary) once the new process runs.
        pruneStore(input.home, installed);
        return cached;
      }
    }
    if (!input.feed) throw new Error("no local runtime pack and no release feed configured");
    const system = currentSystem(input.platform);
    const { manifest } = await readManifest(input.feed);
    if (installed && compareVersions(manifest.version, installed.version) < 0 && envValue(process.env, "ALLOW_DOWNGRADE") !== "1") {
      throw new Error(`refused downgrade from ${installed.version} to ${manifest.version}`);
    }
    const sys = manifest.systems[system];
    if (!sys) throw new Error(`release ${manifest.version} has no build for ${system}`);
    const { pack } = await syncLayers({
      home: input.home,
      feed: input.feed,
      manifest,
      system,
      platform: input.platform,
      log: input.log,
      progress: (p) => (preparing = p),
    });
    const state = {
      schema: 1 as const,
      version: manifest.version,
      system,
      app: manifest.app.hash,
      shell: input.shellHash ?? installed?.shell ?? sys.shell.hash,
      node: sys.node.hash,
      engine: sys.engine.hash,
      deps: sys.deps.hash,
    };
    writeInstalled(input.home, state, input.platform);
    pruneStore(input.home, state);
    return pack;
  }

  const spawned = (async () => {
    NodeFS.mkdirSync(paths.dir, { recursive: true });
    NodeFS.mkdirSync(paths.documents, { recursive: true });
    if (await stopLeftover(paths.pid, input.platform)) input.log("stopped the runtime a previous start left");
    const pack = await resolvePack();
    if (stopped) return;
    const before = readRecord(paths.state);
    const first = input.port;
    const port = await freePort(first).then((free) => (first && free === first ? free : freePort(before.port)));
    const at = await askedAt;
    if (stopped) return;
    const record = { port, version: pack.runtime.version };
    writeJson(paths.state, { ...record, ...(before.answered ? { answered: before.answered } : {}) });
    version = pack.runtime.version;
    const startTimeoutMs = Number(envValue(process.env, "START_TIMEOUT_MS"));
    const customTimeout = Number.isFinite(startTimeoutMs) && startTimeoutMs > 0 ? startTimeoutMs : undefined;
    sidecar = startSidecar({
      pack,
      port,
      firstStart: before.answered !== version,
      ...(customTimeout ? { healthTimeoutMs: customTimeout, firstStartTimeoutMs: customTimeout } : {}),
      env: {
        ...input.serverEnv,
        PATH: input.path,
        APP_DOCS: paths.documents,
        APP_ENGINE_FOLDER: paths.engine,
        APP_DESKTOP: `${at}/desktop?key=${secret}`,
        APP_ADDRESS: input.address ?? `http://127.0.0.1:${port}`,
      },
      logFile: paths.log,
      pidFile: paths.pid,
      log: input.log,
      platform: input.platform,
    });
    void sidecar.ready().then(() => writeJson(paths.state, { ...record, answered: version }));
  })().catch((error: unknown) => {
    preparing = { phase: "failed", error: message(error) };
    input.log(`runtime not started: ${message(error)}`);
  });

  return {
    status: () => {
      const running = sidecar;
      if (!running) return preparing;
      const state = running.state();
      if (state === "ready") return { phase: "ready", version };
      if (state === "waiting") return { phase: "restarting", version };
      const missed = running.missed();
      if (state === "first-start") return { phase: "first-start", version, seconds: Math.floor((Date.now() - (running.startedAt() ?? Date.now())) / 1000), ...(missed ? { missed } : {}) };
      return { phase: "starting", version, ...(missed ? { missed } : {}) };
    },
    ready: async () => {
      await spawned;
      const running = sidecar;
      if (!running) throw new Error(preparing.phase === "failed" ? preparing.error : "the runtime did not start");
      await running.ready();
      return running.origin;
    },
    setUpBefore,
    stop: async () => {
      stopped = true;
      await sidecar?.stop();
      asked.close();
    },
  };
}

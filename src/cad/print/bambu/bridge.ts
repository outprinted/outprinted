import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BambuBridgeSettings } from "../../../shared/printJob";
import { setup } from "../../../store/setup";
import { DOCS } from "../../../store/store";
import { buildProjectAmsFields } from "./models";
import { FILE_PLATE } from "./preflight";
import { type BambuAccess, bambuAccess, resolveBambuHost } from "./printer";

/**
 * Optional FULU BambuNetwork bridge client implementing FULU's 16-byte
 * little-endian `RBJP` (`0x52424a50`) stdio RPC frame protocol: lets users who
 * install FULU's OrcaSlicer-bambulab host binary print over LAN or Bambu Cloud
 * without enabling Developer Mode, while keeping zero bundled vendor binaries.
 */

const BRIDGE_FRAME_MAGIC = 0x52424a50;
const BRIDGE_HEADER_BYTES = 16;
const MAX_BRIDGE_PAYLOAD = 8 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;

const BRIDGE_FRAME_TYPE = {
  jsonRequest: 1,
  jsonResponse: 2,
  binaryData: 3,
  log: 4,
} as const;

interface BridgeFrame {
  type: number;
  id: number;
  payload: Buffer;
}

/** Encode one 16-byte little-endian `RBJP` RPC frame with a UTF-8 JSON body. */
function encodeBridgeJsonFrame(type: number, id: number, body: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const header = Buffer.alloc(BRIDGE_HEADER_BYTES);
  header.writeUInt32LE(BRIDGE_FRAME_MAGIC, 0);
  header.writeUInt32LE(type >>> 0, 4);
  header.writeUInt32LE(id >>> 0, 8);
  header.writeUInt32LE(payload.length >>> 0, 12);
  return Buffer.concat([header, payload]);
}

/** Incremental parser for FULU's 16-byte little-endian `RBJP` binary-framed stdout stream. */
class BridgeFrameDecoder {
  private buf = Buffer.alloc(0);

  push(chunk: Buffer): BridgeFrame[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const frames: BridgeFrame[] = [];
    while (this.buf.length >= BRIDGE_HEADER_BYTES) {
      const magic = this.buf.readUInt32LE(0);
      if (magic !== BRIDGE_FRAME_MAGIC) {
        throw new Error(`Invalid FULU bridge frame magic (0x${magic.toString(16)})`);
      }
      const type = this.buf.readUInt32LE(4);
      const id = this.buf.readUInt32LE(8);
      const size = this.buf.readUInt32LE(12);
      if (size > MAX_BRIDGE_PAYLOAD) {
        throw new Error(`FULU bridge frame exceeded max payload (${size} bytes)`);
      }
      if (this.buf.length < BRIDGE_HEADER_BYTES + size) break;
      const payload = Buffer.from(this.buf.subarray(BRIDGE_HEADER_BYTES, BRIDGE_HEADER_BYTES + size));
      this.buf = this.buf.subarray(BRIDGE_HEADER_BYTES + size);
      frames.push({ type, id, payload });
    }
    return frames;
  }
}

export interface BambuBridgeStatus {
  configured: boolean;
  available: boolean;
  command?: string;
  pluginDir?: string;
  mode: "lan" | "cloud";
  reason?: string;
}

/** Split a configured command line into executable + arguments (supporting quoted paths). */
export function parseCommandTokens(raw: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/** Check whether a FULU BambuNetwork bridge executable is configured in Setup and reachable on disk. */
export function bambuBridgeStatus(override?: BambuBridgeSettings): BambuBridgeStatus {
  const cfg = override ?? setup().bambuBridge;
  const mode = cfg?.mode === "cloud" ? "cloud" : "lan";
  if (!cfg?.command?.trim()) {
    return { configured: false, available: false, mode, reason: "No FULU BambuNetwork bridge host is configured." };
  }
  const tokens = parseCommandTokens(cfg.command.trim());
  const bin = tokens[0] ?? "";
  if (!bin) {
    return { configured: false, available: false, mode, reason: "Configured bridge command is empty." };
  }
  const isPath = bin.includes("/") || bin.includes("\\");
  const available = !isPath || existsSync(bin);
  return {
    configured: true,
    available,
    command: cfg.command.trim(),
    ...(cfg.pluginDir ? { pluginDir: cfg.pluginDir } : {}),
    mode,
    ...(!available ? { reason: `Configured bridge host was not found at ${bin}.` } : {}),
  };
}

/** Stateful RPC session over stdio to a single FULU BambuNetwork host subprocess. */
class BambuBridgeClient {
  private readonly config: BambuBridgeSettings;
  private child: ChildProcess | null = null;
  private decoder = new BridgeFrameDecoder();
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private stderrTail = "";

  constructor(config: BambuBridgeSettings) {
    this.config = config;
  }

  start(): void {
    if (this.child) return;
    const tokens = parseCommandTokens(this.config.command.trim());
    if (!tokens.length) throw new Error("FULU bridge command is empty.");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.config.pluginDir ? { BAMBU_PLUGIN_DIR: this.config.pluginDir, PJARCZAK_BAMBU_PLUGIN_DIR: this.config.pluginDir } : {}),
    };

    // FULU's v1.0.0 Linux host binary requires a real pipe on stdout rather than a socketpair when spawned directly.
    const needsCatPipe = process.platform === "linux" && /bambu_linux_host/i.test(tokens[0]!);
    const child = needsCatPipe
      ? spawn("/bin/sh", ["-c", 'exec "$@" | cat', "_", ...tokens], { stdio: ["pipe", "pipe", "pipe"], env })
      : spawn(tokens[0]!, tokens.slice(1), { stdio: ["pipe", "pipe", "pipe"], env });

    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      try {
        for (const frame of this.decoder.push(chunk)) {
          if (frame.type !== BRIDGE_FRAME_TYPE.jsonResponse) continue;
          const waiter = this.pending.get(frame.id);
          if (!waiter) continue;
          this.pending.delete(frame.id);
          clearTimeout(waiter.timer);
          try {
            const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
            waiter.resolve(parsed);
          } catch (err) {
            waiter.reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      } catch (err) {
        this.failAll(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderrTail.length < 2048) this.stderrTail += chunk.toString("utf8");
    });
    child.once("error", (err) => this.failAll(err));
    child.once("exit", (code, sig) => {
      const detail = this.stderrTail.trim();
      this.failAll(new Error(`FULU bridge exited (${code ?? sig ?? "closed"})${detail ? `: ${detail}` : ""}`));
      this.child = null;
    });
  }

  private failAll(err: Error) {
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  call(method: string, payload: Record<string, unknown> = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (!this.child?.stdin?.writable) this.start();
    const id = this.nextId++;
    const frame = encodeBridgeJsonFrame(BRIDGE_FRAME_TYPE.jsonRequest, id, { method, payload });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`FULU bridge RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(frame, (err) => {
        if (!err) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  close(): void {
    if (!this.child) return;
    const c = this.child;
    this.child = null;
    this.failAll(new Error("FULU bridge closed."));
    try {
      c.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }
    if (!c.killed) c.kill("SIGTERM");
  }
}

/** Verify the configured FULU bridge host starts and responds to `bambu_network_get_version`. */
export async function probeBambuBridge(override?: BambuBridgeSettings): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
  const status = bambuBridgeStatus(override);
  if (!status.configured || !status.available || !status.command) {
    return { ok: false, error: status.reason ?? "FULU BambuNetwork bridge is not configured." };
  }
  const client = new BambuBridgeClient({
    command: status.command,
    ...(status.pluginDir ? { pluginDir: status.pluginDir } : {}),
    mode: status.mode,
  });
  try {
    const res = await client.call("bambu_network_get_version", {}, 10_000);
    if (res.ok === false) return { ok: false, error: String(res.error ?? "Bridge version probe failed.") };
    const version = String(res.version ?? (res.payload as { version?: unknown } | undefined)?.version ?? "ok");
    return { ok: true, version };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    client.close();
  }
}

export interface BridgePrintOptions {
  bytes: Uint8Array;
  name: string;
  /** Which of the print's plates it is, from 1, which names the staged file. */
  plate: number;
  amsMapping: number[];
  bedLeveling?: boolean;
  timelapse?: boolean;
  printerTarget?: string;
  bridgeOverride?: BambuBridgeSettings;
  accessOverride?: BambuAccess;
}

/** Dispatch a sliced `.gcode.3mf` through the user's configured FULU BambuNetwork bridge. */
export async function sendViaBambuBridge(
  opts: BridgePrintOptions,
): Promise<{ ok: true; mode: "lan" | "cloud"; jobPath: string } | { ok: false; error: string }> {
  const status = bambuBridgeStatus(opts.bridgeOverride);
  if (!status.configured || !status.available || !status.command) {
    return { ok: false, error: status.reason ?? "FULU BambuNetwork bridge is not configured." };
  }
  const access = opts.accessOverride ?? bambuAccess(opts.printerTarget);
  if ("unavailable" in access) return { ok: false, error: access.unavailable };

  const host = status.mode === "lan" ? await resolveBambuHost(access) : access.host;
  if (status.mode === "lan" && !host) {
    return { ok: false, error: "Could not locate the printer on your LAN for FULU bridge submission." };
  }

  const stageDir = join(DOCS, "bridge-jobs");
  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(stageDir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX modes.
    }
  }
  if (lstatSync(stageDir).isSymbolicLink()) return { ok: false, error: "refused symlinked bridge staging directory" };
  const safeName = opts.name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48) || "part";
  const jobPath = join(stageDir, `${safeName}_p${opts.plate}_${Date.now()}.gcode.3mf`);
  if (lstatSync(jobPath, { throwIfNoEntry: false })?.isSymbolicLink()) return { ok: false, error: "refused symlinked staged print file" };
  writeFileSync(jobPath, opts.bytes, { mode: 0o600 });

  const amsFields = buildProjectAmsFields(access.serial, opts.amsMapping);
  const client = new BambuBridgeClient({
    command: status.command,
    ...(status.pluginDir ? { pluginDir: status.pluginDir } : {}),
    mode: status.mode,
  });

  try {
    const ver = await client.call("bambu_network_get_version", {}, 15_000);
    if (ver.ok === false) return { ok: false, error: String(ver.error ?? "FULU bridge failed handshake.") };

    const created = await client.call("bambu_network_create_agent", {}, 15_000);
    const agentHandle = created.agent_handle ?? (created.payload as { agent_handle?: unknown } | undefined)?.agent_handle ?? 1;

    await client.call("bambu_network_start", { agent_handle: agentHandle }, 15_000);

    const printRes = await client.call(
      "bambu_network_start_print",
      {
        agent_handle: agentHandle,
        mode: status.mode,
        dev_id: access.serial,
        ...(host ? { dev_ip: host } : {}),
        username: "bblp",
        password: access.code,
        use_ssl: true,
        file_path: jobPath,
        project_name: opts.name,
        plate_index: FILE_PLATE,
        bed_leveling: opts.bedLeveling ?? true,
        timelapse: opts.timelapse ?? false,
        ...amsFields,
      },
      90_000,
    );

    const payload = (printRes.payload as Record<string, unknown> | undefined) ?? printRes;
    const rc = typeof payload.result === "number" ? payload.result : typeof printRes.result === "number" ? printRes.result : 0;
    if (printRes.ok === false || payload.ok === false || rc < 0) {
      const msg = String(payload.error ?? printRes.error ?? `FULU bridge print returned error ${rc}`);
      return { ok: false, error: msg };
    }

    return { ok: true, mode: status.mode, jobPath };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    client.close();
  }
}

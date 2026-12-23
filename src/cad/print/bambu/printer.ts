import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { memo, perProcess } from "@platform/shared/process.ts";
import { brand } from "../../../shared/built";
import type { BambuPrinterView, DiscoveredBambuPrinter, PrinterNozzleInfo, PrinterTemps } from "../../../shared/printJob";
import { type SavedBambuPrinter, setup } from "../../../store/setup";
import { printerLanEnabled } from "../inventory/store";
import { BAMBU_FILAMENTS } from "../printers";
import { filamentNames } from "../slice";
import type { AmsUnitType, Loaded, PrinterStateInfo, Spool } from "../spools";
import { decodeHmsList } from "./hms";
import {
  AMS_3H_TRAY_FIRST,
  AMS_3H_UNIT_ID,
  AMS_HT_FIRST_ID,
  bambuModelSpecFromSerial,
  EXTERNAL_TRAY_LEFT,
  EXTERNAL_TRAY_RIGHT,
} from "./models";
import { detectAuthControlRequired, liveNozzlesOf } from "./preflight";
import { closeBambuSessions, getBambuLiveStatus } from "./session";

const execFileAsync = promisify(execFile);

/**
 * Bambu Lab printer discovery, standalone/Bambu-Studio multi-printer registry,
 * and MQTT 3.1.1 over TLS (port 8883) telemetry reader: verifies peer TLS CN
 * against the printer serial before sending the access code, decodes single-
 * and dual-nozzle temps, HMS diagnostics, Authorization Control state, AMS /
 * AMS-HT / AMS-3H / dual external spools, and caches status per printer.
 */

const PORT = 8883;
/** How long a host has to take the connection while the network is searched: a printer on Wi-Fi took 1.8 s. */
const KNOCK_MS = 3000;
/** How long the printer has, once found, to send its status: it took two seconds. */
const REPORT_MS = 10_000;
/** How long an answer is kept. */
const KEEP_MS = 60_000;
/** How long the printer not answering is kept. */
const KEEP_UNAVAILABLE_MS = 10_000;
/** Cap on buffered MQTT bytes per connection so a malformed or hostile peer cannot exhaust memory. */
const MAX_BUFFER = 1024 * 1024;
/** Maximum simultaneous TLS probes during LAN discovery so multi-homed hosts do not exhaust FDs or Wi-Fi routers. */
const LAN_SCAN_CONCURRENCY = 32;

/** The status request message: asks the printer for a complete state snapshot. */
export const PUSHALL = Buffer.from(JSON.stringify({ pushing: { sequence_id: "0", command: "pushall" } }));
const DISCONNECT = Buffer.from([0xe0, 0]);

export const PRINTER_NOT_SET_UP = `No printer is set up here: add your Bambu printer in Inventory or sign in to Bambu Studio so ${brand().name} can reach it over LAN.`;
const NO_CODE = "Bambu Studio's settings hold no printer's access code: connect to the printer in Bambu Studio once, or add its LAN credentials in Inventory.";
const NOT_FOUND = "The printer did not answer on the network: it may be off, or on another network than this machine.";
const REFUSED = "The printer refused the access code: check your LAN access code in Inventory or reopen the printer in Bambu Studio.";
const NO_REPORT = "The printer answered, but sent no status.";

export interface BambuAccess {
  serial: string;
  code: string;
  host?: string;
  id?: string;
  name?: string;
  source?: "saved" | "studio";
}

const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const READY_STATES = new Set(["IDLE", "FINISH", "FAILED"]);
const AMS_TYPE_NAMES: Record<number, AmsUnitType> = {
  1: "ams",
  2: "ams_lite",
  3: "ams_2_pro",
  4: "ams_ht",
  6: "ams_3h",
  7: "ams_b",
};
const AMS_HT_EXIST_BIT_BASE = 16;
const DEFAULT_SPOOL_WEIGHT_G = 1000;

/** Infer a supported Bambu Lab printer model name from its serial prefix, or undefined if unknown. */
export function bambuModelFromSerial(serial: string): string | undefined {
  return bambuModelSpecFromSerial(serial)?.model;
}

/** Verify the physical printer serial matches the chosen slicer profile (e.g. "Bambu Lab H2D 0.4 nozzle"). */
export function bambuProfileMatchesSerial(serial: string, profileName: string): { ok: true; model: string } | { ok: false; error: string } {
  const spec = bambuModelSpecFromSerial(serial);
  if (!spec) {
    return { ok: false, error: `could not identify the Bambu Lab model from serial "${serial.slice(0, 6)}…" — refusing to send G-code to an unverified printer` };
  }
  const profileModel = profileName.replace(/\s+\d+(?:\.\d+)?\s+nozzle$/i, "").trim();
  if (profileModel.toLowerCase() !== spec.model.toLowerCase()) {
    return {
      ok: false,
      error: `printer mismatch: the build is sliced for "${profileName}", but the configured LAN printer is a ${spec.model} — pick ${spec.model} on the Print tab before printing`,
    };
  }
  return { ok: true, model: spec.model };
}

const WSL_SKIP_USERS = new Set(["public", "default", "default user", "all users"]);

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExistingDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Inside WSL, resolve the current Windows user's profile directory under `/mnt/c/Users`
 * (matching exact Windows directory casing when available) without probing other users.
 */
export function wslWindowsUserDir(): { dir: string; winDir: string } | undefined {
  if (process.platform !== "linux" || !(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)) return undefined;
  const usersRoot = "/mnt/c/Users";
  const winUser = (process.env.WINDOWS_USER || process.env.USER || "").trim();
  if (!winUser || /[/\\]|\.\./.test(winUser) || WSL_SKIP_USERS.has(winUser.toLowerCase())) return undefined;
  try {
    const wanted = winUser.toLowerCase();
    const match = readdirSync(usersRoot).find((entry) => entry.toLowerCase() === wanted);
    if (match) {
      const dir = join(usersRoot, match);
      if (isExistingDir(dir)) return { dir, winDir: `C:\\Users\\${match}` };
    }
  } catch {
    // /mnt/c/Users unavailable.
  }
  const direct = join(usersRoot, winUser);
  return isExistingDir(direct) ? { dir: direct, winDir: `C:\\Users\\${winUser}` } : undefined;
}

/** Standard OS locations for `BambuStudio.conf`, honoring `BAMBU_STUDIO` when explicitly set. */
function studioConfigPath(): string | undefined {
  const override = process.env.BAMBU_STUDIO?.trim();
  if (override) return override;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    candidates.push(join(appData, "BambuStudio", "BambuStudio.conf"));
  } else if (process.platform === "darwin") {
    const home = process.env.HOME || homedir();
    candidates.push(join(home, "Library", "Application Support", "BambuStudio", "BambuStudio.conf"));
  } else {
    const home = process.env.HOME || homedir();
    const configHome = process.env.XDG_CONFIG_HOME || join(home, ".config");
    candidates.push(
      join(configHome, "BambuStudio", "BambuStudio.conf"),
      join(home, ".var", "app", "com.bambulab.BambuStudio", "config", "BambuStudio", "BambuStudio.conf"),
    );
    const wslUser = wslWindowsUserDir();
    if (wslUser) {
      candidates.push(join(wslUser.dir, "AppData", "Roaming", "BambuStudio", "BambuStudio.conf"));
    }
  }
  return candidates.find((p) => isExistingFile(p));
}

/** Return the local `BambuStudio.conf` path if it exists on disk without reading its contents. */
export function detectedStudioConfig(): string | undefined {
  const path = studioConfigPath();
  return path && isExistingFile(path) ? path : undefined;
}

function readSavedSetup(): { printers: SavedBambuPrinter[]; active?: string } {
  try {
    const s = setup();
    return { printers: s.bambuPrinters ?? [], active: s.activeBambuPrinter };
  } catch {
    return { printers: [] };
  }
}

/** Read all printers with access codes from `BambuStudio.conf`, putting `user_last_selected_machine` first. */
function readStudioPrinters(): { printers: BambuAccess[]; error?: string } {
  const path = studioConfigPath();
  if (!path) return { printers: [], error: PRINTER_NOT_SET_UP };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { printers: [], error: PRINTER_NOT_SET_UP };
  }
  // JSON, then the line Bambu Studio adds after it: "# MD5 checksum …".
  const end = text.lastIndexOf("\n#");
  let settings: { app?: { user_last_selected_machine?: unknown }; access_code?: Record<string, unknown> };
  try {
    settings = JSON.parse(end >= 0 ? text.slice(0, end) : text);
  } catch {
    return { printers: [], error: NO_CODE };
  }
  const codes = settings.access_code ?? {};
  const last = typeof settings.app?.user_last_selected_machine === "string" ? settings.app.user_last_selected_machine : undefined;
  const entries = Object.entries(codes)
    .filter(([, code]) => typeof code === "string" && code.trim().length > 0)
    .map(([serial, code]): BambuAccess => {
      const model = bambuModelFromSerial(serial);
      return {
        id: serial,
        serial,
        code: (code as string).trim(),
        name: model ? `${model} (${serial.slice(-4)})` : serial,
        source: "studio",
      };
    });
  if (!entries.length) return { printers: [], error: NO_CODE };
  if (last) {
    entries.sort((a, b) => (a.serial === last ? -1 : b.serial === last ? 1 : 0));
  }
  return { printers: entries };
}

/** All configured Bambu printers across standalone saved entries and (when opted in or overridden via BAMBU_STUDIO) `BambuStudio.conf`. */
function allConfiguredAccess(includeStudio = Boolean(process.env.BAMBU_STUDIO?.trim()) || printerLanEnabled()): { printers: BambuAccess[]; active?: string; studioError?: string } {
  const { printers: saved, active } = readSavedSetup();
  const studio = includeStudio ? readStudioPrinters() : { printers: [] };
  const bySerial = new Map<string, BambuAccess>();
  for (const p of saved) {
    bySerial.set(p.serial.toUpperCase(), {
      id: p.id,
      name: p.name,
      serial: p.serial,
      code: p.code,
      ...(p.host ? { host: p.host } : {}),
      source: "saved",
    });
  }
  for (const p of studio.printers) {
    const key = p.serial.toUpperCase();
    if (!bySerial.has(key)) bySerial.set(key, p);
  }
  return { printers: [...bySerial.values()], active, studioError: studio.error };
}

function matchesTarget(p: BambuAccess, target: string): boolean {
  const q = target.trim().toLowerCase();
  if (!q) return false;
  return p.id?.toLowerCase() === q || p.serial.toLowerCase() === q || p.name?.toLowerCase() === q;
}

/** Browser-safe list of configured Bambu printers (standalone saved + Bambu Studio), never exposing access codes. */
export function listConfiguredPrinters(includeStudio = true): BambuPrinterView[] {
  const { printers: saved, active } = readSavedSetup();
  const studio = includeStudio ? readStudioPrinters().printers : [];
  const merged: BambuAccess[] = [];
  const seen = new Set<string>();
  for (const p of saved) {
    const key = p.serial.toUpperCase();
    seen.add(key);
    merged.push({ id: p.id, name: p.name, serial: p.serial, code: p.code, ...(p.host ? { host: p.host } : {}), source: "saved" });
  }
  for (const p of studio) {
    const key = p.serial.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(p);
  }
  const activeMatch = active ? merged.find((p) => matchesTarget(p, active)) : merged[0];
  return merged.map((p) => ({
    id: p.id ?? p.serial,
    name: p.name ?? p.serial,
    serial: p.serial,
    ...(bambuModelFromSerial(p.serial) ? { model: bambuModelFromSerial(p.serial) } : {}),
    ...(p.host ? { host: p.host } : {}),
    source: p.source ?? "studio",
    active: activeMatch?.serial === p.serial,
  }));
}

/** Whether at least one standalone printer is saved in Setup (works without Bambu Studio). */
export function hasSavedBambuPrinters(): boolean {
  return readSavedSetup().printers.length > 0;
}

/** Resolve Bambu LAN access credentials for `target` (id, name, or serial), active saved printer, or Bambu Studio's last printer. */
export function bambuAccess(target?: string): BambuAccess | { unavailable: string } {
  const { printers, active, studioError } = allConfiguredAccess();
  if (target?.trim()) {
    const hit = printers.find((p) => matchesTarget(p, target));
    if (hit) return hit;
    const known = printers.map((p) => `${p.name ?? p.serial} (${p.serial})`).join(", ");
    return { unavailable: known ? `No configured Bambu printer matches "${target}" (configured: ${known}).` : studioError ?? PRINTER_NOT_SET_UP };
  }
  if (active) {
    const chosen = printers.find((p) => matchesTarget(p, active));
    if (chosen) return chosen;
  }
  if (printers.length > 0) return printers[0]!;
  return { unavailable: studioError ?? PRINTER_NOT_SET_UP };
}

const SKIP_WSL_ADAPTER = /(vEthernet|Hyper-V|Tailscale|Bluetooth|Loopback|WSL)/i;

function maskToPrefix(mask: string): number {
  const parts = mask.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 24;
  let bits = 0;
  for (const octet of parts) {
    let b = octet;
    while (b & 128) {
      bits++;
      b = (b << 1) & 255;
    }
    if (b !== 0) return 24;
  }
  return bits > 0 && bits <= 32 ? bits : 24;
}

function isSubnetMask(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const word = (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0);
  if (word === 0) return false;
  const inv = (~word) >>> 0;
  return (inv & (inv + 1)) === 0;
}

const wslHostNetworks = perProcess("wsl-host-networks", () => {
  let pending: Promise<Array<[string, number]>> | undefined;
  return (): Promise<Array<[string, number]>> => {
    if (pending) return pending;
    if (!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)) return Promise.resolve([]);
    pending = execFileAsync("/mnt/c/Windows/System32/ipconfig.exe", [], { encoding: "utf8", timeout: 2000 })
      .then(({ stdout }) => {
        const foundNets: Array<[string, number]> = [];
        const seen = new Set<string>();
        let skip = false;
        let currentIp: string | undefined;
        // Parse IPv4 address followed by its netmask without relying on English field labels (works on any Windows locale).
        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trimEnd();
          if (line && !/^\s/.test(line) && line.endsWith(":")) {
            skip = SKIP_WSL_ADAPTER.test(line);
            currentIp = undefined;
            continue;
          }
          if (skip) continue;
          const ipMatch = /:\s*(\d+\.\d+\.\d+\.\d+)(?:\([^)]*\))?\s*$/.exec(line);
          if (!ipMatch) continue;
          const addr = ipMatch[1]!;
          if (!isIPv4(addr)) continue;
          if (currentIp && isSubnetMask(addr)) {
            if (!seen.has(currentIp)) {
              seen.add(currentIp);
              foundNets.push([currentIp, maskToPrefix(addr)]);
            }
            currentIp = undefined;
            continue;
          }
          if (PRIVATE_IPV4.test(addr) && !isSubnetMask(addr)) {
            currentIp = addr;
          }
        }
        return foundNets;
      })
      .catch(() => []);
    return pending;
  };
});

/** The networks to search, as an address on each and its prefix. */
async function networks(): Promise<Array<[address: string, prefix: number]>> {
  const named = (process.env.BAMBU_LAN ?? "").split(",").filter((n) => n.trim());
  if (named.length)
    return named.map((n): [string, number] => [n.trim().split("/")[0], Number(n.trim().split("/")[1] ?? 24)]).filter(([a, p]) => isIPv4(a) && Number.isInteger(p) && p >= 0 && p <= 32);
  const own = Object.values(networkInterfaces()).flatMap((i) => i ?? []);
  const local = own.filter((i) => i.family === "IPv4" && !i.internal && PRIVATE_IPV4.test(i.address)).map((i): [string, number] => [i.address, Number(i.cidr?.split("/")[1] ?? 24)]);
  const extra = await wslHostNetworks();
  if (!extra.length) return local;
  const seen = new Set(local.map(([a]) => a));
  return [...local, ...extra.filter(([a]) => !seen.has(a))];
}

const toInt = (a: string) => a.split(".").reduce((n, b) => n * 256 + Number(b), 0);
const toAddress = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");

/** The hosts of a network, at most the 254 of the /24 around the address: a /16 would be 65,000 knocks. */
function hosts([address, prefix]: [string, number]): string[] {
  const size = 2 ** (32 - Math.max(prefix, 24));
  if (size <= 2) return [address];
  const base = toInt(address) - (toInt(address) % size);
  return Array.from({ length: size - 2 }, (_, i) => toAddress(base + i + 1));
}

/** The name a TLS peer's certificate gives itself: a Bambu printer's is its serial. */
export function bambuNameOf(socket: TLSSocket): string | undefined {
  const cn = socket.getPeerCertificate()?.subject?.CN as string | string[] | undefined;
  return Array.isArray(cn) ? cn[0] : cn;
}

/**
 * A connection to the host's broker port, if the host is the printer — its
 * certificate names the serial — kept open for the read; otherwise none,
 * and the connection closed. It speaks TLS from its first byte and closes
 * with TLS's own goodbye: the A1's broker takes few connections at once,
 * and bare connections opened and dropped while it was searched for (a
 * port scan's) filled them until it took no more.
 */
function knock(host: string, serial: string, signal?: AbortSignal, port = PORT): Promise<TLSSocket | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((done) => {
    let settled = false;
    let socket: TLSSocket | undefined;
    const finish = (result: TLSSocket | undefined) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      done(result);
    };
    const onAbort = () => {
      socket?.destroy();
      finish(undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket = connect({ host, port, rejectUnauthorized: false, timeout: KNOCK_MS }, () => {
      socket!.setTimeout(0);
      socket!.removeAllListeners("timeout");
      if (settled || signal?.aborted) {
        socket!.destroy();
        return finish(undefined);
      }
      if (bambuNameOf(socket!) === serial) return finish(socket!);
      socket!.end();
      finish(undefined);
    });
    socket.once("timeout", () => {
      socket!.destroy();
      finish(undefined);
    });
    socket.once("error", () => finish(undefined));
  });
}

/** Where the printer was found, by serial, for this process. */
const found = perProcess("printer-address", () => new Map<string, string>());

/**
 * A connection to the printer: at `opts.host` when configured, where it was
 * last found if still there, or else discovered across local subnets.
 */
export async function bambuReach(serial: string, opts: { host?: string; port?: number } = {}): Promise<TLSSocket | undefined> {
  if (opts.host) {
    const direct = await knock(opts.host, serial, undefined, opts.port);
    if (direct) found.set(serial, opts.host);
    return direct;
  }
  const last = found.get(serial);
  const again = last ? await knock(last, serial, undefined, opts.port) : undefined;
  if (again) return again;
  const all = [...new Set((await networks()).flatMap(hosts))];
  const controller = new AbortController();
  const socket = await new Promise<TLSSocket | undefined>((done) => {
    let settled = false;
    let cursor = 0;
    let active = 0;
    if (!all.length) return done(undefined);
    const next = () => {
      while (!settled && active < LAN_SCAN_CONCURRENCY && cursor < all.length) {
        const host = all[cursor++]!;
        active++;
        void knock(host, serial, controller.signal, opts.port).then((s) => {
          active--;
          if (s) {
            if (settled) {
              s.destroy();
            } else {
              settled = true;
              controller.abort();
              done(s);
            }
            return;
          }
          if (!settled) {
            if (cursor < all.length) next();
            else if (active === 0) {
              settled = true;
              done(undefined);
            }
          }
        });
      }
    };
    next();
  });
  if (socket?.remoteAddress) found.set(serial, socket.remoteAddress);
  else found.delete(serial);
  return socket;
}

/**
 * Scan local LAN subnets on port 8883 for Bambu Lab printers by reading each
 * answering TLS certificate's CN (serial number) and matching known Bambu
 * serial prefixes, then closing every probe cleanly.
 */
export async function discoverBambuPrinters(opts: { hosts?: readonly string[]; port?: number; timeoutMs?: number } = {}): Promise<DiscoveredBambuPrinter[]> {
  const targets = opts.hosts ? [...new Set(opts.hosts)] : [...new Set((await networks()).flatMap(hosts))];
  if (!targets.length) return [];
  const port = opts.port ?? PORT;
  const timeout = opts.timeoutMs ?? KNOCK_MS;
  const seenSerials = new Set<string>();
  const discovered: DiscoveredBambuPrinter[] = [];

  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const host = targets[cursor++]!;
      await new Promise<void>((done) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          done();
        };
        const socket = connect({ host, port, rejectUnauthorized: false, timeout }, () => {
          socket.setTimeout(0);
          const cn = bambuNameOf(socket)?.trim().toUpperCase();
          socket.end();
          if (cn) {
            const spec = bambuModelSpecFromSerial(cn);
            if (spec && !seenSerials.has(cn)) {
              seenSerials.add(cn);
              found.set(cn, host);
              discovered.push({ host, serial: cn, model: spec.model });
            }
          }
          finish();
        });
        socket.once("timeout", () => {
          socket.destroy();
          finish();
        });
        socket.once("error", () => finish());
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(LAN_SCAN_CONCURRENCY, targets.length) }, () => worker()));

  return discovered.sort((a, b) => a.host.localeCompare(b.host));
}

/** Resolve the LAN host IP for a configured printer, knocking if not yet cached. */
export async function resolveBambuHost(access: BambuAccess, opts: { host?: string; port?: number } = {}): Promise<string | undefined> {
  if (opts.host) return opts.host;
  if (access.host) return access.host;
  const cached = found.get(access.serial);
  if (cached) return cached;
  const socket = await bambuReach(access.serial, opts);
  if (!socket) return undefined;
  const addr = socket.remoteAddress;
  socket.end();
  return addr;
}

/** An MQTT string: its length in two bytes, then its bytes. */
export const mqttString = (s: string) => {
  const b = Buffer.from(s, "utf8");
  return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]);
};

/** An MQTT packet: its type and flags, the length of the rest seven bits to a byte, then the rest. */
export function mqttPacket(head: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const length: number[] = [];
  let n = body.length;
  do {
    length.push((n % 128) | (n >= 128 ? 128 : 0));
    n = Math.floor(n / 128);
  } while (n > 0);
  return Buffer.concat([Buffer.from([head, ...length]), body]);
}

type Status = Record<string, unknown>;

/** Shared MQTT 3.1.1 over TLS session driver used by status reads, print starts, and live control commands. */
export function runBambuMqtt<T>(
  socket: TLSSocket,
  { serial, code }: BambuAccess,
  handlers: {
    timeoutMs?: number;
    onTimeout: () => T;
    onRefused: (reason: string) => T;
    onError: () => T;
    onSubscribed: (send: (pkt: Buffer) => void) => void;
    onPuback?: (packetId: number, finish: (value: T) => void) => void;
    onReport: (payload: Record<string, unknown>, send: (pkt: Buffer) => void, finish: (value: T) => void) => void;
  },
): Promise<T> {
  return new Promise((done) => {
    let buffered = Buffer.alloc(0);
    let over = false;
    const finish = (answer: T) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (socket.writable) socket.end(DISCONNECT);
      else socket.destroy();
      done(answer);
    };
    const timer = setTimeout(() => finish(handlers.onTimeout()), handlers.timeoutMs ?? REPORT_MS);
    const topic = (end: "report" | "request") => mqttString(`device/${serial}/${end}`);
    const send = (pkt: Buffer) => {
      if (!over && socket.writable) socket.write(pkt);
    };

    socket.on("data", (chunk: Buffer) => {
      if (over) return;
      if (buffered.length + chunk.length > MAX_BUFFER) return finish(handlers.onError());
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        let length = 0;
        let at = 1;
        for (let shift = 1; ; shift *= 128) {
          if (at >= buffered.length) return;
          const b = buffered[at++]!;
          length += (b & 127) * shift;
          if (!(b & 128)) break;
          if (at > 4) return finish(handlers.onError());
        }
        if (at + length > MAX_BUFFER) return finish(handlers.onError());
        if (buffered.length < at + length) return;
        const head = buffered[0]!;
        const body = buffered.subarray(at, at + length);
        buffered = buffered.subarray(at + length);
        const type = head >> 4;
        if (type === 2) {
          if (body.length < 2) return finish(handlers.onError());
          const rc = body[1]!;
          if (rc !== 0) return finish(handlers.onRefused(rc === 4 || rc === 5 ? REFUSED : `The printer refused the connection (${rc}).`));
          send(mqttPacket(0x82, Buffer.from([0, 1]), topic("report"), Buffer.from([0])));
        } else if (type === 9) {
          if (body.length < 3) return finish(handlers.onError());
          if (body[2] === 0x80) return finish(handlers.onRefused(REFUSED));
          handlers.onSubscribed(send);
        } else if (type === 4) {
          if (body.length >= 2) handlers.onPuback?.(body.readUInt16BE(0), finish);
        } else if (type === 3) {
          const qos = (head >> 1) & 3;
          if (qos === 3 || body.length < 2) return finish(handlers.onError());
          const named = body.readUInt16BE(0);
          const payloadAt = 2 + named + (qos ? 2 : 0);
          if (payloadAt > body.length) return finish(handlers.onError());
          const raw = body.subarray(payloadAt).toString("utf8");
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            continue;
          }
          handlers.onReport(parsed, send, finish);
        }
      }
    });
    socket.once("error", () => finish(handlers.onError()));
    socket.once("close", () => finish(handlers.onError()));
    if (bambuNameOf(socket) !== serial) return finish(handlers.onRefused(NOT_FOUND));
    const flags = 0x80 | 0x40 | 0x02;
    send(mqttPacket(0x10, mqttString("MQTT"), Buffer.from([4, flags, 0, 60]), mqttString(`${brand().id}-${randomBytes(4).toString("hex")}`), mqttString("bblp"), mqttString(code)));
  });
}

/**
 * The printer's whole status, on the connection `bambuReach` made to it: connect
 * as `bblp` with the code, subscribe to its reports, send PUSHALL, take the
 * first whole report (`msg` 0; the changes it sends between are 1) and
 * disconnect.
 */
export function readBambuStatus(socket: TLSSocket, access: BambuAccess): Promise<Status | { unavailable: string }> {
  const reqTopic = mqttString(`device/${access.serial}/request`);
  return runBambuMqtt<Status | { unavailable: string }>(socket, access, {
    onTimeout: () => ({ unavailable: NO_REPORT }),
    onRefused: (reason) => ({ unavailable: reason }),
    onError: () => ({ unavailable: NO_REPORT }),
    onSubscribed: (send) => send(mqttPacket(0x30, reqTopic, PUSHALL)),
    onReport: (msg, _send, finish) => {
      const p = msg.print as Status | undefined;
      if (p?.command === "push_status" && p.msg !== 1 && ("ams" in p || "vt_tray" in p || "vir_slot" in p || "gcode_state" in p)) finish(p);
    },
  });
}

/** A filament's name without its maker, where the maker is the printer's own or none: "PLA Basic", "PLA High Speed". */
const withoutMaker = (name: string) => name.replace(/^(Bambu|Generic) /, "");

function parseHexMask(raw: unknown): number | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  const n = Number.parseInt(text, 16);
  return Number.isFinite(n) ? n : undefined;
}

function parseIntOr(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(n) ? n : fallback;
}

function parseWeightGrams(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseFloat(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SPOOL_WEIGHT_G;
}

function finiteNum(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/** Decode temperatures from legacy fields and V2 `device.extruder` / `device.ctc` packed words. */
function decodeTemps(status: Status, hasChamberSensor = true): PrinterTemps | undefined {
  const device = status.device as
    | {
        extruder?: { state?: unknown; info?: Array<Record<string, unknown>> };
        ctc?: { info?: { temp?: unknown } };
      }
    | undefined;
  const liveNozzles = liveNozzlesOf(status);

  let nozzles: PrinterNozzleInfo[] | undefined;
  if (Array.isArray(device?.extruder?.info) && device.extruder.info.length > 0) {
    const extState = typeof device.extruder.state === "number" ? device.extruder.state : undefined;
    const activeId = extState !== undefined ? (extState >>> 4) & 0xf : undefined;
    nozzles = device.extruder.info
      .map((entry, idx): PrinterNozzleInfo => {
        const id = parseIntOr(entry.id, idx);
        const packed = finiteNum(entry.temp);
        // Packed V2 extruder temp stores actual °C in low 16 bits and target °C in high 16 bits.
        const actual = packed !== undefined ? packed & 0xffff : finiteNum(entry.actual);
        const target = packed !== undefined ? (packed >>> 16) & 0xffff : finiteNum(entry.target);
        const hw = liveNozzles[id] ?? liveNozzles[idx];
        return {
          id,
          role: id === 1 ? "deputy" : "main",
          ...(actual !== undefined ? { actual } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(activeId !== undefined ? { active: activeId === id } : {}),
          ...(hw?.diameter !== undefined ? { diameter: hw.diameter } : {}),
          ...(hw?.type ? { type: hw.type } : {}),
          ...(hw?.flow ? { flow: hw.flow } : {}),
        };
      })
      .sort((a, b) => a.id - b.id);
  }

  const activeExtruder = nozzles?.find((n) => n.active) ?? nozzles?.[0];
  const nozzle = activeExtruder?.actual ?? finiteNum(status.nozzle_temper);
  const nozzleTarget = activeExtruder?.target ?? finiteNum(status.nozzle_target_temper);
  const bed = finiteNum(status.bed_temper);
  const bedTarget = finiteNum(status.bed_target_temper);

  let chamber = hasChamberSensor ? finiteNum(status.chamber_temper) : undefined;
  let chamberTarget: number | undefined;
  const ctcPacked = hasChamberSensor ? finiteNum(device?.ctc?.info?.temp) : undefined;
  if (ctcPacked !== undefined) {
    chamber = ctcPacked & 0xffff;
    const target = (ctcPacked >>> 16) & 0xffff;
    if (target > 0) chamberTarget = target;
  }

  if (nozzle === undefined && bed === undefined && chamber === undefined && !nozzles?.length) return undefined;
  return {
    ...(nozzle !== undefined ? { nozzle: Math.round(nozzle * 10) / 10 } : {}),
    ...(nozzleTarget !== undefined ? { nozzleTarget: Math.round(nozzleTarget) } : {}),
    ...(bed !== undefined ? { bed: Math.round(bed * 10) / 10 } : {}),
    ...(bedTarget !== undefined ? { bedTarget: Math.round(bedTarget) } : {}),
    ...(chamber !== undefined ? { chamber: Math.round(chamber * 10) / 10 } : {}),
    ...(chamberTarget !== undefined ? { chamberTarget: Math.round(chamberTarget) } : {}),
    ...(nozzles && nozzles.length > 1 ? { nozzles } : {}),
  };
}

/** Printer execution state, temperatures, HMS diagnostics, and capabilities from `push_status`. */
export function bambuStateOf(status: Status, serial?: string): PrinterStateInfo | undefined {
  const raw = typeof status.gcode_state === "string" ? status.gcode_state.trim().toUpperCase() : "";
  if (!raw) return undefined;
  const printError = typeof status.print_error === "number" ? status.print_error : 0;
  const hms = decodeHmsList(status.hms);
  const ready = READY_STATES.has(raw) && printError === 0 && hms.length === 0;
  const needsPlateClear = raw === "FINISH" || raw === "FAILED";
  const progress = typeof status.mc_percent === "number" && status.mc_percent >= 0 && status.mc_percent <= 100 ? status.mc_percent : undefined;
  const jobRaw = (typeof status.subtask_name === "string" && status.subtask_name.trim()) || (typeof status.gcode_file === "string" && status.gcode_file.trim()) || "";
  const layer = finiteNum(status.layer_num);
  const totalLayers = finiteNum(status.total_layer_num);
  const remainingMin = finiteNum(status.mc_remaining_time);
  const speedLevel = finiteNum(status.spd_lvl);
  const spec = serial ? bambuModelSpecFromSerial(serial) : undefined;
  const temps = decodeTemps(status, !spec || spec.maxChamberTemp > 0);
  const authControlRequired = detectAuthControlRequired(status);
  const primaryNozzle = liveNozzlesOf(status)[0];
  const ipcam = status.ipcam as { rtsp_url?: unknown } | undefined;
  const rtspEnabled = typeof ipcam?.rtsp_url === "string" ? ipcam.rtsp_url.trim().toLowerCase() !== "disable" : undefined;
  const lights = Array.isArray(status.lights_report) ? (status.lights_report as Array<{ node?: unknown; mode?: unknown }>) : [];
  const chamberLight = lights.find((l) => l?.node === "chamber_light");
  const chamberLightOn =
    typeof chamberLight?.mode === "string"
      ? chamberLight.mode.toLowerCase() === "on"
      : undefined;
  const skippedObjects = Array.isArray(status.s_obj)
    ? status.s_obj.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0)
    : undefined;

  return {
    code: raw,
    ready,
    ...(needsPlateClear ? { needsPlateClear: true as const } : {}),
    ...(progress !== undefined && !READY_STATES.has(raw) ? { progress } : {}),
    ...(jobRaw ? { job: jobRaw } : {}),
    ...(layer !== undefined && layer >= 0 ? { layer } : {}),
    ...(totalLayers !== undefined && totalLayers > 0 ? { totalLayers } : {}),
    ...(remainingMin !== undefined && remainingMin > 0 && !READY_STATES.has(raw) ? { remainingMin } : {}),
    ...(speedLevel !== undefined && speedLevel >= 1 && speedLevel <= 4 ? { speedLevel } : {}),
    ...(temps ? { temps } : {}),
    ...(hms.length ? { hms } : {}),
    ...(authControlRequired ? { authControlRequired: true } : {}),
    ...(primaryNozzle?.diameter !== undefined ? { nozzleDiameter: primaryNozzle.diameter } : {}),
    ...(primaryNozzle?.type ? { nozzleType: primaryNozzle.type } : {}),
    ...(primaryNozzle?.flow ? { nozzleFlow: primaryNozzle.flow } : {}),
    ...(spec ? { cameraTransport: spec.cameraTransport } : {}),
    ...(rtspEnabled !== undefined ? { rtspEnabled } : {}),
    ...(chamberLightOn !== undefined ? { chamberLightOn } : {}),
    ...(skippedObjects && skippedObjects.length ? { skippedObjects } : {}),
  };
}

/** Standard Bambu Lab & Generic tray_info_idx names used as fallback when OrcaSlicer profiles are absent. */
const KNOWN_FILAMENT_IDS: Record<string, string> = Object.fromEntries(
  BAMBU_FILAMENTS.flatMap((f) => [
    [f.bambu, f.bambuPreset],
    [f.genericId, f.generic],
  ]),
);

/** One slot from the status, or an external spool holder's. */
function spoolOf(
  slot: string,
  tray: Record<string, unknown>,
  names: Record<string, string>,
  meta: { present?: boolean; trayIndex?: number; amsId?: number; localTrayId?: number; unitType?: AmsUnitType } = {},
): Spool {
  const type = typeof tray.tray_type === "string" ? tray.tray_type.trim() : "";
  const extra = {
    ...(meta.trayIndex !== undefined ? { trayIndex: meta.trayIndex } : {}),
    ...(meta.amsId !== undefined ? { amsId: meta.amsId } : {}),
    ...(meta.localTrayId !== undefined ? { localTrayId: meta.localTrayId } : {}),
    ...(meta.unitType ? { unitType: meta.unitType } : {}),
  };
  if (!type) return meta.present ? { slot, unassigned: true, ...extra } : { slot, empty: true, ...extra };
  const id = typeof tray.tray_info_idx === "string" ? tray.tray_info_idx : "";
  const preset = (id && (names[id] || KNOWN_FILAMENT_IDS[id])) || undefined;
  const named = preset || (typeof tray.tray_sub_brands === "string" && tray.tray_sub_brands.trim()) || undefined;
  const hex = typeof tray.tray_color === "string" && /^[0-9a-f]{6}/i.test(tray.tray_color) ? `#${tray.tray_color.slice(0, 6).toLowerCase()}` : undefined;
  // How much is left is the spool's own word, from its tag; without one the printer's figure means nothing.
  const tagged = typeof tray.tag_uid === "string" && /[1-9a-f]/i.test(tray.tag_uid);
  const left = tagged && typeof tray.remain === "number" && tray.remain >= 0 && tray.remain <= 100 ? tray.remain : undefined;
  const remainGrams = left !== undefined ? Math.round((parseWeightGrams(tray.tray_weight) * left) / 100) : undefined;
  return {
    slot,
    material: type,
    ...(named ? { name: withoutMaker(named) } : {}),
    ...(preset ? { preset } : {}),
    ...(hex ? { color: hex } : {}),
    ...(left !== undefined ? { left } : {}),
    ...(remainGrams !== undefined ? { remainGrams } : {}),
    ...extra,
  };
}

/** The filament ids the status names, each once, which the slicer's profiles name (print's `filamentNamed`, read from them). */
function filamentIds(status: Status): string[] {
  const changers = ((status.ams as { ams?: unknown } | undefined)?.ams ?? []) as Array<{ tray?: Array<Record<string, unknown>> }>;
  const virSlots = Array.isArray(status.vir_slot) ? (status.vir_slot as Array<Record<string, unknown>>) : [];
  const trays = [...changers.flatMap((changer) => changer.tray ?? []), ...virSlots, (status.vt_tray as Record<string, unknown> | undefined) ?? {}];
  return [...new Set(trays.flatMap((tray) => (typeof tray.tray_info_idx === "string" && tray.tray_info_idx ? [tray.tray_info_idx] : [])))];
}

/**
 * Decode every loaded/empty slot from status: 4-slot AMS units, H3C AMS-3H
 * rack docks (`3H-1`..`3H-9`, trays `28..36`), single-slot AMS-HT (`HT-A`…),
 * and single or dual external spool holders (`254` / `255`).
 */
export function spoolsOf(status: Status, names: Record<string, string>, serial?: string): Spool[] {
  const amsObj = status.ams as { ams?: unknown; tray_exist_bits?: unknown } | undefined;
  const changers = (Array.isArray(amsObj?.ams) ? amsObj.ams : []) as Array<{ id?: unknown; info?: unknown; tray?: Array<Record<string, unknown>> }>;
  const existMask = parseHexMask(amsObj?.tray_exist_bits);
  const decoded = changers.map((changer, pos) => {
    const amsId = parseIntOr(changer.id, pos);
    const info = parseHexMask(changer.info);
    const code = info !== undefined ? info & 0xf : 0;
    const is3h = code === 6 || code === 7 || amsId === AMS_3H_UNIT_ID;
    const isHt = !is3h && (code === 4 || (code === 0 && amsId >= AMS_HT_FIRST_ID));
    const unitType: AmsUnitType | undefined = AMS_TYPE_NAMES[code] ?? (is3h ? "ams_3h" : isHt ? "ams_ht" : undefined);
    return { changer, amsId, isHt, is3h, unitType };
  });
  const regular = decoded.filter((u) => !u.isHt && !u.is3h).sort((a, b) => a.amsId - b.amsId);
  const rack3h = decoded.filter((u) => u.is3h).sort((a, b) => a.amsId - b.amsId);
  const ht = decoded.filter((u) => u.isHt).sort((a, b) => a.amsId - b.amsId);
  const multiRegular = regular.length > 1;
  const slots: Spool[] = [];

  for (const { changer, amsId, unitType } of regular) {
    const unitLetter = String.fromCharCode(65 + Math.max(amsId, 0));
    (changer.tray ?? []).forEach((tray, idx) => {
      const trayId = parseIntOr(tray.id, idx);
      const slot = multiRegular ? `${unitLetter}${trayId + 1}` : `${trayId + 1}`;
      const trayIndex = Math.max(amsId, 0) * 4 + trayId;
      const present = existMask !== undefined ? (existMask & (1 << trayIndex)) !== 0 : undefined;
      slots.push(spoolOf(slot, tray, names, { present, trayIndex, amsId: Math.max(amsId, 0), localTrayId: trayId, unitType }));
    });
  }

  for (const { changer, amsId, unitType } of rack3h) {
    (changer.tray ?? []).forEach((tray, idx) => {
      const trayId = parseIntOr(tray.id, idx);
      const trayIndex = AMS_3H_TRAY_FIRST + trayId;
      slots.push(spoolOf(`3H-${trayId + 1}`, tray, names, { trayIndex, amsId, localTrayId: trayId, unitType }));
    });
  }

  for (const { changer, amsId, unitType } of ht) {
    const htIdx = Math.max(amsId - AMS_HT_FIRST_ID, 0);
    const label = `HT-${String.fromCharCode(65 + htIdx)}`;
    (changer.tray ?? []).forEach((tray, idx) => {
      const trayId = parseIntOr(tray.id, idx);
      const bitIndex = AMS_HT_EXIST_BIT_BASE + htIdx + trayId;
      const present = existMask !== undefined ? (existMask & (1 << bitIndex)) !== 0 : undefined;
      slots.push(spoolOf(label, tray, names, { present, trayIndex: amsId + trayId, amsId, localTrayId: trayId, unitType }));
    });
  }

  // Dual-nozzle printers report virtual external spools in `vir_slot` (254 = left/deputy, 255 = right/main).
  const spec = serial ? bambuModelSpecFromSerial(serial) : undefined;
  const virSlots = Array.isArray(status.vir_slot) ? (status.vir_slot as Array<Record<string, unknown>>) : [];
  if (virSlots.length > 0 && (spec?.dualExternalTrays || virSlots.some((v) => parseIntOr(v.id, -1) === EXTERNAL_TRAY_RIGHT))) {
    for (const v of virSlots) {
      const vid = parseIntOr(v.id, -1);
      if (vid !== EXTERNAL_TRAY_LEFT && vid !== EXTERNAL_TRAY_RIGHT) continue;
      const label = vid === EXTERNAL_TRAY_RIGHT ? "external-right" : "external-left";
      const sp = spoolOf(label, v, names, { trayIndex: vid, amsId: vid, localTrayId: 0 });
      if (!sp.empty) slots.push(sp);
    }
    return slots;
  }

  const holder = status.vt_tray as Record<string, unknown> | undefined;
  const external = holder && spoolOf("external", holder, names, { trayIndex: EXTERNAL_TRAY_LEFT, amsId: EXTERNAL_TRAY_LEFT, localTrayId: 0 });
  return external && !external.empty ? [...slots, external] : slots;
}

/** Per-process cache of resolved Bambu filament tray_info_idx names so `filamentNames()` never spawns a subprocess repeatedly. */
const filamentNameCache = perProcess("bambu-filament-names", () => new Map<string, string>());

async function cachedFilamentNames(ids: string[]): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const missing: string[] = [];
  for (const id of ids) {
    if (KNOWN_FILAMENT_IDS[id]) {
      result[id] = KNOWN_FILAMENT_IDS[id]!;
    } else if (filamentNameCache.has(id)) {
      const hit = filamentNameCache.get(id)!;
      if (hit) result[id] = hit;
    } else {
      missing.push(id);
    }
  }
  if (missing.length) {
    const resolved = await filamentNames(missing);
    for (const id of missing) {
      const name = resolved[id] ?? "";
      filamentNameCache.set(id, name);
      if (name) result[id] = name;
    }
  }
  return result;
}

/** Scope string tying persistent MQTT sessions to the active studio config / LAN subnet override. */
export function bambuSessionScope(): string {
  return `${studioConfigPath() ?? ""}|${process.env.BAMBU_LAN ?? ""}`;
}

async function read(target?: string, forcePushall = false): Promise<Loaded> {
  const printer = bambuAccess(target);
  if ("unavailable" in printer) return printer;
  try {
    const live = await getBambuLiveStatus(printer, {
      ...(printer.host ? { host: printer.host } : {}),
      forcePushall,
      scope: bambuSessionScope(),
    });
    if ("unavailable" in live) return live;
    const status = live.status;
    const state = bambuStateOf(status, printer.serial);
    const model = bambuModelFromSerial(printer.serial);
    return {
      spools: spoolsOf(status, await cachedFilamentNames(filamentIds(status)), printer.serial),
      ...(state ? { state } : {}),
      ...(model ? { model } : {}),
      serial: printer.serial,
      ...(printer.id ? { printerId: printer.id } : {}),
      ...(printer.name ? { printerName: printer.name } : {}),
    };
  } catch (e) {
    return { unavailable: `The printer could not be read: ${(e as Error).message}` };
  }
}

/** Read fresh live status over the persistent MQTT session (or open one if cold) without dropping the warm session. */
export async function readBambuFresh(target?: string): Promise<Loaded> {
  return read(target, true);
}

/** The last read, per settings and target printer: kept a minute on success, 10 s on failure. */
const kept = perProcess("printer-read", () => memo<string, Promise<Loaded>>({ keep: (a) => ("spools" in a ? KEEP_MS : KEEP_UNAVAILABLE_MS), most: 8 }));

/** Cache key combining studio config, LAN override, saved printers, and selected target. */
const cacheKey = (target?: string) => {
  const saved = readSavedSetup();
  const savedSig = saved.printers.map((p) => `${p.id}:${p.serial}:${p.host ?? ""}`).join("|");
  return `${studioConfigPath() ?? ""}\n${process.env.BAMBU_LAN ?? ""}\n${savedSig}\n${saved.active ?? ""}\n${target ?? ""}`;
};

/** The configured printer: cached/live status read, peeking, TTL, and invalidation. */
export const BAMBU_PRINTER = {
  loaded: (target?: string): Promise<Loaded> => {
    const key = cacheKey(target);
    const peeked = kept.peek(key);
    // Once a live session is active and last read succeeded, serve the live in-memory merged state directly (< 5 ms).
    if (peeked?.settled?.value && "spools" in peeked.settled.value) {
      return read(target, false);
    }
    return kept.get(key, () => read(target, false));
  },
  peek: (target?: string): Loaded | undefined => kept.peek(cacheKey(target))?.settled?.value,
  until: (target?: string) => kept.peek(cacheKey(target))?.until ?? 0,
  invalidate: (target?: string) => {
    if (target) kept.delete(cacheKey(target));
    else kept.clear();
    closeBambuSessions();
  },
};

import { createHash } from "node:crypto";
import { connect, type TLSSocket } from "node:tls";
import { perProcess } from "@platform/shared/process.ts";
import { brand } from "../../../shared/built";
import type { PrintFailureCode } from "../../../shared/printJob";
import { decodeHmsEntry, HMS_MQTT_VERIFY_FAILED, hmsCodesOf } from "./hms";
import { bambuModelSpecFromSerial, bambuProjectFileUrl, bambuRemotePath, buildProjectAmsFields } from "./models";
import { GCODE_ENTRY, inspectSliced3mf, validatePreflightAgainstPrinter } from "./preflight";
import {
  BAMBU_PRINTER,
  type BambuAccess,
  bambuAccess,
  bambuNameOf,
  bambuProfileMatchesSerial,
  bambuReach,
  bambuStateOf,
  mqttPacket,
  mqttString,
  PUSHALL,
  readBambuStatus,
  runBambuMqtt,
  spoolsOf,
} from "./printer";
import { closeBambuSessions } from "./session";

/**
 * Direct Bambu Lab LAN print submission (for LAN-Only Developer Mode or
 * pre-authorization firmware): serialized per printer serial, verifies model,
 * Authorization Control bit 29, G-code/nozzle/bed preflight safety, and AMS
 * trays before and after implicit FTPS (`:990`) upload, publishes `project_file`
 * (with `ams_mapping2` on H2/P2S/A2L/X2D/H3C) over MQTT (`:8883`), and requires
 * explicit printer start confirmation.
 */

const FTPS_PORT = 990;
const MQTT_PORT = 8883;
const CONTROL_TIMEOUT_MS = 30_000;
/** Bambu's FTP server never acknowledges TLS shutdown on the data socket after STOR. */
const DATA_CLOSE_MS = 2_000;
const START_TIMEOUT_MS = 20_000;
/** Require explicit printer start confirmation after PUBACK; never treat silence as success. */
const CONFIRM_TIMEOUT_MS = 12_000;
const CONFIRM_POLL_MS = 2_000;

interface ExpectedTray {
  trayIndex: number;
  slot: string;
  material?: string;
  color?: string;
  unassigned?: boolean;
}

export interface SendToPrinterOptions {
  /** The plate's sliced `.gcode.3mf` archive (slice.ts slicedFile). */
  bytes: Uint8Array;
  /** Human-readable job title (sanitized for the remote filename and subtask_name). */
  name: string;
  /** Slicer printer profile name, e.g. "Bambu Lab H2D 0.4 nozzle", verified against serial prefix. */
  printerProfile: string;
  /** Which of the print's plates it is, from 1, which names the file on the printer. */
  plate: number;
  /** Full project-order Bambu `ams_mapping` array (`-1` for unused filaments on this plate). */
  amsMapping: number[];
  /** Active trays mapped for this plate, re-verified on live printer status right before starting. */
  expectedTrays: ExpectedTray[];
  /** Optional target printer id, name, or serial when multiple printers are configured. */
  printerTarget?: string;
  /** True when the user explicitly confirmed the build plate is clear (required for FINISH/FAILED). */
  plateCleared?: boolean;
  /** Run auto bed leveling before printing (default true). */
  bedLeveling?: boolean;
  /** Record a timelapse (default false). */
  timelapse?: boolean;
  /** Optional port/host/timing overrides for loopback tests. */
  transport?: {
    host?: string;
    ftpPort?: number;
    mqttPort?: number;
    access?: BambuAccess;
    confirmTimeoutMs?: number;
    confirmPollMs?: number;
  };
}

export type SendToPrinterResult =
  | { ok: true; remotePath: string; subtaskName: string; host: string; md5: string; serial: string }
  | { ok: false; error: string; code?: PrintFailureCode };

interface StartFailure {
  error: string;
  code?: PrintFailureCode;
}

const printerLocks = perProcess("bambu-printer-locks", () => new Map<string, Promise<void>>());

/** Serialize all mutating LAN operations per printer serial so commands never overlap. */
export async function withPrinterLock<T>(serial: string, fn: () => Promise<T>): Promise<T> {
  const prev = printerLocks.get(serial) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const tail = prev.then(() => current);
  printerLocks.set(serial, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (printerLocks.get(serial) === tail) printerLocks.delete(serial);
  }
}

const MQTT_VERIFY_ERROR =
  "The printer rejected the local print command (MQTT command verification failed, HMS 0500-0500-0001-0007). Your firmware requires LAN Only Mode + Developer Mode for direct LAN printing, or use Bambu Connect / FULU bridge to keep Bambu Cloud.";

const AUTH_CONTROL_PREFLIGHT_ERROR =
  "This printer reports Bambu Authorization Control active (firmware fun bit 29), which blocks unsigned local LAN print commands. Enable LAN Only Mode + Developer Mode on the printer, or send via Bambu Connect / FULU bridge instead.";

const UNCONFIRMED_ERROR =
  "The file uploaded, but the printer did not confirm starting the print. Newer Bambu firmware blocks unsigned local print commands unless LAN Only Mode + Developer Mode is enabled — enable Developer Mode or use Bambu Connect instead.";

/** Safe ASCII filename that always keeps the `_p<plate>.gcode.3mf` suffix intact. */
function remoteFileName(name: string, plate: number): string {
  const suffix = `_p${plate}.gcode.3mf`;
  const stem = name
    .replace(/\.gcode\.3mf$/i, "")
    .replace(/\.3mf$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, Math.max(8, 64 - suffix.length));
  return `${stem || brand().id}${suffix}`;
}

/** Parse the data port from an FTP `227 Entering Passive Mode (h1,h2,h3,h4,p1,p2)` reply. */
function parsePasvPort(reply: string): number | undefined {
  const m = /\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(reply);
  if (!m) return undefined;
  const p1 = Number(m[1]);
  const p2 = Number(m[2]);
  if (!Number.isInteger(p1) || !Number.isInteger(p2) || p1 < 0 || p1 > 255 || p2 < 0 || p2 > 255) return undefined;
  const port = p1 * 256 + p2;
  return port > 0 && port <= 65535 ? port : undefined;
}

class FtpsClient {
  private readonly socket: TLSSocket;
  private buffer = "";
  private waiter: ((line: string) => void) | null = null;
  private failWaiter: ((err: Error) => void) | null = null;
  private queued: string[] = [];
  private closedError: Error | null = null;

  constructor(socket: TLSSocket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.drain();
    });
    socket.on("error", (err) => this.fail(err));
    socket.on("close", () => this.fail(new Error("FTPS control connection closed unexpectedly")));
  }

  private drain() {
    for (;;) {
      const idx = this.buffer.indexOf("\n");
      if (idx < 0) return;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        this.failWaiter = null;
        w(line);
      } else {
        this.queued.push(line);
      }
    }
  }

  private fail(err: Error) {
    if (!this.closedError) this.closedError = err;
    if (this.failWaiter) {
      const f = this.failWaiter;
      this.waiter = null;
      this.failWaiter = null;
      f(err);
    }
  }

  private nextLine(timeoutMs = CONTROL_TIMEOUT_MS): Promise<string> {
    if (this.queued.length) return Promise.resolve(this.queued.shift()!);
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.failWaiter = null;
        reject(new Error("FTPS control reply timed out"));
      }, timeoutMs);
      this.waiter = (line) => {
        clearTimeout(timer);
        resolve(line);
      };
      this.failWaiter = (err) => {
        clearTimeout(timer);
        reject(err);
      };
    });
  }

  async readReply(): Promise<{ code: number; text: string }> {
    const first = await this.nextLine();
    const head = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!head) throw new Error(`unexpected FTPS reply: ${first}`);
    const code = Number(head[1]);
    const lines = [first];
    if (head[2] === "-") {
      const endPrefix = `${head[1]} `;
      for (;;) {
        const line = await this.nextLine();
        lines.push(line);
        if (line.startsWith(endPrefix)) break;
      }
    }
    return { code, text: lines.join("\n") };
  }

  async command(cmd: string, accept: readonly number[]): Promise<{ code: number; text: string }> {
    this.socket.write(`${cmd}\r\n`);
    const reply = await this.readReply();
    if (!accept.includes(reply.code)) {
      throw new Error(`FTPS ${cmd.split(" ")[0]} failed (${reply.code}): ${reply.text.trim()}`);
    }
    return reply;
  }

  session(): Buffer | undefined {
    return this.socket.getSession();
  }

  close() {
    this.socket.destroy();
  }
}

/** Upload `bytes` to `remotePath` on a Bambu printer over implicit FTPS, verifying peer CN and data-socket identity. */
async function uploadBambuFtps(
  host: string,
  access: BambuAccess,
  remotePath: string,
  bytes: Uint8Array,
  port = FTPS_PORT,
): Promise<void> {
  const controlSocket = await new Promise<TLSSocket>((resolve, reject) => {
    const s = connect({ host, port, rejectUnauthorized: false, timeout: CONTROL_TIMEOUT_MS }, () => {
      s.setTimeout(0);
      if (bambuNameOf(s) !== access.serial) {
        s.destroy();
        reject(new Error("FTPS peer certificate did not match the printer's serial"));
        return;
      }
      resolve(s);
    });
    s.once("timeout", () => {
      s.destroy();
      reject(new Error("FTPS connection to the printer timed out"));
    });
    s.once("error", reject);
  });

  const ftp = new FtpsClient(controlSocket);
  try {
    const greeting = await ftp.readReply();
    if (greeting.code !== 220) throw new Error(`unexpected FTPS greeting (${greeting.code})`);
    await ftp.command("USER bblp", [331, 230]);
    await ftp.command(`PASS ${access.code}`, [230]);
    await ftp.command("PBSZ 0", [200]);
    await ftp.command("PROT P", [200]);
    await ftp.command("TYPE I", [200]);
    const pasv = await ftp.command("PASV", [227]);
    const dataPort = parsePasvPort(pasv.text);
    if (!dataPort) throw new Error(`could not parse FTPS passive port from ${pasv.text}`);

    let openDataSocket: TLSSocket | undefined;
    const dataPromise = new Promise<TLSSocket>((resolve, reject) => {
      const ds = connect({ host, port: dataPort, rejectUnauthorized: false, session: ftp.session(), timeout: CONTROL_TIMEOUT_MS }, () => {
        ds.setTimeout(0);
        if (!ds.isSessionReused() && bambuNameOf(ds) !== access.serial) {
          ds.destroy();
          reject(new Error("FTPS data socket identity did not match the printer's serial"));
          return;
        }
        openDataSocket = ds;
        resolve(ds);
      });
      ds.once("timeout", () => {
        ds.destroy();
        reject(new Error("FTPS data connection timed out"));
      });
      ds.once("error", reject);
    });

    let dataSocket: TLSSocket;
    try {
      const storReply = ftp.command(`STOR ${remotePath}`, [125, 150]);
      [dataSocket] = await Promise.all([dataPromise, storReply]);
    } catch (err) {
      openDataSocket?.destroy();
      void dataPromise.then((s) => s.destroy()).catch(() => {});
      throw err;
    }

    try {
      await new Promise<void>((resolve, reject) => {
        dataSocket.once("error", reject);
        dataSocket.write(bytes, (err) => {
          dataSocket.removeListener("error", reject);
          if (err) reject(err);
          else resolve();
        });
      });
    } finally {
      // Bambu's FTP server often omits TLS close_notify on the data socket; wait briefly then destroy so STOR completes.
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          dataSocket.destroy();
          resolve();
        };
        const timer = setTimeout(finish, DATA_CLOSE_MS);
        dataSocket.once("close", finish);
        dataSocket.once("error", finish);
        try {
          dataSocket.end();
        } catch {
          finish();
        }
      });
    }

    const complete = await ftp.readReply();
    if (complete.code !== 226 && complete.code !== 250) {
      throw new Error(`FTPS upload did not complete (${complete.code}): ${complete.text.trim()}`);
    }
    try {
      await ftp.command("QUIT", [221]);
    } catch {
      // Best-effort goodbye after confirmed transfer.
    }
  } finally {
    ftp.close();
  }
}

function checkReadyAndTrays(
  status: Record<string, unknown>,
  expectedTrays: readonly ExpectedTray[],
  plateCleared: boolean,
  serial: string,
): string | undefined {
  const state = bambuStateOf(status, serial);
  if (!state || !state.ready) {
    const code = state?.code ?? "UNKNOWN";
    const hmsNote = state?.hms?.length ? ` (${state.hms.map((h) => `${h.code}: ${h.message}`).join("; ")})` : "";
    return `The printer is not ready to start a new job (state: ${code}${state?.progress !== undefined ? `, ${state.progress}%` : ""})${hmsNote}.`;
  }
  if (state.needsPlateClear && !plateCleared) {
    return `The printer's last job ended in ${state.code} — confirm the build plate is clear before starting a new print.`;
  }
  if (!expectedTrays.length) return undefined;
  const liveSpools = spoolsOf(status, {}, serial);
  for (const exp of expectedTrays) {
    const live = liveSpools.find((s) => s.trayIndex === exp.trayIndex);
    if (!live || live.empty) {
      return `Slot ${exp.slot} is now empty — the loaded filament changed since this print was staged.`;
    }
    if (!exp.unassigned) {
      if (live.unassigned) {
        return `Slot ${exp.slot} became unassigned since this print was staged — re-stage the print job.`;
      }
      if (exp.material && live.material && live.material.toUpperCase() !== exp.material.toUpperCase()) {
        return `Slot ${exp.slot} now holds ${live.material} instead of ${exp.material} — re-stage the print job.`;
      }
      if (exp.color && live.color && live.color.toLowerCase() !== exp.color.toLowerCase()) {
        return `Slot ${exp.slot} color changed (${exp.color} → ${live.color}) since this print was staged — re-stage the print job.`;
      }
    }
  }
  return undefined;
}

/** Re-verify readiness and trays on a fresh MQTT session, publish `project_file`, and wait for explicit start confirmation. */
async function verifyAndStartBambuProjectFile(
  socket: TLSSocket,
  access: BambuAccess,
  sequenceId: string,
  command: Record<string, unknown>,
  expectedTrays: readonly ExpectedTray[],
  plateCleared: boolean,
  confirmTimeoutMs = CONFIRM_TIMEOUT_MS,
  confirmPollMs = CONFIRM_POLL_MS,
): Promise<StartFailure | undefined> {
  const reqTopic = mqttString(`device/${access.serial}/request`);
  const body = Buffer.from(JSON.stringify(command), "utf8");
  let phase: "checking" | "publishing" | "awaiting_confirm" = "checking";
  let baselineHms = new Set<string>();
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let sendRef: ((pkt: Buffer) => void) | undefined;

  const clearTimers = () => {
    while (timers.length) clearTimeout(timers.pop()!);
  };

  let confirmArmed = false;
  const armConfirm = (finish: (res: StartFailure | undefined) => void) => {
    if (confirmArmed) return;
    confirmArmed = true;
    phase = "awaiting_confirm";
    // Actively poll full status so silent verification drops or state transitions surface promptly.
    const pollAt = Math.max(20, Math.min(confirmPollMs, Math.floor(confirmTimeoutMs / 3)));
    timers.push(setTimeout(() => sendRef?.(mqttPacket(0x30, reqTopic, PUSHALL)), pollAt));
    if (confirmTimeoutMs > pollAt * 2.5) {
      timers.push(setTimeout(() => sendRef?.(mqttPacket(0x30, reqTopic, PUSHALL)), Math.floor(pollAt * 2.5)));
    }
    timers.push(setTimeout(() => finish({ error: UNCONFIRMED_ERROR, code: "unconfirmed" }), confirmTimeoutMs));
  };

  const outcome = await runBambuMqtt<StartFailure | undefined>(socket, access, {
    timeoutMs: Math.max(START_TIMEOUT_MS, confirmTimeoutMs + 5_000),
    onTimeout: () =>
      phase === "awaiting_confirm"
        ? { error: UNCONFIRMED_ERROR, code: "unconfirmed" }
        : { error: "the printer did not acknowledge the print command" },
    onRefused: (reason) => ({ error: reason }),
    onError: () =>
      phase === "awaiting_confirm"
        ? { error: UNCONFIRMED_ERROR, code: "unconfirmed" }
        : { error: "printer closed MQTT connection before confirming" },
    onSubscribed: (send) => {
      sendRef = send;
      send(mqttPacket(0x30, reqTopic, PUSHALL));
    },
    onPuback: (packetId, finish) => {
      if (phase !== "publishing" || packetId !== 2) return;
      armConfirm(finish);
    },
    onReport: (msg, send, finish) => {
      const p = msg.print as Record<string, unknown> | undefined;
      if (!p) return;
      if (phase === "checking") {
        if (p.command === "push_status" && p.msg !== 1 && ("ams" in p || "vt_tray" in p || "vir_slot" in p)) {
          const problem = checkReadyAndTrays(p, expectedTrays, plateCleared, access.serial);
          if (problem) return finish({ error: problem });
          baselineHms = new Set(hmsCodesOf(p.hms));
          phase = "publishing";
          send(mqttPacket(0x32, reqTopic, Buffer.from([0, 2]), body));
          // A1/P1 firmware often skips MQTT PUBACK and echoes `project_file` JSON directly; arm confirmation polling promptly even without PUBACK.
          timers.push(setTimeout(() => armConfirm(finish), 350));
        }
        return;
      }

      const hmsCodes = hmsCodesOf(p.hms);
      if (hmsCodes.includes(HMS_MQTT_VERIFY_FAILED)) {
        clearTimers();
        return finish({ error: MQTT_VERIFY_ERROR, code: "mqtt_verification_failed" });
      }
      if (Array.isArray(p.hms)) {
        for (const item of p.hms) {
          if (!item || typeof item !== "object") continue;
          const { attr, code } = item as { attr?: unknown; code?: unknown };
          if (typeof attr !== "number" || typeof code !== "number") continue;
          const decoded = decodeHmsEntry(attr, code);
          const rawKey = decoded.code.replace(/-/g, "_");
          if (!baselineHms.has(rawKey)) {
            clearTimers();
            return finish({ error: `the printer raised HMS ${decoded.code} while starting the print: ${decoded.message}` });
          }
        }
      }

      if (p.command === "project_file") {
        const seq = String(p.sequence_id ?? "").trim();
        if (seq && seq !== "0" && seq !== sequenceId) return;
        clearTimers();
        const result = typeof p.result === "string" ? p.result.trim().toUpperCase() : "";
        const errCode = typeof p.err_code === "number" ? p.err_code : 0;
        const reason = typeof p.reason === "string" ? p.reason.trim() : "";
        if (result === "SUCCESS" && errCode === 0) {
          return finish(undefined);
        }
        const detail = reason || (errCode ? `error ${errCode}` : result || "REJECTED");
        if (/(verif|auth|sign|permit|denied)/i.test(detail)) {
          return finish({ error: MQTT_VERIFY_ERROR, code: "mqtt_verification_failed" });
        }
        return finish({ error: `the printer refused to start the print (${detail})` });
      }

      if (typeof p.print_error === "number" && p.print_error !== 0) {
        clearTimers();
        return finish({ error: `the printer reported error ${p.print_error} while starting the print` });
      }

      const gcodeState = typeof p.gcode_state === "string" ? p.gcode_state.trim().toUpperCase() : "";
      if (gcodeState === "PREPARE" || gcodeState === "RUNNING") {
        clearTimers();
        return finish(undefined);
      }
    },
  });
  clearTimers();
  return outcome;
}

/** Verify model, preflight safety, readiness, and AMS trays, upload sliced `.gcode.3mf` over FTPS, and start via MQTT. */
export async function sendToBambuPrinter(opts: SendToPrinterOptions): Promise<SendToPrinterResult> {
  const access = opts.transport?.access ?? bambuAccess(opts.printerTarget);
  if ("unavailable" in access) return { ok: false, error: access.unavailable };
  const modelCheck = bambuProfileMatchesSerial(access.serial, opts.printerProfile);
  if (!modelCheck.ok) return { ok: false, error: modelCheck.error };
  const modelSpec = bambuModelSpecFromSerial(access.serial);

  const mqttPort = opts.transport?.mqttPort ?? MQTT_PORT;
  const ftpPort = opts.transport?.ftpPort ?? FTPS_PORT;
  const plateCleared = Boolean(opts.plateCleared);
  const preferredHost = opts.transport?.host ?? access.host;

  return withPrinterLock(access.serial, async () => {
    try {
      // Release any idle persistent MQTT session for this serial so A1's small broker slot pool is free for print submission.
      closeBambuSessions(access.serial);
      const reachOpts = { ...(preferredHost ? { host: preferredHost } : {}), port: mqttPort };
      const statusSocket = await bambuReach(access.serial, reachOpts);
      const host = preferredHost ?? statusSocket?.remoteAddress;
      if (!statusSocket || !host) {
        return { ok: false, error: "The printer did not answer on the network: check that it is powered on and reachable on your LAN." };
      }

      const status = await readBambuStatus(statusSocket, access);
      if ("unavailable" in status && typeof status.unavailable === "string") return { ok: false, error: status.unavailable };

      const inspection = inspectSliced3mf(opts.bytes);
      const preflight = validatePreflightAgainstPrinter(inspection, status, modelSpec);
      if (preflight.authControlRequired) {
        return { ok: false, error: AUTH_CONTROL_PREFLIGHT_ERROR, code: "auth_control_required" };
      }
      if (preflight.errors.length > 0) {
        return { ok: false, error: `Preflight safety check blocked printing: ${preflight.errors.join("; ")}.`, code: "preflight_failed" };
      }

      const preError = checkReadyAndTrays(status, opts.expectedTrays, plateCleared, access.serial);
      if (preError) return { ok: false, error: preError };

      const fileName = remoteFileName(opts.name, opts.plate);
      const remotePath = bambuRemotePath(access.serial, fileName);
      const md5 = createHash("md5").update(opts.bytes).digest("hex");

      await uploadBambuFtps(host, access, remotePath, opts.bytes, ftpPort);

      const amsFields = buildProjectAmsFields(access.serial, opts.amsMapping);
      const subtaskName = opts.name.trim().slice(0, 64) || fileName.replace(/\.gcode\.3mf$/i, "");
      const sequenceId = String(Date.now());
      const command = {
        print: {
          sequence_id: sequenceId,
          command: "project_file",
          param: GCODE_ENTRY,
          project_id: "0",
          profile_id: "0",
          task_id: "0",
          subtask_id: "0",
          subtask_name: subtaskName,
          file: fileName,
          url: bambuProjectFileUrl(access.serial, remotePath),
          md5,
          timelapse: opts.timelapse ?? false,
          bed_type: inspection.bedType ?? "auto",
          bed_leveling: opts.bedLeveling ?? true,
          flow_cali: false,
          vibration_cali: false,
          layer_inspect: false,
          ...amsFields,
        },
      };

      const startSocket = await bambuReach(access.serial, { host, port: mqttPort });
      if (!startSocket) {
        return { ok: false, error: "Lost connection to the printer after uploading the file." };
      }
      const startFailure = await verifyAndStartBambuProjectFile(
        startSocket,
        access,
        sequenceId,
        command,
        opts.expectedTrays,
        plateCleared,
        opts.transport?.confirmTimeoutMs,
        opts.transport?.confirmPollMs,
      );
      if (startFailure) return { ok: false, error: startFailure.error, ...(startFailure.code ? { code: startFailure.code } : {}) };
      BAMBU_PRINTER.invalidate();
      return { ok: true, remotePath, subtaskName, host, md5, serial: access.serial };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

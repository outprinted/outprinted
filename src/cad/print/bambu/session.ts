import { randomBytes } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { perProcess } from "@platform/shared/process.ts";
import { brand } from "../../../shared/built";
import { HMS_MQTT_VERIFY_FAILED, hmsCodesOf } from "./hms";
import {
  type BambuAccess,
  bambuNameOf,
  bambuReach,
  mqttPacket,
  mqttString,
  PUSHALL,
} from "./printer";

/**
 * Persistent, idle-expiring MQTT 3.1.1 over TLS session pool per Bambu
 * printer: avoids repeating the 1–3 s ESP32 TLS handshake on every status poll
 * or control action, continuously merges incoming `push_status` deltas in
 * memory for sub-10 ms reads, and serializes connections so the A1's broker is
 * never flooded with concurrent sockets.
 */

const PORT = 8883;
const CONNECT_TIMEOUT_MS = 10_000;
const PUBLISH_TIMEOUT_MS = 8_000;
const PUSHALL_WAIT_MS = 4_000;
const KEEPALIVE_MS = 25_000;
const IDLE_CLOSE_MS = 120_000;
const MAX_BUFFER = 1024 * 1024;
const PINGREQ = Buffer.from([0xc0, 0]);
const DISCONNECT = Buffer.from([0xe0, 0]);

const NOT_FOUND = "The printer did not answer on the network: it may be off, or on another network than this machine.";
const REFUSED = "The printer refused the access code: check your LAN access code in Inventory or reopen the printer in Bambu Studio.";
const NO_REPORT = "The printer answered, but sent no status.";
const AUTH_REJECTED =
  "The printer rejected this local MQTT control command (HMS 0500-0500-0001-0007). Enable LAN Only Mode + Developer Mode on the printer to allow direct LAN control.";

interface PendingAck {
  sequenceId?: string;
  resolve: (res: { ok: true } | { ok: false; error: string }) => void;
  timer: ReturnType<typeof setTimeout>;
  baselineHms: Set<string>;
}

interface StatusWaiter {
  wantFull: boolean;
  resolve: (status: Record<string, unknown> | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

class BambuMqttSession {
  readonly key: string;
  readonly access: BambuAccess;
  readonly port: number;
  host: string | undefined;

  private socket: TLSSocket | undefined;
  private ready = false;
  private connecting: Promise<{ ok: true } | { ok: false; error: string }> | undefined;
  private buffered: Buffer = Buffer.alloc(0);
  private nextPacketId = 10;
  private keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingAcks = new Map<number, PendingAck>();
  private statusWaiters: StatusWaiter[] = [];

  status: Record<string, unknown> | undefined;
  fullAt = 0;
  updatedAt = 0;

  constructor(key: string, access: BambuAccess, host: string | undefined, port: number) {
    this.key = key;
    this.access = access;
    this.host = host;
    this.port = port;
  }

  private bumpIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
  }

  private write(pkt: Buffer): boolean {
    if (!this.socket || this.socket.destroyed) return false;
    try {
      this.socket.write(pkt);
      return true;
    } catch {
      return false;
    }
  }

  private mergeStatus(incoming: Record<string, unknown>, isFull: boolean) {
    const now = Date.now();
    if (isFull || !this.status) {
      this.status = { ...incoming };
      this.fullAt = now;
    } else {
      const merged: Record<string, unknown> = { ...this.status, ...incoming };
      // Preserve existing AMS tray list when a delta only touches a subset of fields.
      if (incoming.ams && typeof incoming.ams === "object" && this.status.ams && typeof this.status.ams === "object") {
        const prevAms = this.status.ams as Record<string, unknown>;
        const nextAms = incoming.ams as Record<string, unknown>;
        merged.ams = { ...prevAms, ...nextAms };
      }
      if (incoming.device && typeof incoming.device === "object" && this.status.device && typeof this.status.device === "object") {
        merged.device = { ...(this.status.device as Record<string, unknown>), ...(incoming.device as Record<string, unknown>) };
      }
      this.status = merged;
    }
    this.updatedAt = now;
  }

  private failPending(reason: string) {
    for (const [pid, pending] of [...this.pendingAcks.entries()]) {
      this.pendingAcks.delete(pid);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: reason });
    }
    for (const waiter of this.statusWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }

  close() {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const sock = this.socket;
    this.socket = undefined;
    this.ready = false;
    this.buffered = Buffer.alloc(0);
    if (sock && !sock.destroyed) {
      try {
        sock.write(DISCONNECT);
        sock.end();
      } catch {
        sock.destroy();
      }
    }
    this.failPending("The printer closed the MQTT connection.");
    sessions.delete(this.key);
  }

  async ensureConnected(): Promise<{ ok: true } | { ok: false; error: string }> {
    this.bumpIdle();
    if (this.ready && this.socket && !this.socket.destroyed) {
      return { ok: true };
    }
    if (this.connecting) return this.connecting;

    this.connecting = this.connectOnce().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async connectOnce(): Promise<{ ok: true } | { ok: false; error: string }> {
    const sock = await bambuReach(this.access.serial, {
      ...(this.host ? { host: this.host } : {}),
      port: this.port,
    });
    if (!sock) {
      sessions.delete(this.key);
      return { ok: false, error: NOT_FOUND };
    }
    if (bambuNameOf(sock) !== this.access.serial) {
      sock.destroy();
      sessions.delete(this.key);
      return { ok: false, error: NOT_FOUND };
    }
    this.host = this.host ?? sock.remoteAddress ?? undefined;
    this.socket = sock;
    this.buffered = Buffer.alloc(0);

    return new Promise((done) => {
      let settled = false;
      const finishConnect = (res: { ok: true } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (!res.ok) this.close();
        done(res);
      };

      const connectTimer = setTimeout(() => finishConnect({ ok: false, error: NO_REPORT }), CONNECT_TIMEOUT_MS);
      const reqTopic = mqttString(`device/${this.access.serial}/request`);
      const repTopic = mqttString(`device/${this.access.serial}/report`);

      sock.on("data", (chunk: Buffer) => {
        if (this.socket !== sock) return;
        if (this.buffered.length + chunk.length > MAX_BUFFER) {
          finishConnect({ ok: false, error: NO_REPORT });
          this.close();
          return;
        }
        this.buffered = Buffer.concat([this.buffered, chunk]);
        for (;;) {
          if (this.buffered.length < 2) return;
          let length = 0;
          let at = 1;
          for (let shift = 1; ; shift *= 128) {
            if (at >= this.buffered.length) return;
            const b = this.buffered[at++]!;
            length += (b & 127) * shift;
            if (!(b & 128)) break;
            if (at > 4) {
              finishConnect({ ok: false, error: NO_REPORT });
              this.close();
              return;
            }
          }
          if (at + length > MAX_BUFFER) {
            finishConnect({ ok: false, error: NO_REPORT });
            this.close();
            return;
          }
          if (this.buffered.length < at + length) return;
          const head = this.buffered[0]!;
          const body = this.buffered.subarray(at, at + length);
          this.buffered = this.buffered.subarray(at + length);
          const type = head >> 4;

          if (type === 2) {
            // CONNACK
            if (body.length < 2) return finishConnect({ ok: false, error: NO_REPORT });
            const rc = body[1]!;
            if (rc !== 0) {
              return finishConnect({ ok: false, error: rc === 4 || rc === 5 ? REFUSED : `The printer refused the connection (${rc}).` });
            }
            this.write(mqttPacket(0x82, Buffer.from([0, 1]), repTopic, Buffer.from([0])));
          } else if (type === 9) {
            // SUBACK
            if (body.length < 3) return finishConnect({ ok: false, error: NO_REPORT });
            if (body[2] === 0x80) return finishConnect({ ok: false, error: REFUSED });
            this.ready = true;
            this.keepaliveTimer = setInterval(() => {
              if (!this.write(PINGREQ)) this.close();
            }, KEEPALIVE_MS);
            this.write(mqttPacket(0x30, reqTopic, PUSHALL));
            finishConnect({ ok: true });
          } else if (type === 4) {
            // PUBACK
            if (body.length >= 2) {
              const pid = body.readUInt16BE(0);
              const pending = this.pendingAcks.get(pid);
              if (pending) {
                this.pendingAcks.delete(pid);
                clearTimeout(pending.timer);
                pending.resolve({ ok: true });
              }
            }
          } else if (type === 3) {
            // PUBLISH
            const qos = (head >> 1) & 3;
            if (qos === 3 || body.length < 2) {
              finishConnect({ ok: false, error: NO_REPORT });
              this.close();
              return;
            }
            const named = body.readUInt16BE(0);
            const payloadAt = 2 + named + (qos ? 2 : 0);
            if (payloadAt > body.length) {
              finishConnect({ ok: false, error: NO_REPORT });
              this.close();
              return;
            }
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(body.subarray(payloadAt).toString("utf8")) as Record<string, unknown>;
            } catch {
              continue;
            }

            // A1 / P1 firmware echoes command results (`{"system":{...}}` or `{"print":{...}}`) with `sequence_id`
            // without sending an MQTT PUBACK packet; settle matching in-flight commands immediately (~20 ms).
            for (const section of [parsed.system, parsed.print]) {
              if (!section || typeof section !== "object") continue;
              const obj = section as Record<string, unknown>;
              if (obj.command === "push_status") continue;
              const seq = obj.sequence_id !== undefined ? String(obj.sequence_id).trim() : "";
              if (!seq) continue;
              for (const [pid, pending] of [...this.pendingAcks.entries()]) {
                if (pending.sequenceId !== seq) continue;
                this.pendingAcks.delete(pid);
                clearTimeout(pending.timer);
                const result = String(obj.result ?? "").trim().toLowerCase();
                const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim() : "";
                if (result === "failed" || result === "fail" || (result && result !== "success" && result !== "ok")) {
                  pending.resolve({ ok: false, error: reason ? `Printer rejected command: ${reason}` : `Printer rejected command (${result}).` });
                } else {
                  pending.resolve({ ok: true });
                }
              }
            }

            const p = parsed.print as Record<string, unknown> | undefined;
            if (!p || p.command !== "push_status") continue;

            // Detect immediate Authorization Control refusal on any in-flight command.
            const codes = hmsCodesOf(p.hms);
            if (codes.includes(HMS_MQTT_VERIFY_FAILED)) {
              for (const [pid, pending] of [...this.pendingAcks.entries()]) {
                if (!pending.baselineHms.has(HMS_MQTT_VERIFY_FAILED)) {
                  this.pendingAcks.delete(pid);
                  clearTimeout(pending.timer);
                  pending.resolve({ ok: false, error: AUTH_REJECTED });
                }
              }
            }

            const hasCore = "ams" in p || "vt_tray" in p || "vir_slot" in p || "gcode_state" in p;
            const isFull = p.msg !== 1 && hasCore;
            this.mergeStatus(p, isFull);

            const remaining: StatusWaiter[] = [];
            for (const w of this.statusWaiters.splice(0)) {
              if (!w.wantFull || isFull) {
                clearTimeout(w.timer);
                w.resolve(this.status ?? null);
              } else {
                remaining.push(w);
              }
            }
            this.statusWaiters.push(...remaining);
          }
        }
      });

      sock.once("error", () => {
        finishConnect({ ok: false, error: NO_REPORT });
        if (this.socket === sock) this.close();
      });
      sock.once("close", () => {
        finishConnect({ ok: false, error: NO_REPORT });
        if (this.socket === sock) this.close();
      });

      const flags = 0x80 | 0x40 | 0x02;
      this.write(
        mqttPacket(
          0x10,
          mqttString("MQTT"),
          Buffer.from([4, flags, 0, 60]),
          mqttString(`${brand().id}-${randomBytes(4).toString("hex")}`),
          mqttString("bblp"),
          mqttString(this.access.code),
        ),
      );
    });
  }

  async readStatus(opts: { forcePushall?: boolean; waitMs?: number } = {}): Promise<{ status: Record<string, unknown>; host: string } | { unavailable: string }> {
    const conn = await this.ensureConnected();
    if (!conn.ok) return { unavailable: conn.error };
    this.bumpIdle();

    const now = Date.now();
    if (this.status && this.fullAt > 0 && (!opts.forcePushall || now - this.fullAt < 2_500)) {
      return { status: this.status, host: this.host ?? "" };
    }

    if (opts.forcePushall && this.fullAt > 0) {
      const reqTopic = mqttString(`device/${this.access.serial}/request`);
      this.write(mqttPacket(0x30, reqTopic, PUSHALL));
    }

    const waitMs = opts.waitMs ?? (this.status ? PUSHALL_WAIT_MS : CONNECT_TIMEOUT_MS);
    const updated = await new Promise<Record<string, unknown> | null>((resolve) => {
      const waiter: StatusWaiter = {
        wantFull: true,
        resolve,
        timer: setTimeout(() => {
          const idx = this.statusWaiters.indexOf(waiter);
          if (idx >= 0) this.statusWaiters.splice(idx, 1);
          resolve(this.status ?? null);
        }, waitMs),
      };
      this.statusWaiters.push(waiter);
    });

    if (!updated) return { unavailable: NO_REPORT };
    return { status: updated, host: this.host ?? "" };
  }

  async publish(payload: Record<string, unknown>, timeoutMs = PUBLISH_TIMEOUT_MS): Promise<{ ok: true } | { ok: false; error: string }> {
    const conn = await this.ensureConnected();
    if (!conn.ok) return conn;
    this.bumpIdle();

    const pid = this.nextPacketId;
    this.nextPacketId = this.nextPacketId >= 65_000 ? 10 : this.nextPacketId + 1;
    const reqTopic = mqttString(`device/${this.access.serial}/request`);
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const baselineHms = new Set(hmsCodesOf(this.status?.hms));
    const inner = (payload.system ?? payload.print) as Record<string, unknown> | undefined;
    const sequenceId = inner?.sequence_id !== undefined ? String(inner.sequence_id).trim() : undefined;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(pid);
        resolve({ ok: false, error: "The printer did not acknowledge the command in time." });
      }, timeoutMs);
      this.pendingAcks.set(pid, { sequenceId, resolve, timer, baselineHms });
      const ok = this.write(mqttPacket(0x32, reqTopic, Buffer.from([(pid >> 8) & 255, pid & 255]), body));
      if (!ok) {
        this.pendingAcks.delete(pid);
        clearTimeout(timer);
        this.close();
        resolve({ ok: false, error: "Lost connection to the printer while sending the command." });
      }
    });
  }

  /** Apply an optimistic local light patch until the printer echoes its updated `lights_report`. */
  patchLight(on: boolean) {
    if (!this.status) return;
    const existing = Array.isArray(this.status.lights_report)
      ? (this.status.lights_report as Array<Record<string, unknown>>)
      : [];
    const others = existing.filter((l) => l?.node !== "chamber_light");
    this.status = {
      ...this.status,
      lights_report: [...others, { node: "chamber_light", mode: on ? "on" : "off" }],
    };
    this.updatedAt = Date.now();
  }
}

const sessions = perProcess("bambu-mqtt-sessions", () => new Map<string, BambuMqttSession>());

function sessionFor(access: BambuAccess, host?: string, port = PORT, scope = ""): BambuMqttSession {
  const effectiveHost = host ?? access.host ?? "";
  const key = `${access.serial.toUpperCase()}:${access.code}:${effectiveHost}:${port}:${scope}`;
  let existing = sessions.get(key);
  if (!existing) {
    // Close any superseded session for the same serial with old credentials/host/scope.
    for (const [k, s] of [...sessions.entries()]) {
      if (k.startsWith(`${access.serial.toUpperCase()}:`) && k !== key) s.close();
    }
    existing = new BambuMqttSession(key, access, host ?? access.host, port);
    sessions.set(key, existing);
  }
  return existing;
}

/** Read live status from the printer's persistent MQTT session (sub-10 ms once connected). */
export function getBambuLiveStatus(
  access: BambuAccess,
  opts: { host?: string; port?: number; forcePushall?: boolean; scope?: string } = {},
): Promise<{ status: Record<string, unknown>; host: string } | { unavailable: string }> {
  return sessionFor(access, opts.host, opts.port, opts.scope).readStatus({ forcePushall: opts.forcePushall });
}

/** Publish a QoS-1 MQTT control payload over the printer's persistent MQTT session (~50–150 ms once connected). */
export function publishBambuCommand(
  access: BambuAccess,
  payload: Record<string, unknown>,
  opts: { host?: string; port?: number; timeoutMs?: number; patchLight?: boolean; scope?: string } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const session = sessionFor(access, opts.host, opts.port, opts.scope);
  return session.publish(payload, opts.timeoutMs).then((res) => {
    if (res.ok && opts.patchLight !== undefined) session.patchLight(opts.patchLight);
    return res;
  });
}

/** Close one or all persistent MQTT sessions (sending clean MQTT DISCONNECT). */
export function closeBambuSessions(serial?: string): void {
  const clean = serial?.trim().toUpperCase();
  for (const [key, session] of [...sessions.entries()]) {
    if (!clean || key.startsWith(`${clean}:`)) session.close();
  }
}

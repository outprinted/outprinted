import type { HmsIssue, PrintSpeedMode } from "../../../shared/printJob";
import { BAMBU_FILAMENTS } from "../printers";
import { findSpool, type Spool } from "../spools";
import { decodeHmsList, HMS_MQTT_VERIFY_FAILED, hmsCodesOf } from "./hms";
import {
  AMS_3H_TRAY_COUNT,
  AMS_3H_TRAY_FIRST,
  AMS_3H_UNIT_ID,
  AMS_HT_FIRST_ID,
  EXTERNAL_TRAY_LEFT,
  EXTERNAL_TRAY_RIGHT,
  MATERIAL_TEMP_DEFAULTS,
} from "./models";
import {
  type BambuAccess,
  bambuAccess,
  bambuReach,
  bambuSessionScope,
  bambuStateOf,
  mqttPacket,
  mqttString,
  PUSHALL,
  runBambuMqtt,
  spoolsOf,
} from "./printer";
import { markPrintRunCanceled } from "./runs";
import { withPrinterLock } from "./send";
import { getBambuLiveStatus, publishBambuCommand } from "./session";

/**
 * Active Bambu LAN printer control over MQTT 3.1.1 TLS: job pause, resume,
 * cancel, per-object skipping, print speed presets, HMS error clearing with
 * readback verification, manual AMS filament slot declaration, and AMS RFID
 * re-read, serialized per printer serial.
 */

const MQTT_PORT = 8883;
const CONTROL_TIMEOUT_MS = 12_000;
const READBACK_TIMEOUT_MS = 8_000;
const READBACK_POLL_MS = 1_200;

const SPEED_PARAMS: Readonly<Record<PrintSpeedMode, string>> = {
  silent: "1",
  standard: "2",
  sport: "3",
  ludicrous: "4",
};

const ACTIVE_STATES = new Set(["RUNNING", "PAUSE", "PREPARE"]);
const IDLE_STATES = new Set(["IDLE", "FINISH", "FAILED"]);

interface ControlTransport {
  host?: string;
  mqttPort?: number;
  access?: BambuAccess;
  timeoutMs?: number;
  readbackTimeoutMs?: number;
  readbackPollMs?: number;
}

export interface ControlTarget {
  printer?: string;
  transport?: ControlTransport;
}

export type ControlResult<T extends Record<string, unknown> = Record<string, unknown>> =
  | ({ ok: true; message: string } & T)
  | { ok: false; error: string };

const AUTH_REJECTED =
  "The printer rejected this local MQTT control command (HMS 0500-0500-0001-0007). Enable LAN Only Mode + Developer Mode on the printer to allow direct LAN control.";

/** Execute an MQTT control action inside the printer's per-serial lock, reusing the persistent MQTT session for real printers. */
async function withMqttControl<T extends Record<string, unknown>>(
  target: ControlTarget | undefined,
  fn: (access: BambuAccess, host: string | undefined, port: number) => Promise<ControlResult<T>>,
): Promise<ControlResult<T>> {
  const access = target?.transport?.access ?? bambuAccess(target?.printer);
  if ("unavailable" in access) return { ok: false, error: access.unavailable };
  const port = target?.transport?.mqttPort ?? MQTT_PORT;
  const preferredHost = target?.transport?.host ?? access.host;

  return withPrinterLock(access.serial, async () => {
    try {
      return await fn(access, preferredHost, port);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

/**
 * Validate `precheck` against live `push_status`, publish one QoS-1 command,
 * and optionally poll for post-command `push_status` readback. Uses the
 * persistent MQTT session when no loopback transport override is given
 * (~50–150 ms with zero extra TLS handshake), or a single direct socket in tests.
 */
async function sendCheckedCommand<T extends Record<string, unknown>>(
  access: BambuAccess,
  host: string | undefined,
  port: number,
  opts: {
    useDirectSocket?: boolean;
    skipPrecheck?: boolean;
    patchLight?: boolean;
    timeoutMs?: number;
    readbackTimeoutMs?: number;
    readbackPollMs?: number;
    precheck: (status: Record<string, unknown>) => string | null;
    buildPayload: (status: Record<string, unknown>, seq: string) => Record<string, unknown>;
    /** Called on each post-PUBACK status report; return non-undefined to finish readback early. */
    onReadback?: (status: Record<string, unknown>, initial: Record<string, unknown>) => ControlResult<T> | undefined;
    /** Result returned immediately on PUBACK when no readback polling is needed. */
    onAck?: (initial: Record<string, unknown>) => ControlResult<T>;
    /** Result returned if readback window expires without early resolution. */
    onReadbackTimeout?: (initial: Record<string, unknown>, last: Record<string, unknown> | undefined) => ControlResult<T>;
  },
): Promise<ControlResult<T>> {
  const seq = String(Date.now() % 1_000_000);

  if (!opts.useDirectSocket) {
    const scope = bambuSessionScope();
    let initialStatus: Record<string, unknown> = {};
    if (!opts.skipPrecheck) {
      const live = await getBambuLiveStatus(access, { ...(host ? { host } : {}), port, scope });
      if ("unavailable" in live) return { ok: false, error: live.unavailable };
      initialStatus = live.status;
      const problem = opts.precheck(initialStatus);
      if (problem) return { ok: false, error: problem };
    }
    const payload = opts.buildPayload(initialStatus, seq);
    const pub = await publishBambuCommand(access, payload, {
      ...(host ? { host } : {}),
      port,
      timeoutMs: opts.timeoutMs,
      patchLight: opts.patchLight,
      scope,
    });
    if (!pub.ok) return pub;
    if (!opts.onReadback) {
      return opts.onAck ? opts.onAck(initialStatus) : ({ ok: true, message: "Command accepted." } as ControlResult<T>);
    }

    const readbackTimeout = opts.readbackTimeoutMs ?? READBACK_TIMEOUT_MS;
    const readbackPoll = opts.readbackPollMs ?? READBACK_POLL_MS;
    const deadline = Date.now() + readbackTimeout;
    let lastStatus: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(readbackPoll, Math.max(50, deadline - Date.now()))));
      const refreshed = await getBambuLiveStatus(access, { ...(host ? { host } : {}), port, forcePushall: true, scope });
      if ("unavailable" in refreshed) continue;
      lastStatus = refreshed.status;
      const resolved = opts.onReadback(refreshed.status, initialStatus);
      if (resolved) return resolved;
    }
    return opts.onReadbackTimeout
      ? opts.onReadbackTimeout(initialStatus, lastStatus)
      : ({ ok: false, error: "The printer did not confirm the updated state." } as ControlResult<T>);
  }

  const socket = await bambuReach(access.serial, { ...(host ? { host } : {}), port });
  if (!socket) return { ok: false, error: "Could not reach the printer over MQTT." };

  const reqTopic = mqttString(`device/${access.serial}/request`);
  let phase: "checking" | "publishing" | "readback" = "checking";
  let initialStatus: Record<string, unknown> | undefined;
  let lastStatus: Record<string, unknown> | undefined;
  let baselineHms = new Set<string>();
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  let sendRef: ((pkt: Buffer) => void) | undefined;

  const clearTimers = () => {
    while (timers.length) clearTimeout(timers.pop()!);
  };

  const readbackTimeout = opts.readbackTimeoutMs ?? READBACK_TIMEOUT_MS;
  const readbackPoll = opts.readbackPollMs ?? READBACK_POLL_MS;
  const totalTimeout = Math.max(opts.timeoutMs ?? CONTROL_TIMEOUT_MS, readbackTimeout + 4_000);

  const outcome = await runBambuMqtt<ControlResult<T>>(socket, access, {
    timeoutMs: totalTimeout,
    onTimeout: () => {
      if (phase === "readback" && opts.onReadbackTimeout && initialStatus) {
        return opts.onReadbackTimeout(initialStatus, lastStatus);
      }
      return { ok: false, error: "The printer did not acknowledge the command in time." };
    },
    onRefused: (reason) => ({ ok: false, error: reason }),
    onError: () => ({ ok: false, error: "The printer closed the MQTT connection before completing the command." }),
    onSubscribed: (send) => {
      sendRef = send;
      send(mqttPacket(0x30, reqTopic, PUSHALL));
    },
    onPuback: (packetId, finish) => {
      if (phase !== "publishing" || packetId !== 2 || !initialStatus) return;
      if (!opts.onReadback) {
        clearTimers();
        return finish(opts.onAck ? opts.onAck(initialStatus) : ({ ok: true, message: "Command accepted." } as ControlResult<T>));
      }
      phase = "readback";
      const firstPoll = Math.max(25, Math.min(readbackPoll, Math.floor(readbackTimeout / 3)));
      timers.push(setTimeout(() => sendRef?.(mqttPacket(0x30, reqTopic, PUSHALL)), firstPoll));
      if (readbackTimeout > firstPoll * 2.2) {
        timers.push(setTimeout(() => sendRef?.(mqttPacket(0x30, reqTopic, PUSHALL)), Math.floor(firstPoll * 2.2)));
      }
      timers.push(
        setTimeout(() => {
          clearTimers();
          finish(
            opts.onReadbackTimeout
              ? opts.onReadbackTimeout(initialStatus!, lastStatus)
              : ({ ok: false, error: "The printer did not confirm the updated state." } as ControlResult<T>),
          );
        }, readbackTimeout),
      );
    },
    onReport: (msg, send, finish) => {
      const p = msg.print as Record<string, unknown> | undefined;
      if (!p) return;

      if (phase === "checking") {
        if (p.command === "push_status" && p.msg !== 1 && ("gcode_state" in p || "ams" in p || "vt_tray" in p || "vir_slot" in p)) {
          initialStatus = p;
          const problem = opts.precheck(p);
          if (problem) return finish({ ok: false, error: problem });
          baselineHms = new Set(hmsCodesOf(p.hms));
          const payload = opts.buildPayload(p, seq);
          const body = Buffer.from(JSON.stringify(payload), "utf8");
          phase = "publishing";
          send(mqttPacket(0x32, reqTopic, Buffer.from([0, 2]), body));
        }
        return;
      }

      const codes = hmsCodesOf(p.hms);
      if (codes.includes(HMS_MQTT_VERIFY_FAILED) && !baselineHms.has(HMS_MQTT_VERIFY_FAILED)) {
        clearTimers();
        return finish({ ok: false, error: AUTH_REJECTED });
      }

      if (phase === "readback" && p.command === "push_status" && p.msg !== 1 && initialStatus && opts.onReadback) {
        lastStatus = p;
        const resolved = opts.onReadback(p, initialStatus);
        if (resolved) {
          clearTimers();
          return finish(resolved);
        }
      }
    },
  });
  clearTimers();
  return outcome;
}

/** Pause the currently running print job. */
export function pauseBambuPrint(target?: ControlTarget): Promise<ControlResult<{ state: string }>> {
  return withMqttControl(target, (access, host, port) =>
    sendCheckedCommand(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      timeoutMs: target?.transport?.timeoutMs,
      precheck: (status) => {
        const st = bambuStateOf(status, access.serial);
        if (st?.code !== "RUNNING") {
          return `Cannot pause: printer is ${st?.code ?? "unknown"} (only RUNNING jobs can be paused).`;
        }
        return null;
      },
      buildPayload: (_status, seq) => ({ print: { sequence_id: seq, command: "pause", param: "" } }),
      onAck: () => ({ ok: true, state: "PAUSE", message: "Pause command acknowledged by the printer." }),
    }),
  );
}

/** Resume a paused print job (refusing if a fatal HMS error is active). */
export function resumeBambuPrint(target?: ControlTarget): Promise<ControlResult<{ state: string }>> {
  return withMqttControl(target, (access, host, port) =>
    sendCheckedCommand(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      timeoutMs: target?.transport?.timeoutMs,
      precheck: (status) => {
        const st = bambuStateOf(status, access.serial);
        if (st?.code !== "PAUSE") {
          return `Cannot resume: printer is ${st?.code ?? "unknown"} (only PAUSE jobs can be resumed).`;
        }
        const fatal = st.hms?.find((h) => h.severity === "fatal");
        if (fatal) {
          return `Cannot resume while fatal HMS alert ${fatal.code} is active: ${fatal.message}.`;
        }
        return null;
      },
      buildPayload: (_status, seq) => ({ print: { sequence_id: seq, command: "resume", param: "" } }),
      onAck: () => ({ ok: true, state: "RUNNING", message: "Resume command acknowledged by the printer." }),
    }),
  );
}

/** Cancel (stop) the active print job. */
export function cancelBambuPrint(target?: ControlTarget): Promise<ControlResult<{ state: string }>> {
  return withMqttControl(target, (access, host, port) =>
    sendCheckedCommand(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      timeoutMs: target?.transport?.timeoutMs,
      precheck: (status) => {
        const st = bambuStateOf(status, access.serial);
        if (!st || !ACTIVE_STATES.has(st.code)) {
          return `No active print to cancel (printer state: ${st?.code ?? "unknown"}).`;
        }
        return null;
      },
      buildPayload: (_status, seq) => ({ print: { sequence_id: seq, command: "stop", param: "" } }),
      onAck: () => {
        markPrintRunCanceled(access.serial);
        return { ok: true, state: "FAILED", message: "Stop command acknowledged by the printer." };
      },
    }),
  );
}

/** Skip one or more object `identify_id`s during a running or paused multi-object print. */
export function skipBambuObjects(
  objectIds: readonly number[],
  target?: ControlTarget,
): Promise<ControlResult<{ skipped: number[] }>> {
  const clean = [...new Set(objectIds.filter((n) => Number.isInteger(n) && n > 0))];
  if (!clean.length) return Promise.resolve({ ok: false, error: "Provide at least one positive integer object ID to skip." });
  return withMqttControl(target, (access, host, port) =>
    sendCheckedCommand(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      timeoutMs: target?.transport?.timeoutMs,
      precheck: (status) => {
        const st = bambuStateOf(status, access.serial);
        if (st?.code !== "RUNNING" && st?.code !== "PAUSE") {
          return `Cannot skip objects: printer is ${st?.code ?? "unknown"} (requires a RUNNING or PAUSE job).`;
        }
        return null;
      },
      buildPayload: (_status, seq) => ({
        print: {
          sequence_id: seq,
          command: "skip_objects",
          timestamp: Math.floor(Date.now() / 1000),
          obj_list: clean,
        },
      }),
      onAck: () => ({
        ok: true,
        skipped: clean,
        message: `Skip-objects command acknowledged for ID${clean.length === 1 ? "" : "s"} ${clean.join(", ")}.`,
      }),
    }),
  );
}

/** Change print speed mode (`silent`, `standard`, `sport`, `ludicrous`). */
export function setBambuPrintSpeed(
  mode: PrintSpeedMode,
  target?: ControlTarget,
): Promise<ControlResult<{ speed: PrintSpeedMode }>> {
  const param = SPEED_PARAMS[mode];
  if (!param) return Promise.resolve({ ok: false, error: `Unknown speed mode "${String(mode)}".` });
  return withMqttControl(target, (access, host, port) =>
    sendCheckedCommand(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      skipPrecheck: true,
      timeoutMs: target?.transport?.timeoutMs,
      precheck: () => null,
      buildPayload: (_status, seq) => ({ print: { sequence_id: seq, command: "print_speed", param } }),
      onAck: () => ({ ok: true, speed: mode, message: `Print speed set to ${mode}.` }),
    }),
  );
}

/** Clear active HMS / print errors once and read back fresh status to report cleared vs remaining codes. */
export function clearBambuHmsErrors(
  target?: ControlTarget,
): Promise<ControlResult<{ status: "cleared" | "still_present" | "unconfirmed"; cleared: HmsIssue[]; remaining: HmsIssue[] }>> {
  return withMqttControl(target, (access, host, port) =>
    sendCheckedCommand<{ status: "cleared" | "still_present" | "unconfirmed"; cleared: HmsIssue[]; remaining: HmsIssue[] }>(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      timeoutMs: target?.transport?.timeoutMs,
      readbackTimeoutMs: target?.transport?.readbackTimeoutMs,
      readbackPollMs: target?.transport?.readbackPollMs,
      precheck: () => null,
      buildPayload: (status, seq) => ({
        print: {
          sequence_id: seq,
          command: "clean_print_error",
          subtask_id: typeof status.subtask_id === "string" && status.subtask_id ? status.subtask_id : "0",
          print_error: typeof status.print_error === "number" ? status.print_error : 0,
        },
      }),
      onReadback: (fresh, initial) => {
        const before = decodeHmsList(initial.hms);
        const after = decodeHmsList(fresh.hms);
        const afterCodes = new Set(after.map((h) => h.code));
        const cleared = before.filter((h) => !afterCodes.has(h.code));
        if (after.length === 0) {
          return {
            ok: true,
            status: "cleared",
            cleared,
            remaining: [],
            message: cleared.length
              ? `Cleared ${cleared.length} HMS alert${cleared.length === 1 ? "" : "s"}; no active errors remain.`
              : "No active HMS alerts remain.",
          };
        }
        return undefined;
      },
      onReadbackTimeout: (initial, last) => {
        const before = decodeHmsList(initial.hms);
        if (!last) {
          return {
            ok: true,
            status: "unconfirmed",
            cleared: [],
            remaining: before,
            message: "Clear command sent, but the printer did not send a fresh confirmation report.",
          };
        }
        const after = decodeHmsList(last.hms);
        const afterCodes = new Set(after.map((h) => h.code));
        const cleared = before.filter((h) => !afterCodes.has(h.code));
        return {
          ok: true,
          status: after.length === 0 ? "cleared" : "still_present",
          cleared,
          remaining: after,
          message:
            after.length === 0
              ? "HMS alerts cleared."
              : `Remaining HMS alert${after.length === 1 ? "" : "s"}: ${after.map((h) => `${h.code} (${h.message})`).join("; ")}.`,
        };
      },
    }),
  );
}

/** Resolve a slot label (e.g. "1", "A3", "B2", "HT-A", "3H-4", "external", "external-left", "external-right") into `(amsId, trayId, trayIndex)`. */
function parseSlotAddress(slot: string, liveSpools: readonly Spool[] = []): { amsId: number; trayId: number; trayIndex: number; label: string } | null {
  const fromLive = findSpool(slot, liveSpools);
  if (fromLive && fromLive.amsId !== undefined && fromLive.localTrayId !== undefined && fromLive.trayIndex !== undefined) {
    return { amsId: fromLive.amsId, trayId: fromLive.localTrayId, trayIndex: fromLive.trayIndex, label: fromLive.slot };
  }
  const clean = slot.trim().replace(/^slot\s+/i, "").toLowerCase();
  if (!clean) return null;
  if (clean === "external" || clean === "ext" || clean === "holder" || clean === "external-left" || clean === "left" || clean === "254") {
    return { amsId: EXTERNAL_TRAY_LEFT, trayId: 0, trayIndex: EXTERNAL_TRAY_LEFT, label: clean.includes("left") ? "external-left" : "external" };
  }
  if (clean === "external-right" || clean === "right" || clean === "255") {
    return { amsId: EXTERNAL_TRAY_RIGHT, trayId: 0, trayIndex: EXTERNAL_TRAY_RIGHT, label: "external-right" };
  }
  const singleNum = /^([1-4])$/.exec(clean);
  if (singleNum) {
    const t = Number(singleNum[1]) - 1;
    return { amsId: 0, trayId: t, trayIndex: t, label: singleNum[1]! };
  }
  const letterSlot = /^([a-d])([1-4])$/.exec(clean);
  if (letterSlot) {
    const u = letterSlot[1]!.charCodeAt(0) - 97;
    const t = Number(letterSlot[2]) - 1;
    return { amsId: u, trayId: t, trayIndex: u * 4 + t, label: `${letterSlot[1]!.toUpperCase()}${letterSlot[2]}` };
  }
  const htSlot = /^ht-?([a-h])$/.exec(clean);
  if (htSlot) {
    const idx = htSlot[1]!.charCodeAt(0) - 97;
    const amsId = AMS_HT_FIRST_ID + idx;
    return { amsId, trayId: 0, trayIndex: amsId, label: `HT-${htSlot[1]!.toUpperCase()}` };
  }
  const rackSlot = /^3h-?([1-9])$/.exec(clean);
  if (rackSlot) {
    const idx = Number(rackSlot[1]) - 1;
    if (idx < AMS_3H_TRAY_COUNT) {
      return { amsId: AMS_3H_UNIT_ID, trayId: idx, trayIndex: AMS_3H_TRAY_FIRST + idx, label: `3H-${idx + 1}` };
    }
  }
  return null;
}

export interface SetAmsSlotRequest {
  /** Slot label ("1", "A3", "HT-A", "3H-1", "external", "external-left", "external-right"). */
  slot: string;
  /** Material family or preset name (e.g. "PLA", "PETG", "Generic PETG", "Bambu PLA Basic"). */
  material?: string;
  /** Optional explicit Bambu `tray_info_idx` (e.g. "GFL99", "GFA00"). */
  trayInfoIdx?: string;
  /** Hex color ("#RRGGBB" or "RRGGBB"); required unless `clear: true`. */
  color?: string;
  nozzleTempMin?: number;
  nozzleTempMax?: number;
  /** Clear / reset the slot assignment. */
  clear?: boolean;
}

function resolveFilamentDeclaration(req: SetAmsSlotRequest): { trayType: string; trayInfoIdx: string; tempMin: number; tempMax: number } | { error: string } {
  if (req.clear) {
    return { trayType: "", trayInfoIdx: "", tempMin: 0, tempMax: 0 };
  }
  const rawMat = (req.material ?? "").trim();
  if (!rawMat && !req.trayInfoIdx) {
    return { error: "Specify a material (e.g. PLA, PETG, TPU, ASA, Generic PETG) or pass clear: true." };
  }

  // Match known Bambu/Generic filament presets first so tray_info_idx matches what OrcaSlicer emits.
  const lower = rawMat.toLowerCase();
  const known = BAMBU_FILAMENTS.find(
    (f) =>
      f.bambuPreset.toLowerCase() === lower ||
      f.generic.toLowerCase() === lower ||
      f.material.toLowerCase() === lower ||
      f.type.toLowerCase() === lower ||
      (req.trayInfoIdx && (f.bambu.toLowerCase() === req.trayInfoIdx.toLowerCase() || f.genericId.toLowerCase() === req.trayInfoIdx.toLowerCase())),
  );

  let trayType = known?.type ?? rawMat.replace(/^(?:bambu|generic)\s+/i, "").split(/\s+/)[0]!.toUpperCase();
  if (lower.includes("tpu") && lower.includes("ams")) trayType = "TPU-AMS";
  const defaults = MATERIAL_TEMP_DEFAULTS[trayType] ?? MATERIAL_TEMP_DEFAULTS[trayType.split("-")[0]!] ?? { min: 190, max: 230, ceiling: 300, genericId: "GFL99" };

  let trayInfoIdx = req.trayInfoIdx?.trim() ?? "";
  if (!trayInfoIdx) {
    if (known) {
      trayInfoIdx = lower.startsWith("bambu") ? known.bambu : known.genericId;
    } else {
      trayInfoIdx = defaults.genericId;
    }
  }

  const tempMin = req.nozzleTempMin ?? defaults.min;
  const tempMax = req.nozzleTempMax ?? defaults.max;
  if (!Number.isInteger(tempMin) || !Number.isInteger(tempMax) || tempMin < 150 || tempMax > 350 || tempMin > tempMax) {
    return { error: `Invalid nozzle temperature range (${tempMin}–${tempMax}°C): expected integers with 150 <= min <= max <= 350.` };
  }
  return { trayType, trayInfoIdx, tempMin, tempMax };
}

function normalizeHexRgba(raw?: string): string | null {
  if (!raw) return null;
  const clean = raw.trim().replace(/^#/, "").toUpperCase();
  if (/^[0-9A-F]{6}$/.test(clean)) return `${clean}FF`;
  if (/^[0-9A-F]{8}$/.test(clean)) return clean;
  return null;
}

/**
 * Declare or clear the filament loaded in an AMS or external slot (for
 * third-party spools without RFID), verifying idle state before sending and
 * polling fresh status to confirm the slot updated.
 */
export function setBambuAmsSlot(
  req: SetAmsSlotRequest,
  target?: ControlTarget,
): Promise<
  ControlResult<{
    status: "applied" | "unchanged" | "mismatch" | "unconfirmed";
    slot: string;
    amsId: number;
    trayId: number;
    declaration: "manual";
    previous?: Spool;
    current?: Spool;
  }>
> {
  const decl = resolveFilamentDeclaration(req);
  if ("error" in decl) return Promise.resolve({ ok: false, error: decl.error });
  const trayColor = req.clear ? "00000000" : normalizeHexRgba(req.color ?? "#FFFFFF");
  if (!trayColor) {
    return Promise.resolve({ ok: false, error: `Invalid hex color "${req.color}": expected #RRGGBB (e.g. #1A1A1A).` });
  }
  const wantedHex = req.clear ? undefined : `#${trayColor.slice(0, 6).toLowerCase()}`;

  return withMqttControl(target, (access, host, port) => {
    let resolvedAddr: { amsId: number; trayId: number; trayIndex: number; label: string } | null = null;
    let previousSpool: Spool | undefined;

    return sendCheckedCommand<{
      status: "applied" | "unchanged" | "mismatch" | "unconfirmed";
      slot: string;
      amsId: number;
      trayId: number;
      declaration: "manual";
      previous?: Spool;
      current?: Spool;
    }>(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      timeoutMs: target?.transport?.timeoutMs,
      readbackTimeoutMs: target?.transport?.readbackTimeoutMs,
      readbackPollMs: target?.transport?.readbackPollMs,
      precheck: (status) => {
        const st = bambuStateOf(status, access.serial);
        if (!st || !IDLE_STATES.has(st.code)) {
          return `Cannot edit AMS slot while printer is ${st?.code ?? "busy"} (printer must be IDLE, FINISH, or FAILED).`;
        }
        const liveSpools = spoolsOf(status, {}, access.serial);
        resolvedAddr = parseSlotAddress(req.slot, liveSpools);
        if (!resolvedAddr) return `Unknown slot "${req.slot}": use 1–4, A1–D4, HT-A, 3H-1..3H-9, external, external-left, or external-right.`;
        previousSpool = liveSpools.find((s) => s.trayIndex === resolvedAddr!.trayIndex);
        return null;
      },
      buildPayload: (_status, seq) => ({
        print: {
          sequence_id: seq,
          command: "ams_filament_setting",
          ams_id: resolvedAddr!.amsId,
          tray_id: resolvedAddr!.trayId,
          tray_info_idx: decl.trayInfoIdx,
          tray_color: trayColor,
          nozzle_temp_min: decl.tempMin,
          nozzle_temp_max: decl.tempMax,
          tray_type: decl.trayType,
        },
      }),
      onReadback: (fresh) => {
        const live = spoolsOf(fresh, {}, access.serial).find((s) => s.trayIndex === resolvedAddr!.trayIndex);
        const matches = req.clear
          ? !live || Boolean(live.empty || live.unassigned)
          : Boolean(
              live &&
                live.material?.toUpperCase() === decl.trayType.toUpperCase() &&
                (!wantedHex || !live.color || live.color.toLowerCase() === wantedHex),
            );
        if (!matches) return undefined;
        const alreadyMatched = req.clear
          ? !previousSpool || Boolean(previousSpool.empty || previousSpool.unassigned)
          : Boolean(
              previousSpool &&
                previousSpool.material?.toUpperCase() === decl.trayType.toUpperCase() &&
                (!wantedHex || previousSpool.color?.toLowerCase() === wantedHex),
            );
        const status = alreadyMatched ? "unchanged" : "applied";
        return {
          ok: true,
          status,
          slot: resolvedAddr!.label,
          amsId: resolvedAddr!.amsId,
          trayId: resolvedAddr!.trayId,
          declaration: "manual" as const,
          ...(previousSpool ? { previous: previousSpool } : {}),
          ...(live ? { current: live } : {}),
          message: req.clear
            ? `Slot ${resolvedAddr!.label} cleared (${status}).`
            : `Slot ${resolvedAddr!.label} set to ${decl.trayType} ${wantedHex} (${status}, manual declaration).`,
        };
      },
      onReadbackTimeout: (_initial, last) => {
        const live = last ? spoolsOf(last, {}, access.serial).find((s) => s.trayIndex === resolvedAddr!.trayIndex) : undefined;
        const status = last ? "mismatch" : "unconfirmed";
        return {
          ok: true,
          status,
          slot: resolvedAddr!.label,
          amsId: resolvedAddr!.amsId,
          trayId: resolvedAddr!.trayId,
          declaration: "manual" as const,
          ...(previousSpool ? { previous: previousSpool } : {}),
          ...(live ? { current: live } : {}),
          message:
            status === "mismatch"
              ? `Slot ${resolvedAddr!.label} reported different filament after update — verify on the printer.`
              : `Slot ${resolvedAddr!.label} update was sent, but no fresh confirmation report arrived.`,
        };
      },
    });
  });
}

/** Toggle the printer's chamber / toolhead light (`ledctrl` on `chamber_light`). */
export function setBambuChamberLight(
  on: boolean,
  target?: ControlTarget,
): Promise<ControlResult<{ on: boolean }>> {
  return withMqttControl(target, (access, host, port) =>
    sendCheckedCommand<{ on: boolean }>(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      skipPrecheck: true,
      patchLight: on,
      timeoutMs: target?.transport?.timeoutMs,
      precheck: () => null,
      buildPayload: (_status, seq) => ({
        system: {
          sequence_id: seq,
          command: "ledctrl",
          led_node: "chamber_light",
          led_mode: on ? "on" : "off",
          led_on_time: 500,
          led_off_time: 500,
          loop_times: 0,
          interval_time: 0,
        },
      }),
      onAck: () => ({
        ok: true,
        on,
        message: `Chamber light turned ${on ? "on" : "off"}.`,
      }),
    }),
  );
}

/** Trigger an AMS RFID re-read on a slot while the printer is idle. */
export function rereadBambuAmsRfid(
  slot: string,
  target?: ControlTarget,
): Promise<ControlResult<{ slot: string; amsId: number; slotId: number }>> {
  return withMqttControl(target, (access, host, port) => {
    let resolvedAddr: { amsId: number; trayId: number; trayIndex: number; label: string } | null = null;
    return sendCheckedCommand<{ slot: string; amsId: number; slotId: number }>(access, host, port, {
      useDirectSocket: Boolean(target?.transport),
      timeoutMs: target?.transport?.timeoutMs,
      precheck: (status) => {
        const st = bambuStateOf(status, access.serial);
        if (!st || !IDLE_STATES.has(st.code)) {
          return `Cannot re-read AMS RFID while printer is ${st?.code ?? "busy"} (printer must be idle).`;
        }
        const liveSpools = spoolsOf(status, {}, access.serial);
        resolvedAddr = parseSlotAddress(slot, liveSpools);
        if (!resolvedAddr) return `Unknown AMS slot "${slot}".`;
        if (resolvedAddr.amsId === EXTERNAL_TRAY_LEFT || resolvedAddr.amsId === EXTERNAL_TRAY_RIGHT) {
          return "External spool holders do not have an AMS RFID reader.";
        }
        return null;
      },
      buildPayload: (_status, seq) => ({
        print: {
          sequence_id: seq,
          command: "ams_get_rfid",
          ams_id: resolvedAddr!.amsId,
          slot_id: resolvedAddr!.trayId,
        },
      }),
      onAck: () => ({
        ok: true,
        slot: resolvedAddr!.label,
        amsId: resolvedAddr!.amsId,
        slotId: resolvedAddr!.trayId,
        message: `Triggered AMS RFID re-read on slot ${resolvedAddr!.label}. Refresh status in a few seconds to see the updated spool.`,
      }),
    });
  });
}

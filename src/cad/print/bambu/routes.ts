import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { basename } from "node:path";
import { isBlockedIp } from "@platform/shared/outside.ts";
import { json } from "@platform/shared/response.ts";
import { PRINT_SPEED_MODES, type PrintSpeedMode } from "../../../shared/printJob";
import { changeSetup, type SavedBambuPrinter, setup } from "../../../store/setup";
import { printerLanEnabled } from "../inventory/store";
import { bambuBridgeStatus, parseCommandTokens, probeBambuBridge } from "./bridge";
import { captureBambuCamera, stopBambuCameraStream } from "./camera";
import {
  cancelBambuPrint,
  clearBambuHmsErrors,
  pauseBambuPrint,
  rereadBambuAmsRfid,
  resumeBambuPrint,
  setBambuAmsSlot,
  setBambuChamberLight,
  setBambuPrintSpeed,
  skipBambuObjects,
} from "./control";
import { bambuModelFromSerial, BAMBU_PRINTER, discoverBambuPrinters, hasSavedBambuPrinters, listConfiguredPrinters } from "./printer";

/**
 * REST endpoints for Bambu printer standalone configuration, multi-printer
 * switching, optional FULU bridge probing, live chamber camera frames, and
 * active job / AMS / HMS control.
 */

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const RFC1123_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const ALLOWED_BRIDGE_BIN = /^(?:fulu|bambu)[a-z0-9._-]*(?:\.exe)?$/i;

/** Validate and normalize a LAN printer host, stripping valid IPv6 brackets and refusing loopback/link-local/metadata targets. */
function normalizePrinterHost(host: string): string | undefined {
  if (!host || CONTROL_CHARS.test(host) || /[@/?#\s]/.test(host)) return undefined;
  if (host.startsWith("[") || host.endsWith("]")) {
    if (!(host.startsWith("[") && host.endsWith("]"))) return undefined;
    const bare = host.slice(1, -1);
    if (isIP(bare) !== 6 || isBlockedIp(bare)) return undefined;
    return bare;
  }
  const family = isIP(host);
  if (family !== 0) return isBlockedIp(host) ? undefined : host;
  const trimmed = host.replace(/\.+$/, "").toLowerCase();
  if (trimmed === "localhost" || trimmed.endsWith(".localhost")) return undefined;
  return RFC1123_HOST.test(host) ? host : undefined;
}

function validateBridgeCommand(command: string): string | undefined {
  if (CONTROL_CHARS.test(command)) return "bridge command must not contain control characters or newlines";
  const tokens = parseCommandTokens(command);
  const bin = tokens[0]?.trim() ?? "";
  if (!bin) return "bridge command must name an executable";
  if (bin.startsWith("-")) return "bridge command must name an executable path or binary";
  const name = basename(bin.replaceAll("\\", "/"));
  if (!ALLOWED_BRIDGE_BIN.test(name)) {
    return `bridge command must point to a FULU/Bambu host binary (got "${name}")`;
  }
  if (existsSync(bin)) {
    try {
      const real = realpathSync(bin);
      if (!lstatSync(real).isFile() || !ALLOWED_BRIDGE_BIN.test(basename(real.replaceAll("\\", "/")))) {
        return `bridge command target "${basename(real)}" is not an allowed FULU/Bambu host binary`;
      }
    } catch {
      return "bridge command executable could not be resolved";
    }
  }
  return undefined;
}

function bambuLanActive(): boolean {
  return hasSavedBambuPrinters() || Boolean(process.env.BAMBU_STUDIO?.trim()) || printerLanEnabled();
}

function configSnapshot() {
  const s = setup();
  const includeStudio = Boolean(process.env.BAMBU_STUDIO?.trim()) || printerLanEnabled();
  return {
    ok: true,
    printers: listConfiguredPrinters(includeStudio),
    activePrinterId: s.activeBambuPrinter ?? null,
    bridge: bambuBridgeStatus(),
  };
}

/** `/api/printer/config`: list, add/edit/remove standalone Bambu printers, select active printer, and configure/probe FULU bridge. */
export const PRINTER_CONFIG = {
  GET: async () => json(configSnapshot()),

  POST: async ({ request }: { request: Request }) => {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "body is not JSON" }, 400);
    const action = typeof body.action === "string" ? body.action.trim() : "";

    if (action === "set_active") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      changeSetup((s) => {
        if (!id) {
          const { activeBambuPrinter: _, ...rest } = s;
          return rest;
        }
        return { ...s, activeBambuPrinter: id };
      });
      BAMBU_PRINTER.invalidate();
      return json(configSnapshot());
    }

    if (action === "save_printer") {
      const serial = typeof body.serial === "string" ? body.serial.trim().toUpperCase() : "";
      if (!serial || serial.length < 6 || !/^[A-Z0-9_-]+$/i.test(serial)) {
        return json({ ok: false, error: "serial must be a valid Bambu printer serial number (at least 6 alphanumeric characters)" }, 400);
      }
      const existingId = typeof body.id === "string" && body.id.trim() ? body.id.trim() : undefined;
      const existing = (setup().bambuPrinters ?? []).find((p) => (existingId && p.id === existingId) || p.serial.toUpperCase() === serial);
      const rawCode = typeof body.code === "string" ? body.code.trim() : "";
      const code = rawCode || existing?.code || "";
      if (!code || code.length < 4 || CONTROL_CHARS.test(code)) {
        return json({ ok: false, error: "LAN access code is required (8 characters from the printer's Network settings, no control characters)" }, 400);
      }
      const rawHost = typeof body.host === "string" && body.host.trim() ? body.host.trim() : undefined;
      const host = rawHost ? normalizePrinterHost(rawHost) : undefined;
      if (rawHost && !host) {
        return json({ ok: false, error: "host must be a valid non-loopback IPv4, IPv6, or LAN hostname without path, credentials, or whitespace" }, 400);
      }
      const model = bambuModelFromSerial(serial);
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 64) : model ? `${model} (${serial.slice(-4)})` : serial;
      const id = existing?.id ?? existingId ?? `bambu-${randomBytes(4).toString("hex")}`;
      const entry: SavedBambuPrinter = {
        id,
        name,
        serial,
        code,
        ...(host ? { host } : {}),
        ...(model ? { model } : {}),
      };
      changeSetup((s) => {
        const others = (s.bambuPrinters ?? []).filter((p) => p.id !== id && p.serial.toUpperCase() !== serial);
        return {
          ...s,
          bambuPrinters: [...others, entry],
          activeBambuPrinter: body.makeActive === false ? (s.activeBambuPrinter ?? id) : id,
        };
      });
      BAMBU_PRINTER.invalidate();
      return json(configSnapshot());
    }

    if (action === "save_bridge") {
      if (request.headers.get("x-printer-control") !== "1") {
        return json({ ok: false, error: "explicit printer control header (x-printer-control: 1) is required to configure the bridge" }, 400);
      }
      const command = typeof body.command === "string" ? body.command.trim() : "";
      const pluginDir = typeof body.pluginDir === "string" && body.pluginDir.trim() ? body.pluginDir.trim() : undefined;
      if (pluginDir && CONTROL_CHARS.test(pluginDir)) {
        return json({ ok: false, error: "pluginDir must not contain control characters or newlines" }, 400);
      }
      if (command) {
        const problem = validateBridgeCommand(command);
        if (problem) return json({ ok: false, error: problem }, 400);
      }
      const mode = body.mode === "cloud" ? "cloud" : "lan";
      changeSetup((s) => {
        if (!command) {
          const { bambuBridge: _, ...rest } = s;
          return rest;
        }
        return { ...s, bambuBridge: { command, ...(pluginDir ? { pluginDir } : {}), mode } };
      });
      return json(configSnapshot());
    }

    if (action === "probe_bridge") {
      if (request.headers.get("x-printer-control") !== "1") {
        return json({ ok: false, error: "explicit printer control header (x-printer-control: 1) is required to probe the bridge" }, 400);
      }
      const command = typeof body.command === "string" && body.command.trim() ? body.command.trim() : undefined;
      const pluginDir = typeof body.pluginDir === "string" && body.pluginDir.trim() ? body.pluginDir.trim() : undefined;
      if (pluginDir && CONTROL_CHARS.test(pluginDir)) {
        return json({ ok: false, error: "pluginDir must not contain control characters or newlines" }, 400);
      }
      if (command) {
        const problem = validateBridgeCommand(command);
        if (problem) return json({ ok: false, error: problem }, 400);
      }
      const mode = body.mode === "cloud" ? "cloud" : "lan";
      const result = await probeBambuBridge(command ? { command, ...(pluginDir ? { pluginDir } : {}), mode } : undefined);
      return json(result, result.ok ? 200 : 502);
    }

    if (action === "scan_lan") {
      const configured = new Set(listConfiguredPrinters(true).map((p) => p.serial.toUpperCase()));
      const foundPrinters = (await discoverBambuPrinters()).map((p) => ({
        ...p,
        alreadyConfigured: configured.has(p.serial.toUpperCase()),
      }));
      return json({ ok: true, discovered: foundPrinters });
    }

    return json({ ok: false, error: 'action must be "save_printer", "set_active", "save_bridge", "probe_bridge", or "scan_lan"' }, 400);
  },

  DELETE: async ({ request }: { request: Request }) => {
    const id = new URL(request.url).searchParams.get("id")?.trim();
    if (!id) return json({ ok: false, error: "id names the saved printer to remove" }, 400);
    changeSetup((s) => {
      const remaining = (s.bambuPrinters ?? []).filter((p) => p.id !== id && p.serial !== id);
      const next: typeof s = { ...s };
      if (remaining.length) next.bambuPrinters = remaining;
      else delete next.bambuPrinters;
      if (next.activeBambuPrinter === id) {
        if (remaining[0]) next.activeBambuPrinter = remaining[0].id;
        else delete next.activeBambuPrinter;
      }
      return next;
    });
    BAMBU_PRINTER.invalidate();
    return json(configSnapshot());
  },
};

/** `/api/printer/camera`: serve live JPEG snapshots (or idle-expiring shared stream frames) from the chamber camera. */
export const PRINTER_CAMERA_ROUTE = {
  GET: async ({ request }: { request: Request }) => {
    if (!bambuLanActive()) {
      return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
    }
    const q = new URL(request.url).searchParams;
    const printer = q.get("printer")?.trim() || undefined;
    const stream = q.get("stream") === "1" || q.get("stream") === "true";
    const instant = q.get("instant") === "1" || q.get("instant") === "true";
    const result = await captureBambuCamera({ printer, stream, allowInitialStale: instant });
    if (!result.ok) return json({ ok: false, error: result.error }, 502);
    return new Response(new Uint8Array(result.jpeg), {
      headers: {
        "content-type": "image/jpeg",
        "cache-control": "no-store",
        "x-camera-transport": result.transport,
        "x-camera-seq": String(result.seq),
        "x-camera-captured-at": String(result.capturedAt),
        "x-camera-stale": result.stale ? "1" : "0",
      },
    });
  },

  DELETE: async ({ request }: { request: Request }) => {
    const serial = new URL(request.url).searchParams.get("serial")?.trim() || undefined;
    stopBambuCameraStream(serial);
    return json({ ok: true });
  },
};

/** `/api/printer/control`: execute explicit active-job, HMS, and AMS control actions over Bambu LAN MQTT. */
export const PRINTER_CONTROL_ROUTE = {
  POST: async ({ request }: { request: Request }) => {
    if (request.headers.get("x-printer-control") !== "1") {
      return json({ ok: false, error: "explicit printer control header (x-printer-control: 1) is required" }, 400);
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "body is not JSON" }, 400);
    const action = typeof body.action === "string" ? body.action.trim() : "";
    const printer = typeof body.printer === "string" && body.printer.trim() ? body.printer.trim() : undefined;
    const target = { printer };

    if (action === "pause") {
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await pauseBambuPrint(target);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "resume") {
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await resumeBambuPrint(target);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "cancel") {
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await cancelBambuPrint(target);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "skip_objects") {
      const ids = Array.isArray(body.objectIds) ? body.objectIds.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0) : [];
      if (!ids.length) return json({ ok: false, error: "objectIds must be a non-empty array of positive integers" }, 400);
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await skipBambuObjects(ids, target);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "set_speed") {
      const speed = typeof body.speed === "string" && (PRINT_SPEED_MODES as readonly string[]).includes(body.speed) ? (body.speed as PrintSpeedMode) : undefined;
      if (!speed) return json({ ok: false, error: `speed must be one of ${PRINT_SPEED_MODES.join(", ")}` }, 400);
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await setBambuPrintSpeed(speed, target);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "clear_hms") {
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await clearBambuHmsErrors(target);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "set_ams_slot") {
      const slot = typeof body.slot === "string" ? body.slot.trim() : "";
      if (!slot) return json({ ok: false, error: "slot is required" }, 400);
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await setBambuAmsSlot(
        {
          slot,
          material: typeof body.material === "string" ? body.material : undefined,
          trayInfoIdx: typeof body.trayInfoIdx === "string" ? body.trayInfoIdx : undefined,
          color: typeof body.color === "string" ? body.color : undefined,
          nozzleTempMin: typeof body.nozzleTempMin === "number" ? body.nozzleTempMin : undefined,
          nozzleTempMax: typeof body.nozzleTempMax === "number" ? body.nozzleTempMax : undefined,
          clear: body.clear === true,
        },
        target,
      );
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "reread_rfid") {
      const slot = typeof body.slot === "string" ? body.slot.trim() : "";
      if (!slot) return json({ ok: false, error: "slot is required" }, 400);
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await rereadBambuAmsRfid(slot, target);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === "set_light") {
      if (typeof body.on !== "boolean") return json({ ok: false, error: "on must be true or false" }, 400);
      if (!bambuLanActive()) return json({ ok: false, error: "Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first." }, 403);
      const res = await setBambuChamberLight(body.on, target);
      return json(res, res.ok ? 200 : 502);
    }
    return json({ ok: false, error: `unsupported printer control action "${action}"` }, 400);
  },
};

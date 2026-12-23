import { z } from "zod";
import { type Command, type Doc, OK, refused, type Result } from "../../../commands/commands";
import { PRINT_SPEED_MODES, type PrintSpeedMode } from "../../../shared/printJob";
import { readPrinterStatus } from "../chosen";
import { slotWords, spoolWords } from "../spools";
import { captureBambuCamera } from "./camera";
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

/**
 * Model-facing Bambu printer operations commands: fresh live telemetry and HMS
 * diagnostics (`printer_status`), chamber camera snapshot (`printer_camera`),
 * and active job / AMS / HMS control (`printer_control`).
 */

const SPEED_NAMES: Record<number, PrintSpeedMode> = { 1: "silent", 2: "standard", 3: "sport", 4: "ludicrous" };

const PRINTER_STATUS_SCHEMA = z
  .object({
    printer: z.string().min(1).optional().describe("printer id, name, or serial"),
  })
  .strict();

async function runPrinterStatus(_p: Doc, args: z.infer<typeof PRINTER_STATUS_SCHEMA>): Promise<Result> {
  const status = await readPrinterStatus({ target: args.printer, fresh: true });
  const lines: string[] = [];

  if (status.printers.length > 0) {
    lines.push(
      `Configured printers: ${status.printers.map((p) => `${p.name}${p.model ? ` (${p.model})` : ""}${p.active ? " [active]" : ""}`).join(", ")}.`,
    );
  }
  if (!status.optIn.enabled) {
    return refused("Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory.");
  }
  if ("unavailable" in status.loaded) {
    return refused(status.loaded.unavailable);
  }

  const { state, model, serial, spools } = status.loaded;
  lines.push(`Printer: ${model ?? "Bambu Lab"}${serial ? ` (${serial})` : ""}.`);
  if (state) {
    const progressParts = [
      state.code,
      state.progress !== undefined ? `${state.progress}%` : "",
      state.layer !== undefined && state.totalLayers ? `layer ${state.layer}/${state.totalLayers}` : "",
      state.remainingMin !== undefined ? `~${state.remainingMin}m left` : "",
      state.speedLevel ? `speed: ${SPEED_NAMES[state.speedLevel] ?? state.speedLevel}` : "",
      state.job ? `job: ${state.job}` : "",
    ].filter(Boolean);
    lines.push(`Status: ${progressParts.join(" · ")}${state.ready ? " (ready)" : ""}.`);
    if (state.temps) {
      const t = state.temps;
      const tempParts = [
        t.nozzles?.length
          ? t.nozzles.map((n) => `${n.role} nozzle ${n.actual ?? "?"}°C/${n.target ?? 0}°C${n.active ? "*" : ""}`).join(", ")
          : t.nozzle !== undefined
            ? `nozzle ${t.nozzle}°C/${t.nozzleTarget ?? 0}°C`
            : "",
        t.bed !== undefined ? `bed ${t.bed}°C/${t.bedTarget ?? 0}°C` : "",
        t.chamber !== undefined ? `chamber ${t.chamber}°C${t.chamberTarget ? `/${t.chamberTarget}°C` : ""}` : "",
      ].filter(Boolean);
      if (tempParts.length) lines.push(`Temperatures: ${tempParts.join(" · ")}.`);
    }
    if (state.nozzleDiameter !== undefined || state.nozzleType) {
      lines.push(
        `Nozzle: ${[state.nozzleDiameter !== undefined ? `${state.nozzleDiameter} mm` : "", state.nozzleType?.replace(/_/g, " "), state.nozzleFlow?.replace(/_/g, " ")].filter(Boolean).join(" ")}.`,
      );
    }
    if (state.authControlRequired) {
      lines.push("Authorization Control: active (fun bit 29) — direct LAN commands require LAN Only + Developer Mode; otherwise use Bambu Connect or FULU bridge.");
    }
    if (state.hms?.length) {
      lines.push("HMS alerts:");
      for (const h of state.hms) lines.push(`- [${h.severity}] ${h.code} (${h.module}): ${h.message}`);
    }
    if (state.skippedObjects?.length) {
      lines.push(`Skipped object IDs: ${state.skippedObjects.join(", ")}.`);
    }
    if (state.cameraTransport) {
      lines.push(
        `Camera: ${state.cameraTransport}${state.rtspEnabled === false ? " (LAN Liveview disabled on touchscreen)" : ""}${state.chamberLightOn !== undefined ? ` · light ${state.chamberLightOn ? "on" : "off"}` : ""}.`,
      );
    }
  }

  if (spools.length) {
    lines.push("Loaded spools:");
    for (const sp of spools) {
      lines.push(
        `- ${slotWords(sp)}: ${sp.empty ? "empty" : [spoolWords(sp), sp.color, sp.left !== undefined ? `${sp.left}%${sp.remainGrams !== undefined ? ` (~${sp.remainGrams} g)` : ""}` : ""].filter(Boolean).join(", ")}`,
      );
    }
  }

  return { lines, exit: OK };
}

const PRINTER_CAMERA_SCHEMA = z
  .object({
    printer: z.string().min(1).optional().describe("printer id, name, or serial"),
  })
  .strict();

async function runPrinterCamera(_p: Doc, args: z.infer<typeof PRINTER_CAMERA_SCHEMA>): Promise<Result> {
  const status = await readPrinterStatus({ target: args.printer });
  if (!status.optIn.enabled) {
    return refused("Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory before reading the camera.");
  }
  const snap = await captureBambuCamera({ printer: args.printer });
  if (!snap.ok) return refused(snap.error);

  const loaded = "spools" in status.loaded ? status.loaded : undefined;
  const st = loaded?.state;
  const meta = [
    loaded?.model ?? "Bambu printer",
    st ? `${st.code}${st.progress !== undefined ? ` ${st.progress}%` : ""}${st.layer !== undefined && st.totalLayers ? ` (layer ${st.layer}/${st.totalLayers})` : ""}` : "",
    `via ${snap.transport}`,
    `${Math.round(snap.jpeg.length / 1024)} kB JPEG`,
  ].filter(Boolean);

  return {
    lines: [`Live chamber camera snapshot: ${meta.join(" · ")}.`],
    exit: OK,
    pictures: {
      dataUrl: `data:image/jpeg;base64,${snap.jpeg.toString("base64")}`,
      shows: `live chamber camera frame from ${loaded?.model ?? "Bambu printer"} (${snap.transport})`,
    },
  };
}

const PRINTER_CONTROL_SCHEMA = z
  .object({
    action: z
      .enum(["pause", "resume", "cancel", "skip_objects", "set_speed", "clear_hms", "set_ams_slot", "reread_rfid", "set_light"])
      .describe("control action"),
    printer: z.string().min(1).optional().describe("printer id, name, or serial"),
    object_ids: z.array(z.number().int().positive()).optional().describe("IDs for skip_objects"),
    speed: z.enum(PRINT_SPEED_MODES).optional().describe("speed for set_speed"),
    slot: z.string().min(1).optional().describe('slot (e.g. "1", "A3", "HT-A", "external")'),
    material: z.string().min(1).optional().describe('material for set_ams_slot (e.g. "PLA", "Generic PETG")'),
    tray_info_idx: z.string().min(1).optional().describe('Bambu filament id (e.g. "GFL99")'),
    color: z.string().min(1).optional().describe('hex color (e.g. "#1A1A1A")'),
    nozzle_temp_min: z.number().int().optional().describe("min nozzle °C"),
    nozzle_temp_max: z.number().int().optional().describe("max nozzle °C"),
    clear: z.boolean().optional().describe("clear slot in set_ams_slot"),
    on: z.boolean().optional().describe("light state for set_light"),
  })
  .strict();

async function runPrinterControl(_p: Doc, args: z.infer<typeof PRINTER_CONTROL_SCHEMA>): Promise<Result> {
  const status = await readPrinterStatus({ target: args.printer });
  if (!status.optIn.enabled) {
    return refused("Bambu Lab LAN access is off: enable it or add a standalone printer in Inventory first.");
  }

  const target = { printer: args.printer };
  if (args.action === "pause") {
    const res = await pauseBambuPrint(target);
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  if (args.action === "resume") {
    const res = await resumeBambuPrint(target);
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  if (args.action === "cancel") {
    const res = await cancelBambuPrint(target);
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  if (args.action === "skip_objects") {
    if (!args.object_ids?.length) return refused("skip_objects requires object_ids (positive integer IDs from the sliced plate).");
    const res = await skipBambuObjects(args.object_ids, target);
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  if (args.action === "set_speed") {
    if (!args.speed) return refused(`set_speed requires speed (${PRINT_SPEED_MODES.join(", ")}).`);
    const res = await setBambuPrintSpeed(args.speed, target);
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  if (args.action === "clear_hms") {
    const res = await clearBambuHmsErrors(target);
    if (!res.ok) return refused(res.error);
    return {
      lines: [
        res.message,
        ...res.remaining.map((h) => `- remaining [${h.severity}] ${h.code}: ${h.message}`),
      ],
      exit: OK,
    };
  }
  if (args.action === "set_ams_slot") {
    if (!args.slot) return refused("set_ams_slot requires slot (e.g. 1, A3, HT-A, external).");
    const res = await setBambuAmsSlot(
      {
        slot: args.slot,
        material: args.material,
        trayInfoIdx: args.tray_info_idx,
        color: args.color,
        nozzleTempMin: args.nozzle_temp_min,
        nozzleTempMax: args.nozzle_temp_max,
        clear: args.clear,
      },
      target,
    );
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  if (args.action === "reread_rfid") {
    if (!args.slot) return refused("reread_rfid requires slot (e.g. 1, A2, HT-A, 3H-1).");
    const res = await rereadBambuAmsRfid(args.slot, target);
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  if (args.action === "set_light") {
    if (typeof args.on !== "boolean") return refused("set_light requires on (true or false).");
    const res = await setBambuChamberLight(args.on, target);
    return res.ok ? { lines: [res.message], exit: OK } : refused(res.error);
  }
  return refused(`Unsupported printer_control action "${String(args.action)}".`);
}

export const PRINTER_COMMANDS: Record<"printer_status" | "printer_camera" | "printer_control", Command> = {
  printer_status: {
    schema: PRINTER_STATUS_SCHEMA,
    description: "Live Bambu printer status: progress, layers, temps, HMS alerts, auth, and AMS spools.",
    readOnly: true,
    anyDocument: true,
    run: runPrinterStatus,
  },
  printer_camera: {
    schema: PRINTER_CAMERA_SCHEMA,
    description: "Capture a live JPEG frame from the Bambu chamber camera to inspect print progress or failures.",
    readOnly: true,
    anyDocument: true,
    run: runPrinterCamera,
  },
  printer_control: {
    schema: PRINTER_CONTROL_SCHEMA,
    description: "Control a Bambu printer over LAN: pause, resume, cancel, skip objects, set speed, clear HMS, set AMS slot, reread RFID, or toggle light.",
    readOnly: false,
    anyDocument: true,
    run: runPrinterControl,
  },
};

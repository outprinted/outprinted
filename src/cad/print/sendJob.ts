import { randomBytes } from "node:crypto";
import { z } from "zod";
import { fmt } from "@platform/shared/fmt.ts";
import { perProcess } from "@platform/shared/process.ts";
import { counted } from "../../account/counts";
import { builtDoc, type Doc, OK, refused, type Result } from "../../commands/commands";
import type { Session } from "../../document/session";
import { verdictApart } from "../../engine/checks/intended";
import { describeUnmet } from "../../engine/checks/verify";
import { brand } from "../../shared/built";
import { PRINT_DELIVERY_MODES, type PrintDeliveryMode, type PrintJobDraft, type PrintJobSlot } from "../../shared/printJob";
import { buildIdOf } from "../../store/files";
import { readPython } from "../build123d/program";
import { bambuBridgeStatus, sendViaBambuBridge } from "./bambu/bridge";
import { bambuConnectStatus, stageBambuConnectFile } from "./bambu/connect";
import { formatHmsSummary } from "./bambu/hms";
import { AMS_3H_TRAY_FIRST, EXTERNAL_TRAY_LEFT, EXTERNAL_TRAY_RIGHT } from "./bambu/models";
import { inspectSliced3mf } from "./bambu/preflight";
import { bambuAccess, bambuProfileMatchesSerial } from "./bambu/printer";
import { recordPrintRun } from "./bambu/runs";
import { sendToBambuPrinter } from "./bambu/send";
import { isOwn, printerNow, readPrinterStatus, resolvedBambuSendMode } from "./chosen";
import { printPlan } from "./file";
import { printSettings } from "./group";
import { printable } from "./printable";
import { BAMBU_LAB } from "./printers";
import { printTime } from "./shared";
import { slicedBefore, slicedFile } from "./slice";
import { sliceAt } from "./sliced";
import { findSpool, type PrinterStateInfo, runwayWarning, slotWords, type Spool, spoolFor, spoolWords } from "./spools";

/**
 * Staged Bambu print jobs awaiting explicit user confirmation: validates
 * printability, slicing, printer model match, Authorization Control state,
 * readiness, per-plate project-order `ams_mapping`, and filament runway;
 * physical dispatch happens only on `confirmPrintJob`, via Bambu Connect,
 * direct LAN FTPS+MQTT, or the optional FULU BambuNetwork bridge.
 */

const DRAFT_TTL_MS = 30 * 60 * 1000;
const drafts = perProcess("print-send-drafts", () => new Map<string, PrintJobDraft>());

function pruneDrafts() {
  const cutoff = Date.now() - DRAFT_TTL_MS;
  for (const [id, d] of drafts) {
    if (d.createdAt < cutoff) drafts.delete(id);
  }
}

export interface StagePrintOptions {
  plate?: number;
  spool?: string;
  spools?: string[];
  bedLeveling?: boolean;
  timelapse?: boolean;
  mode?: PrintDeliveryMode;
  printer?: string;
}

function autoMatchSpool(
  filament: { color: string | null; type: string },
  loaded: Spool[],
  usedSlots: Set<string>,
): Spool | undefined {
  const available = loaded.filter((s) => !usedSlots.has(s.slot));
  if (filament.color) {
    return spoolFor(filament, available);
  }
  // Only when single_color/bare filament has no color, match an unused loaded spool of the same material.
  return available.find(
    (s) => !s.empty && !s.unassigned && !!s.material && s.material.toUpperCase() === filament.type.toUpperCase(),
  );
}

function resolveTrayIndex(spool: Spool): number {
  if (spool.trayIndex !== undefined) return spool.trayIndex;
  if (spool.slot === "external" || spool.slot === "external-left") return EXTERNAL_TRAY_LEFT;
  if (spool.slot === "external-right") return EXTERNAL_TRAY_RIGHT;
  const num = Number.parseInt(spool.slot, 10);
  if (Number.isInteger(num) && num >= 1) return num - 1;
  const lettered = /^([A-Z])(\d+)$/i.exec(spool.slot);
  if (lettered) {
    const unit = lettered[1]!.toUpperCase().charCodeAt(0) - 65;
    const tray = Number.parseInt(lettered[2]!, 10) - 1;
    if (unit >= 0 && tray >= 0 && tray < 4) return unit * 4 + tray;
  }
  const rack = /^3H-(\d+)$/i.exec(spool.slot);
  if (rack) {
    const idx = Number.parseInt(rack[1]!, 10) - 1;
    if (idx >= 0 && idx < 9) return AMS_3H_TRAY_FIRST + idx;
  }
  throw new Error(`cannot map slot "${spool.slot}" to a Bambu AMS tray index`);
}

/** Validate model, slicing, and available LAN/AMS preflight checks, staging a draft without starting the printer. */
export async function stagePrintJob(
  s: Session,
  opts: StagePrintOptions = {},
): Promise<{ job: PrintJobDraft } | { error: string; next?: string }> {
  pruneDrafts();
  if (!s.shown) return { error: "nothing is built yet", next: "build_project first" };
  const { printer } = printerNow();
  if (isOwn(printer) || printer.make !== BAMBU_LAB) {
    return {
      error: `direct printing is supported for Bambu Lab printers (active printer: ${printer.name})`,
      next: "pick a Bambu Lab printer on the Print tab, or export a 3MF",
    };
  }

  const connect = bambuConnectStatus();
  const bridge = bambuBridgeStatus();
  const mode: PrintDeliveryMode = opts.mode ?? resolvedBambuSendMode(connect.supported, bridge.available);
  if (mode === "connect" && !connect.supported) {
    return { error: connect.reason ?? "Bambu Connect is not supported on this operating system" };
  }
  if (mode === "bridge" && !bridge.available) {
    return { error: bridge.reason ?? "FULU BambuNetwork bridge is not configured — configure it in Inventory first" };
  }

  const plate = opts.plate ?? 1;
  if (!Number.isInteger(plate) || plate < 1) {
    return { error: "plate must be a whole number, 1 for the first" };
  }

  if (!s.report?.ok) return { error: "the latest version does not build", next: "repair it, rebuild, and check_print again" };
  const { result: printCheck } = verdictApart(s, await printable(s, plate));
  if (printCheck.state === "failed") {
    const reasons = describeUnmet([printCheck]);
    return {
      error: `the part fails printability checks: ${reasons.join("; ")}`,
      next: "fix the printability issues, rebuild, and check_print again",
    };
  }

  const file = await slicedFile(s, plate);
  if ("refused" in file) return { error: `the slicer refused plate ${plate}: ${file.refused}` };
  if ("unavailable" in file) return { error: `cannot slice for printing: ${file.unavailable}` };
  const { slices, plate: plateSlice } = file;

  const plan = await printPlan(s);
  if (!plan || "refused" in plan) {
    return { error: plan && "refused" in plan ? plan.refused : "the print plan could not be built" };
  }
  const platePlan = plan.plates[plate - 1];
  const pieces = platePlan?.pieces ?? [];

  const projectFilaments = slices.projectFilaments;
  const activeIndices = projectFilaments.map((f) => f.index).filter((idx) => (plateSlice.grams[idx] ?? 0) > 0);
  if (!activeIndices.length) {
    return { error: `plate ${plate} uses no filament in the sliced output` };
  }

  if (opts.spool && opts.spools?.length) {
    return { error: "pass either spool (single-filament plate) or spools (list per filament), not both" };
  }
  if (opts.spool && activeIndices.length > 1) {
    const parsed = printSettings(await readPython(s.shown.code));
    const alreadySingle = Boolean(parsed.settings.singleColor);
    return {
      error: `plate ${plate} uses ${activeIndices.length} filaments, so a single spool ("${opts.spool}") cannot cover all of them`,
      next: alreadySingle
        ? "pass spools for each active filament on this plate (e.g. part + support material)"
        : "set single_color = True in the # [Print] group and rebuild for a one-color single-plate print, or pass spools for each active filament",
    };
  }
  if (opts.spools && opts.spools.length !== activeIndices.length && opts.spools.length !== projectFilaments.length) {
    return {
      error: `spools has ${opts.spools.length} entries, but plate ${plate} uses ${activeIndices.length} active filament${activeIndices.length === 1 ? "" : "s"} (of ${projectFilaments.length} in the project)`,
    };
  }

  // Check LAN access and live printer status: required for Direct LAN, opportunistic preflight for Connect/Bridge.
  let lanReason: string | undefined;
  let loadedSpools: Spool[] | undefined;
  let printerState: PrinterStateInfo | undefined;
  let printerId: string | undefined;
  let printerLabel: string | undefined;

  const access = bambuAccess(opts.printer);
  if ("unavailable" in access) {
    lanReason = access.unavailable;
  } else {
    printerId = access.id ?? access.serial;
    printerLabel = access.name ?? access.serial;
    const modelMatch = bambuProfileMatchesSerial(access.serial, printer.name);
    if (!modelMatch.ok) {
      // Never allow sending G-code sliced for the wrong printer model, even via Bambu Connect or Bridge.
      return { error: modelMatch.error };
    }
    const status = await readPrinterStatus({ target: opts.printer ?? printerId });
    if (!status.optIn.enabled) {
      lanReason = `Bambu Lab LAN status is off: turn it on in Inventory so ${brand().name} can read your printer and AMS slots`;
    } else if ("unavailable" in status.loaded) {
      lanReason = status.loaded.unavailable;
    } else {
      printerState = status.loaded.state;
      if (printerState && !printerState.ready) {
        const hmsDetail = printerState.hms?.length ? ` — ${formatHmsSummary(printerState.hms)}` : "";
        const busyMsg = `the printer is not ready (state: ${printerState.code}${printerState.progress !== undefined ? `, ${printerState.progress}%` : ""}${printerState.job ? `, ${printerState.job}` : ""})${hmsDetail}`;
        if (mode === "lan") return { error: busyMsg };
        lanReason = busyMsg;
      }
      loadedSpools = status.loaded.spools;
    }
  }

  if (mode === "lan" && !loadedSpools) {
    return { error: lanReason ?? "Direct LAN printing requires local printer access" };
  }

  const warnings: string[] = [];
  const slots: PrintJobSlot[] = [];
  const amsMapping = projectFilaments.map(() => -1);
  let lanReady = Boolean(loadedSpools && !lanReason);

  if (loadedSpools) {
    const usedSlots = new Set<string>();
    const byFullProject = Boolean(opts.spools && opts.spools.length === projectFilaments.length && activeIndices.length !== projectFilaments.length);

    for (let pos = 0; pos < activeIndices.length; pos++) {
      const idx = activeIndices[pos]!;
      const f = projectFilaments[idx]!;
      const plateGrams = plateSlice.grams[idx] ?? 0;
      const requested = opts.spools ? opts.spools[byFullProject ? idx : pos] : opts.spool;
      const picked = requested ? findSpool(requested, loadedSpools) : autoMatchSpool(f, loadedSpools, usedSlots);

      if (!picked) {
        const available = loadedSpools.map((sp) => `${slotWords(sp)}: ${spoolWords(sp)}`).join("; ");
        const missError = requested
          ? `no loaded slot matches "${requested}" (loaded: ${available || "none"})`
          : `no loaded ${f.type} spool matched plate ${plate} filament T${idx} (${f.material}${f.color ? ` ${f.color}` : ""}) (loaded: ${available || "none"})`;
        if (mode === "lan" || requested) {
          return {
            error: missError,
            next: "specify an AMS slot from inventory, declare third-party spools with printer_control (set_ams_slot), or update material in # [Print]",
          };
        }
        // In Bambu Connect or Bridge mode without an explicit slot request, let the user assign or confirm the tray.
        lanReady = false;
        lanReason ??= missError;
        warnings.push(`${missError} — map the filament slot before printing`);
        slots.push({
          filamentIndex: idx,
          material: f.material,
          type: f.type,
          color: f.color,
          grams: plateGrams,
          slot: "auto",
          trayIndex: -1,
          spoolLabel: mode === "connect" ? "Pick in Bambu Connect" : "Auto-assign",
        });
        continue;
      }

      if (picked.empty) {
        return { error: `${slotWords(picked)} is empty` };
      }
      if (!picked.unassigned && picked.material && f.type && picked.material.toUpperCase() !== f.type.toUpperCase()) {
        return {
          error: `material mismatch: ${slotWords(picked)} holds ${picked.material}, but plate ${plate} filament T${idx} is sliced for ${f.type}`,
          next: `pick a ${f.type} slot from inventory or set material = "${picked.material}" in # [Print] and rebuild`,
        };
      }

      let trayIndex: number;
      try {
        trayIndex = resolveTrayIndex(picked);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }

      usedSlots.add(picked.slot);
      amsMapping[idx] = trayIndex;

      const slotWarnings: string[] = [];
      if (picked.unassigned) {
        slotWarnings.push(`${slotWords(picked)} is seated but unassigned in the printer (missed RFID or third-party spool) — verify its material is ${f.type} or declare it with set_ams_slot`);
      }
      const runway = runwayWarning(plateGrams, picked);
      if (runway) slotWarnings.push(runway);
      warnings.push(...slotWarnings);

      slots.push({
        filamentIndex: idx,
        material: f.material,
        type: f.type,
        color: f.color,
        grams: plateGrams,
        slot: picked.slot,
        trayIndex,
        spoolLabel: spoolWords(picked),
        ...(picked.material ? { spoolMaterial: picked.material } : {}),
        ...(picked.color ? { spoolColor: picked.color } : {}),
        ...(picked.unassigned ? { unassigned: true } : {}),
        ...(picked.remainGrams !== undefined ? { remainGrams: picked.remainGrams } : {}),
        ...(slotWarnings.length ? { warning: slotWarnings.join("; ") } : {}),
      });
    }
  } else {
    // Cloud-only Bambu Connect / Bridge staging without LAN status.
    if (opts.spool || opts.spools?.length) {
      warnings.push("LAN printer status is unavailable — confirm your chosen AMS slot before starting.");
    }
    for (const idx of activeIndices) {
      const f = projectFilaments[idx]!;
      slots.push({
        filamentIndex: idx,
        material: f.material,
        type: f.type,
        color: f.color,
        grams: plateSlice.grams[idx] ?? 0,
        slot: "auto",
        trayIndex: -1,
        spoolLabel: mode === "connect" ? "Pick in Bambu Connect" : "Auto-assign",
      });
    }
  }

  if (printerState?.authControlRequired) {
    warnings.push(
      "Printer reports Bambu Authorization Control active (fun bit 29): Direct LAN requires LAN Only + Developer Mode; use Bambu Connect or FULU bridge to keep Bambu Cloud.",
    );
  }
  if (printerState?.nozzleDiameter !== undefined && Math.abs(printerState.nozzleDiameter - 0.4) > 0.02) {
    warnings.push(`Printer reports a ${printerState.nozzleDiameter} mm nozzle installed, while this job is sliced for 0.4 mm.`);
  }
  if (mode === "connect" && !connect.installed) {
    warnings.push("Bambu Connect was not detected on this computer — install Bambu Connect to open the sliced file.");
  }
  if (mode === "connect" && printerState && !printerState.ready) {
    warnings.push(`Printer is currently ${printerState.code}${printerState.progress !== undefined ? ` (${printerState.progress}%)` : ""} — wait until it finishes before clicking Print in Bambu Connect.`);
  }
  if (plateSlice.warning) warnings.push(`slicer warning: ${plateSlice.warning}`);

  const buildId = buildIdOf(s.shown.code, s.shown.filesId, s.shown.linked?.key);
  const plateTotalGrams = activeIndices.reduce((n, idx) => n + (plateSlice.grams[idx] ?? 0), 0);
  const job: PrintJobDraft = {
    id: randomBytes(8).toString("hex"),
    sessionId: s.id,
    buildId,
    slice: plateSlice.key,
    title: s.title?.trim() || `${brand().name} part`,
    plate,
    totalPlates: slices.plates.length,
    pieces,
    printer: slices.printer,
    ...(printerId ? { printerId } : {}),
    ...(printerLabel ? { printerLabel } : {}),
    bed: slices.bed,
    process: slices.process,
    seconds: plateSlice.seconds,
    totalGrams: plateTotalGrams,
    bedLeveling: opts.bedLeveling ?? true,
    timelapse: opts.timelapse ?? false,
    mode,
    connectSupported: connect.supported,
    connectInstalled: connect.installed,
    bridgeConfigured: bridge.available,
    ...(printerState?.authControlRequired ? { authControlRequired: true } : {}),
    lanReady,
    ...(lanReason && !lanReady ? { lanReason } : {}),
    needsPlateClear: Boolean(printerState?.needsPlateClear),
    ...(printerState?.code ? { printerStateCode: printerState.code } : {}),
    amsMapping,
    slots,
    warnings,
    status: "draft",
    createdAt: Date.now(),
  };
  drafts.set(job.id, job);
  return { job };
}

export function getPrintJob(sessionId: string, id: string): PrintJobDraft | undefined {
  pruneDrafts();
  const job = drafts.get(id);
  return job && job.sessionId === sessionId ? job : undefined;
}

/** Active (non-dismissed) print jobs for a session, newest first, so the Print tab can confirm MCP-staged drafts. */
export function listPrintJobs(sessionId: string): PrintJobDraft[] {
  pruneDrafts();
  return [...drafts.values()]
    .filter((d) => d.sessionId === sessionId && d.status !== "dismissed")
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function dismissPrintJob(sessionId: string, id: string): { job: PrintJobDraft } | { error: string; status: number } {
  const job = getPrintJob(sessionId, id);
  if (!job) return { error: "no such staged print job", status: 404 };
  if (job.status === "sending" || job.status === "sent") {
    return { error: `cannot dismiss a print job that is already ${job.status}`, status: 409 };
  }
  job.status = "dismissed";
  return { job };
}

/** Execute a confirmed print draft: re-check build/printer, export sliced 3MF, and deliver via Connect, Bridge, or direct LAN. */
export async function confirmPrintJob(
  s: Session,
  id: string,
  opts: { plateCleared?: boolean; mode?: PrintDeliveryMode } = {},
): Promise<{ job: PrintJobDraft } | { error: string; status: number }> {
  const job = getPrintJob(s.id, id);
  if (!job) return { error: "that staged print job has expired or does not exist", status: 404 };
  const targetMode: PrintDeliveryMode = opts.mode ?? job.mode;
  if (job.status === "sent") return { job };
  if (job.status === "opened" && targetMode === "connect" && job.connectUrl) return { job };
  if (job.status === "sending") return { error: "this print job is already being sent to the printer", status: 409 };
  if (job.status === "dismissed") return { error: "this print job was dismissed", status: 409 };
  if (!s.shown) return { error: "nothing is built in this document", status: 400 };

  if (targetMode === "lan") {
    if (!job.lanReady) {
      return { error: job.lanReason ?? "Direct LAN printing is not available for this staged job — stage with LAN status enabled.", status: 400 };
    }
    if (job.needsPlateClear && !opts.plateCleared) {
      return { error: `Confirm that the build plate is clear (last printer state: ${job.printerStateCode ?? "FINISH"}) before starting.`, status: 400 };
    }
  } else if (targetMode === "bridge") {
    const bridge = bambuBridgeStatus();
    if (!bridge.available) {
      return { error: bridge.reason ?? "FULU BambuNetwork bridge is not configured", status: 400 };
    }
    job.bridgeConfigured = true;
  } else {
    const connect = bambuConnectStatus();
    if (!connect.supported) {
      return { error: connect.reason ?? "Bambu Connect is not supported on this operating system", status: 400 };
    }
    job.connectSupported = connect.supported;
    job.connectInstalled = connect.installed;
  }

  const currentBuild = buildIdOf(s.shown.code, s.shown.filesId, s.shown.linked?.key);
  if (currentBuild !== job.buildId) {
    return { error: "the model changed since this print was staged — stage a fresh print job first", status: 409 };
  }
  const activePrinter = printerNow().printer.name;
  if (activePrinter !== job.printer) {
    return { error: `the selected printer changed (${job.printer} → ${activePrinter}) — stage a fresh print job first`, status: 409 };
  }
  if (sliceAt(await slicedBefore(s), job.plate - 1)?.key !== job.slice) {
    return { error: "the print's settings changed since it was staged — stage a fresh print job first", status: 409 };
  }

  job.mode = targetMode;
  job.status = "sending";
  job.error = undefined;
  job.errorCode = undefined;

  try {
    const exported = await slicedFile(s, job.plate);
    if ("refused" in exported) {
      job.status = "failed";
      job.error = exported.refused;
      return { job };
    }
    if ("unavailable" in exported) {
      job.status = "failed";
      job.error = exported.unavailable;
      return { job };
    }

    const inspection = inspectSliced3mf(exported.bytes);
    job.preflight = {
      ...(inspection.nozzleDiameters ? { nozzleDiameters: inspection.nozzleDiameters } : {}),
      ...(inspection.nozzleTypes ? { nozzleTypes: inspection.nozzleTypes } : {}),
      ...(inspection.nozzleFlows ? { nozzleFlows: inspection.nozzleFlows } : {}),
      ...(inspection.bedType ? { bedType: inspection.bedType } : {}),
      ...(inspection.maxNozzleTemp !== undefined ? { maxNozzleTemp: inspection.maxNozzleTemp } : {}),
      ...(inspection.maxBedTemp !== undefined ? { maxBedTemp: inspection.maxBedTemp } : {}),
      ...(inspection.maxChamberTemp !== undefined ? { maxChamberTemp: inspection.maxChamberTemp } : {}),
      ...(inspection.objects ? { objects: inspection.objects } : {}),
    };

    const displayName = `${job.title} v${s.history.length}`;

    const logRun = (serial?: string) => {
      counted(`print.${targetMode}`);
      recordPrintRun({
        id: job.id,
        sessionId: s.id,
        version: s.history.length,
        title: job.title,
        plate: job.plate,
        printerName: job.printerLabel ?? job.printer,
        ...(serial ? { serial } : {}),
        totalGrams: Math.round(job.totalGrams * 10) / 10,
        materials: [...new Set(job.slots.map((sl) => sl.type).filter(Boolean))],
        startedAt: Date.now(),
        outcome: "sent",
      });
    };

    if (targetMode === "connect") {
      const staged = stageBambuConnectFile(exported.bytes, displayName, job.plate);
      job.status = "opened";
      job.connectUrl = staged.url;
      job.connectPath = staged.externalPath;
      logRun();
      return { job };
    }

    if (targetMode === "bridge") {
      const bridged = await sendViaBambuBridge({
        bytes: exported.bytes,
        name: displayName,
        plate: job.plate,
        amsMapping: job.amsMapping,
        bedLeveling: job.bedLeveling,
        timelapse: job.timelapse,
        printerTarget: job.printerId,
      });
      if (!bridged.ok) {
        job.status = "failed";
        job.error = bridged.error;
        return { job };
      }
      job.status = "sent";
      job.remotePath = bridged.jobPath;
      logRun(job.printerId);
      return { job };
    }

    const result = await sendToBambuPrinter({
      bytes: exported.bytes,
      name: displayName,
      printerProfile: job.printer,
      plate: job.plate,
      amsMapping: job.amsMapping,
      expectedTrays: job.slots
        .filter((sl) => sl.trayIndex >= 0)
        .map((sl) => ({
          trayIndex: sl.trayIndex,
          slot: sl.slot,
          material: sl.spoolMaterial,
          color: sl.spoolColor,
          unassigned: sl.unassigned,
        })),
      printerTarget: job.printerId,
      plateCleared: opts.plateCleared,
      bedLeveling: job.bedLeveling,
      timelapse: job.timelapse,
    });

    if (!result.ok) {
      job.status = "failed";
      job.error = result.error;
      job.errorCode = result.code;
      return { job };
    }

    job.status = "sent";
    job.remotePath = result.remotePath;
    logRun(result.serial);
    return { job };
  } catch (err) {
    job.status = "failed";
    job.error = err instanceof Error ? err.message : String(err);
    return { job };
  }
}

/**
 * `send_print`: validates printability, printer model, per-plate filaments,
 * AMS slots, and filament runway, then stages a confirmation card without
 * starting physical printing.
 */
export const SEND_PRINT = {
  schema: z.object({
    plate: z.number().int().min(1).default(1).describe("1-based plate"),
    spool: z.string().optional().describe('AMS slot or "external" / "external-left" / "external-right" for 1-filament plate'),
    spools: z.array(z.string().min(1)).optional().describe("AMS slot per active filament in T-index order"),
    bed_leveling: z.boolean().optional().describe("bed leveling (default true)"),
    timelapse: z.boolean().optional().describe("timelapse (default false)"),
    mode: z.enum(PRINT_DELIVERY_MODES).optional().describe("delivery: connect, lan, or bridge"),
    printer: z.string().min(1).optional().describe("printer id, name, or serial"),
  }),
  description: "Stage a plate to print on a Bambu printer with chosen AMS slot(s); user must confirm on the card before printing starts.",
  readOnly: false,
  run: async (p: Doc, args: Record<string, unknown>): Promise<Result> => {
    const s = await builtDoc(p);
    if (!("id" in s)) return s;
    const staged = await stagePrintJob(s, {
      plate: typeof args.plate === "number" ? args.plate : 1,
      spool: typeof args.spool === "string" ? args.spool : undefined,
      spools: Array.isArray(args.spools) ? (args.spools as string[]) : undefined,
      bedLeveling: typeof args.bed_leveling === "boolean" ? args.bed_leveling : undefined,
      timelapse: typeof args.timelapse === "boolean" ? args.timelapse : undefined,
      mode: args.mode === "connect" || args.mode === "lan" || args.mode === "bridge" ? args.mode : undefined,
      printer: typeof args.printer === "string" ? args.printer : undefined,
    });
    if ("error" in staged) return refused(staged.error, staged.next);

    const { job } = staged;
    const grams = fmt(job.totalGrams, job.totalGrams < 10 ? 1 : 0);
    const slotLines = job.slots.map(
      (sl) =>
        `- T${sl.filamentIndex} → ${sl.slot === "external" ? "external spool" : sl.slot === "auto" ? "pick before printing" : `slot ${sl.slot}`}: ${sl.spoolLabel} (${sl.material}, ${fmt(sl.grams, sl.grams < 10 ? 1 : 0)} g)${sl.remainGrams !== undefined ? `, ~${sl.remainGrams} g left` : ""}`,
    );
    const reviewUrl = p.link(`/?session=${encodeURIComponent(s.id)}`);
    return {
      lines: [
        `staged print job for ${job.printer}${job.printerLabel ? ` (${job.printerLabel})` : ""}: plate ${job.plate}${job.totalPlates > 1 ? ` of ${job.totalPlates}` : ""} (${job.pieces.join(", ") || job.title}) — ${grams} g, ${printTime(job.seconds)}`,
        ...slotLines,
        ...(job.needsPlateClear ? [`note: printer is in ${job.printerStateCode ?? "FINISH"} — user must confirm the build plate is clear before starting`] : []),
        ...job.warnings.map((w) => `warning: ${w}`),
        `Nothing has been sent to the printer yet: the user must click Send to printer on the card or in the Print tab (${reviewUrl}).`,
      ],
      exit: OK,
      printJob: job,
      next: "tell the user the print card is ready to confirm and send",
    };
  },
};

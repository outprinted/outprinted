import { homedir } from "node:os";
import { scrubbed } from "@platform/shared/reporting.ts";
import { json } from "@platform/shared/response.ts";
import { type BambuPrinterView, PRINT_DELIVERY_MODES, type PrintDeliveryMode } from "../../shared/printJob";
import { changeSetup, setup } from "../../store/setup";
import {
  BAMBU_PRINTER,
  detectedStudioConfig,
  hasSavedBambuPrinters,
  listConfiguredPrinters,
  PRINTER_NOT_SET_UP,
  readBambuFresh,
} from "./bambu/printer";
import { reconcilePrintRuns } from "./bambu/runs";
import { printerLanEnabled } from "./inventory/store";
import { ANOTHER, BED_MM, FILAMENT_PROFILES, type FilamentProfile, type OwnPrinter, type Printer, type PrinterPick, PRINTERS } from "./printers";
import type { Loaded } from "./spools";

/**
 * Which printer a print is for: the one the person picked on this computer
 * (setup.json, store/setup.ts), one choice for every document and browser,
 * else `DEFAULT_BAMBU_PRINTER`. That one is only assumed: the tests, the
 * bench and an agent over MCP print for it before anyone picks, and the
 * Print tab and check_print say it was assumed, which is what makes an
 * agent ask the person which printer they have. A printer the list does not
 * have is picked by its bed alone, and is laid out on and not sliced.
 */

const DEFAULT_BAMBU_PRINTER = "Bambu Lab A1 0.4 nozzle";

const ASSUMED = PRINTERS.find((p) => p.name === DEFAULT_BAMBU_PRINTER)!;

/** The printer now, and whether it is assumed, not picked. */
export function printerNow(): { printer: Printer | OwnPrinter; assumed?: true } {
  const pick = picked();
  if (pick && "bed" in pick) return { printer: { name: ANOTHER, bed: pick.bed } };
  const listed = pick && PRINTERS.find((p) => p.name === pick.name);
  return listed ? { printer: listed } : { printer: ASSUMED, assumed: true };
}

/** Whether a printer is one the person gave by its bed alone. */
export const isOwn = (p: Printer | OwnPrinter): p is OwnPrinter => !("print" in p);

/** Why a print for a bed alone is not sliced, as the Print tab and check_print say it. */
export const OWN_UNSLICED = "the slicer here has no profile of a printer given by its bed alone, so its print is laid out on its bed and not sliced";

/** The Bambu filament profile preference on this computer ("auto" follows the loaded spool's brand). */
export function filamentProfileNow(): FilamentProfile {
  return setup().filamentProfile ?? "auto";
}

/** Explicit Bambu print delivery preference on this computer, or undefined when auto-selected by platform. */
function bambuSendModeNow(): PrintDeliveryMode | undefined {
  return setup().bambuSendMode;
}

/** Resolve active Bambu delivery mode: explicit user preference if usable on this OS, else Bambu Connect where supported. */
export function resolvedBambuSendMode(connectSupported: boolean, bridgeConfigured = false): PrintDeliveryMode {
  const saved = bambuSendModeNow();
  if (saved === "lan") return "lan";
  if (saved === "bridge") return bridgeConfigured ? "bridge" : connectSupported ? "connect" : "lan";
  if (saved === "connect") return connectSupported ? "connect" : "lan";
  return connectSupported ? "connect" : "lan";
}

/** What the Print tab and Settings show: the person's pick, none until they pick, the printer assumed until then, and their Bambu preferences. */
export interface PrinterChosen {
  picked: PrinterPick | null;
  assumed: string;
  filamentProfile?: FilamentProfile;
  bambuSendMode?: PrintDeliveryMode;
}

/** The person's pick, where it is one this release knows: a printer of the list, or a bed. */
function picked(): PrinterPick | undefined {
  const pick = setup().printer;
  return pick && ("bed" in pick ? bedOf(pick.bed) && pick : PRINTERS.some((p) => p.name === pick.name) && pick) ? pick : undefined;
}

/** A bed as typed, each way a number of mm within `BED_MM`, or none. */
function bedOf(v: unknown): [number, number, number] | undefined {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && n >= BED_MM.least && n <= BED_MM.most) ? (v as [number, number, number]) : undefined;
}

const chosen = (): PrinterChosen => {
  const s = setup();
  return {
    picked: picked() ?? null,
    assumed: DEFAULT_BAMBU_PRINTER,
    ...(s.filamentProfile ? { filamentProfile: s.filamentProfile } : {}),
    ...(s.bambuSendMode ? { bambuSendMode: s.bambuSendMode } : {}),
  };
};

/** `GET /api/printer/chosen`, and `POST` `{ name }`, `{ bed }`, `{ filamentProfile }`, or `{ bambuSendMode }`: the answer as it then stands. */
export const PRINTER_CHOSEN = {
  GET: async () => json(chosen()),
  POST: async ({ request }: { request: Request }) => {
    const body = (await request.json().catch(() => null)) as { name?: unknown; bed?: unknown; filamentProfile?: unknown; bambuSendMode?: unknown } | null;
    if (!body || typeof body !== "object") {
      return json({ error: `name is one of ${PRINTERS.map((p) => `"${p.name}"`).join(", ")}; or bed is another printer's width, depth and height, each ${BED_MM.least} to ${BED_MM.most} mm` }, 400);
    }
    const name = body.name;
    const bed = bedOf(body.bed);
    const hasProfile = "filamentProfile" in body && body.filamentProfile !== undefined;
    const profile = typeof body.filamentProfile === "string" && (FILAMENT_PROFILES as readonly string[]).includes(body.filamentProfile) ? (body.filamentProfile as FilamentProfile) : undefined;
    if (hasProfile && !profile) {
      return json({ error: `filamentProfile is one of ${FILAMENT_PROFILES.map((p) => `"${p}"`).join(", ")}` }, 400);
    }
    const hasSendMode = "bambuSendMode" in body && body.bambuSendMode !== undefined;
    const sendMode =
      body.bambuSendMode === "auto" || (typeof body.bambuSendMode === "string" && (PRINT_DELIVERY_MODES as readonly string[]).includes(body.bambuSendMode))
        ? (body.bambuSendMode as PrintDeliveryMode | "auto")
        : undefined;
    if (hasSendMode && !sendMode) {
      return json({ error: `bambuSendMode is one of ${[...PRINT_DELIVERY_MODES, "auto"].map((m) => `"${m}"`).join(", ")}` }, 400);
    }
    const hasPrinter = "name" in body || "bed" in body;
    if (!hasPrinter && !hasProfile && !hasSendMode) {
      return json({ error: `name is one of ${PRINTERS.map((p) => `"${p.name}"`).join(", ")}; or bed is another printer's width, depth and height, each ${BED_MM.least} to ${BED_MM.most} mm` }, 400);
    }
    if (hasPrinter && !bed && !(typeof name === "string" && PRINTERS.some((p) => p.name === name))) {
      return json({ error: `name is one of ${PRINTERS.map((p) => `"${p.name}"`).join(", ")}; or bed is another printer's width, depth and height, each ${BED_MM.least} to ${BED_MM.most} mm` }, 400);
    }
    changeSetup((s) => {
      let next = s;
      if (bed) next = { ...next, printer: { bed } };
      else if (typeof name === "string") next = { ...next, printer: { name } };
      if (profile) {
        if (profile === "auto") {
          const { filamentProfile: _, ...rest } = next;
          next = rest;
        } else {
          next = { ...next, filamentProfile: profile };
        }
      }
      if (sendMode) {
        if (sendMode === "auto") {
          const { bambuSendMode: _, ...rest } = next;
          next = rest;
        } else {
          next = { ...next, bambuSendMode: sendMode };
        }
      }
      return next;
    });
    return json(chosen());
  },
};

const LAN_OFF = "Bambu Lab LAN status is off. Turn it on to read loaded filament from your printer over your local network.";

/**
 * Read loaded filament and live status when standalone printers are saved,
 * Bambu Lab LAN status is opted in via inventory settings, or `BAMBU_STUDIO`
 * is explicitly configured; otherwise report opt-in state without reading
 * Bambu Studio access codes or scanning the LAN.
 */
export async function readPrinterStatus(opts: { target?: string; fresh?: boolean } = {}): Promise<{
  readonly loaded: Loaded;
  readonly until: number;
  readonly optIn: { readonly enabled: boolean; readonly configPath?: string };
  readonly printers: BambuPrinterView[];
  readonly bridgeConfigured: boolean;
}> {
  const hasSaved = hasSavedBambuPrinters();
  const enabled = hasSaved || Boolean(process.env.BAMBU_STUDIO?.trim()) || printerLanEnabled();
  const found = detectedStudioConfig();
  const optIn = { enabled, ...(found ? { configPath: scrubbed(found, [homedir()]) } : {}) };
  const printers = listConfiguredPrinters(enabled);
  const bridgeConfigured = Boolean(setup().bambuBridge?.command);
  if (!enabled) {
    return {
      loaded: { unavailable: found ? LAN_OFF : PRINTER_NOT_SET_UP },
      until: 0,
      optIn,
      printers,
      bridgeConfigured,
    };
  }
  const loaded = opts.fresh ? await readBambuFresh(opts.target) : await BAMBU_PRINTER.loaded(opts.target);
  if ("spools" in loaded && loaded.serial && loaded.state) {
    reconcilePrintRuns(loaded.serial, loaded.state);
  }
  return {
    loaded,
    until: opts.fresh ? 0 : BAMBU_PRINTER.until(opts.target),
    optIn,
    printers,
    bridgeConfigured,
  };
}

export const LOADED = {
  GET: async (call?: { request?: Request }) => {
    const q = call?.request ? new URL(call.request.url).searchParams : undefined;
    const target = q?.get("printer")?.trim() || undefined;
    const fresh = q?.get("fresh") === "1" || q?.get("fresh") === "true";
    return json({ ok: true, ...(await readPrinterStatus({ target, fresh })) });
  },
};

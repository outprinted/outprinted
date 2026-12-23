/**
 * Browser-safe types for Bambu printer configuration, live telemetry, decoded
 * HMS alerts, camera transport, staged print jobs, and preflight inspection,
 * shared across server routes, MCP commands, and the UI.
 */

export const BAMBU_CONNECT_DOCS_URL = "https://wiki.bambulab.com/en/software/bambu-connect";

export const PRINT_DELIVERY_MODES = ["connect", "lan", "bridge"] as const;
export type PrintDeliveryMode = (typeof PRINT_DELIVERY_MODES)[number];

export const PRINT_SPEED_MODES = ["silent", "standard", "sport", "ludicrous"] as const;
export type PrintSpeedMode = (typeof PRINT_SPEED_MODES)[number];

export type PrintFailureCode = "mqtt_verification_failed" | "unconfirmed" | "auth_control_required" | "preflight_failed";

export type CameraTransport = "tcp-6000" | "rtsps-322";

export type HmsSeverity = "fatal" | "serious" | "common" | "info";

/** Decoded Bambu Health Management System alert entry. */
export interface HmsIssue {
  /** Standard dashed hex code, e.g. "0500-0500-0001-0007". */
  code: string;
  severity: HmsSeverity;
  module: string;
  message: string;
}

/** Per-nozzle live telemetry (populated on dual-nozzle printers such as H2D/H2C/X2D). */
export interface PrinterNozzleInfo {
  /** Physical extruder index (0 = right/main, 1 = left/deputy). */
  id: number;
  role: "main" | "deputy";
  actual?: number;
  target?: number;
  active?: boolean;
  diameter?: number;
  type?: string;
  flow?: string;
}

/** Live printer temperatures, in degrees Celsius. */
export interface PrinterTemps {
  nozzle?: number;
  nozzleTarget?: number;
  bed?: number;
  bedTarget?: number;
  chamber?: number;
  chamberTarget?: number;
  nozzles?: PrinterNozzleInfo[];
}

/** Named printable object entry from a sliced 3MF plate (`Metadata/plate_<n>.json`). */
export interface PlateObjectInfo {
  id: number;
  name: string;
}

/** Offline inspection summary extracted from a sliced `.gcode.3mf` plate before dispatch. */
export interface PrintPreflightSummary {
  nozzleDiameters?: number[];
  nozzleTypes?: string[];
  nozzleFlows?: string[];
  bedType?: string;
  maxNozzleTemp?: number;
  maxBedTemp?: number;
  maxChamberTemp?: number;
  objects?: PlateObjectInfo[];
}

/** Browser-safe view of a configured Bambu printer (access code is never sent to the browser). */
export interface BambuPrinterView {
  id: string;
  name: string;
  serial: string;
  model?: string;
  host?: string;
  source: "saved" | "studio";
  active: boolean;
}

/** Bambu printer discovered on the local network via TLS port 8883 certificate CN scan. */
export interface DiscoveredBambuPrinter {
  host: string;
  serial: string;
  model?: string;
  alreadyConfigured?: boolean;
}

type PrintRunOutcome = "sent" | "printing" | "finished" | "failed" | "canceled";

/** Persistent outcome record for a print sent from a document version. */
export interface PrintRunRecord {
  id: string;
  sessionId: string;
  version: number;
  title: string;
  plate: number;
  printerName: string;
  serial?: string;
  totalGrams: number;
  materials: string[];
  startedAt: number;
  finishedAt?: number;
  outcome: PrintRunOutcome;
  progress?: number;
  layer?: number;
  totalLayers?: number;
}

/** Optional FULU BambuNetwork bridge configuration saved by the user. */
export interface BambuBridgeSettings {
  /** Path to the user-installed FULU bridge host binary (or wrapper command). */
  command: string;
  /** Optional directory holding Bambu's networking plug-in library. */
  pluginDir?: string;
  /** Preferred bridge session route: local LAN through the plug-in or Bambu Cloud. */
  mode?: "lan" | "cloud";
}

export interface PrintJobSlot {
  /** 0-based filament index in the sliced 3MF (matching G-code `T`-index). */
  filamentIndex: number;
  /** Filament preset name without printer suffix, e.g. "Bambu PETG HF". */
  material: string;
  /** Filament family reported by the slicer, e.g. "PETG", "PLA". */
  type: string;
  /** Part hex color "#rrggbb", or null when collapsed to a single material. */
  color: string | null;
  /** Sliced grams for this filament on the chosen plate. */
  grams: number;
  /** Chosen printer slot label, e.g. "1", "A2", "HT-A", "3H-1", "external", "external-left", "external-right", or "auto". */
  slot: string;
  /** Bambu `ams_mapping` tray index (0..15, 28..36 for AMS-3H, 128+ for AMS-HT, 254/255 for external, or -1 for auto). */
  trayIndex: number;
  /** Human-readable spool description, e.g. "black PETG". */
  spoolLabel: string;
  /** Loaded spool material family at staging time, re-checked before direct LAN printing. */
  spoolMaterial?: string;
  /** Spool hex color "#rrggbb", when reported. */
  spoolColor?: string;
  /** True when the seated spool had no assigned RFID/material at staging time. */
  unassigned?: boolean;
  /** Remaining grams on a tagged spool, when known. */
  remainGrams?: number;
  /** Runway or unassigned-spool warning specific to this slot, if any. */
  warning?: string;
}

type PrintJobStatus = "draft" | "sending" | "sent" | "opened" | "dismissed" | "failed";

export interface PrintJobDraft {
  id: string;
  sessionId: string;
  buildId: string;
  /** What names the slice it was staged from (cad/print/sliced.ts SlicedPlate): another since, and what was staged is not what would print. */
  slice: string;
  title: string;
  plate: number;
  totalPlates: number;
  pieces: string[];
  printer: string;
  /** Target Bambu printer identifier (saved id or serial) when multi-printer selection is used. */
  printerId?: string;
  printerLabel?: string;
  bed: string;
  process: string;
  seconds: number;
  /** Total sliced filament grams for this plate alone. */
  totalGrams: number;
  bedLeveling: boolean;
  timelapse: boolean;
  /** Selected delivery path: Bambu Connect handoff, direct LAN (Developer Mode), or optional FULU bridge. */
  mode: PrintDeliveryMode;
  /** True when this host OS can hand sliced `.gcode.3mf` files to Bambu Connect (Windows, macOS, or WSL). */
  connectSupported: boolean;
  /** True when a Bambu Connect installation was detected on this machine. */
  connectInstalled: boolean;
  /** True when a FULU BambuNetwork bridge executable is configured on this machine. */
  bridgeConfigured?: boolean;
  /** True when live telemetry indicates Bambu Authorization Control (raw `fun` bit 29) is active. */
  authControlRequired?: boolean;
  /** True when LAN printer config, reachability, and AMS slot mapping are ready for direct LAN submission. */
  lanReady: boolean;
  /** Reason direct LAN is unavailable for this staged draft, when `lanReady` is false. */
  lanReason?: string;
  /** True when printer is in FINISH or FAILED and the user must confirm the plate is clear. */
  needsPlateClear: boolean;
  printerStateCode?: string;
  /** Full project-order Bambu `ams_mapping` array (`-1` for filaments not used on this plate). */
  amsMapping: number[];
  slots: PrintJobSlot[];
  warnings: string[];
  preflight?: PrintPreflightSummary;
  status: PrintJobStatus;
  remotePath?: string;
  /** `bambu-connect://import-file?...` URI once staged for Bambu Connect. */
  connectUrl?: string;
  /** Host-native file path of the staged `.gcode.3mf` handed to Bambu Connect. */
  connectPath?: string;
  error?: string;
  errorCode?: PrintFailureCode;
  createdAt: number;
}

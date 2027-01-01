import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CustomAgentSpec } from "@platform/agent/acp/agents.ts";
import type { Connected, Connections } from "@platform/agent/connect.ts";
import { FILAMENT_PROFILES, type FilamentProfile, type PrinterPick } from "../cad/print/printers";
import { type SetupState, TOOL_TIMEOUT_S } from "../shared/door";
import { type BambuBridgeSettings, PRINT_DELIVERY_MODES, type PrintDeliveryMode } from "../shared/printJob";
import { DOCS, readKv, writeKv } from "./store";

/**
 * How the person makes their documents on the desktop app (`desktop.ts`
 * `isDesktop`): whether the Set up screen of the first start is done, the two
 * switches they change since (the agent in the app; their own coding agents
 * over MCP), which tools' configurations the app wrote itself into,
 * the printer they picked, and any saved standalone Bambu printers or bridge
 * settings. Kept atomically in `documents.db` (`kv`).
 */

/** Standalone Bambu Lab printer credentials saved locally in `documents.db` (`kv`). */
export interface SavedBambuPrinter {
  id: string;
  name: string;
  serial: string;
  code: string;
  host?: string;
  model?: string;
}

export interface Setup extends SetupState {
  connected: Connected[];
  /** Their printer, picked on the Print tab or in Settings: until then the default is assumed (src/cad/print/chosen.ts). */
  printer?: PrinterPick;
  /** Bambu filament preset family: "auto" follows the loaded spool's brand, "generic" forces Generic presets, "bambu" forces Bambu presets. */
  filamentProfile?: FilamentProfile;
  /** Bambu print submission transport: "connect", "lan" (Developer Mode), or "bridge" (optional FULU host). */
  bambuSendMode?: PrintDeliveryMode;
  /** Opt-in Bambu Lab LAN printer status reading (off by default when relying on Bambu Studio's config). */
  printerLan?: boolean;
  /** Standalone Bambu Lab printers configured directly without requiring Bambu Studio. */
  bambuPrinters?: SavedBambuPrinter[];
  /** Selected Bambu printer id or serial when multiple printers are configured. */
  activeBambuPrinter?: string;
  /** Optional FULU BambuNetwork bridge host configuration. */
  bambuBridge?: BambuBridgeSettings;
  /** Opt-in beta Labs features (Try it physics and Stress test FEA). */
  labs?: boolean;
  /** ACP agents the person added themselves (Settings' Coding agents), beside the built-in ones. */
  customAgents?: CustomAgentSpec[];
}

const KEY = "setup";
const LEGACY_FILE = () => join(DOCS, "setup.json");

/** Before the Set up screen is done: the agent in the app on, as it was before Set up existed, so an update takes nothing away; and no tool's door. */
const FIRST: Setup = { asked: false, agent: true, tools: false, connected: [] };

function savedPrintersOf(raw: unknown): { bambuPrinters: SavedBambuPrinter[] } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw.flatMap((item): SavedBambuPrinter[] => {
    if (!item || typeof item !== "object") return [];
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    const name = typeof o.name === "string" ? o.name.trim() : "";
    const serial = typeof o.serial === "string" ? o.serial.trim().toUpperCase() : "";
    const code = typeof o.code === "string" ? o.code.trim() : "";
    if (!id || !serial || !code) return [];
    const host = typeof o.host === "string" && o.host.trim() ? o.host.trim() : undefined;
    const model = typeof o.model === "string" && o.model.trim() ? o.model.trim() : undefined;
    return [{ id, name: name || serial, serial, code, ...(host ? { host } : {}), ...(model ? { model } : {}) }];
  });
  return list.length ? { bambuPrinters: list } : undefined;
}

function bridgeOf(raw: unknown): { bambuBridge: BambuBridgeSettings } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const command = typeof o.command === "string" ? o.command.trim() : "";
  if (!command) return undefined;
  const pluginDir = typeof o.pluginDir === "string" && o.pluginDir.trim() ? o.pluginDir.trim() : undefined;
  const mode = o.mode === "lan" || o.mode === "cloud" ? o.mode : undefined;
  return { bambuBridge: { command, ...(pluginDir ? { pluginDir } : {}), ...(mode ? { mode } : {}) } };
}

function customAgentsOf(raw: unknown): { customAgents: CustomAgentSpec[] } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw.flatMap((item): CustomAgentSpec[] => {
    if (!item || typeof item !== "object") return [];
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    const name = typeof o.name === "string" ? o.name.trim() : "";
    const command = typeof o.command === "string" ? o.command.trim() : "";
    if (!id || !name || !command) return [];
    const args = Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === "string" && a !== "") : [];
    return [{ id, name, command, ...(args.length ? { args } : {}) }];
  });
  return list.length ? { customAgents: list } : undefined;
}

function parseSetup(raw: string): Setup {
  const s = JSON.parse(raw) as Partial<Setup> | null;
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("setup is not a JSON object");
  const active = typeof s.activeBambuPrinter === "string" && s.activeBambuPrinter.trim() ? s.activeBambuPrinter.trim() : undefined;
  return {
    asked: s.asked === true,
    agent: s.agent !== false,
    tools: s.tools === true,
    ...(s.starAsked === true ? { starAsked: true } : {}),
    connected: Array.isArray(s.connected) ? s.connected.filter((c): c is Connected => !!c && typeof c.tool === "string" && typeof c.file === "string") : [],
    ...(pickOf(s.printer) ?? {}),
    ...(profileOf(s.filamentProfile) ?? {}),
    ...(sendModeOf(s.bambuSendMode) ?? {}),
    ...(s.printerLan === true ? { printerLan: true } : {}),
    ...(savedPrintersOf(s.bambuPrinters) ?? {}),
    ...(active ? { activeBambuPrinter: active } : {}),
    ...(bridgeOf(s.bambuBridge) ?? {}),
    ...(s.labs === true ? { labs: true } : {}),
    ...(customAgentsOf(s.customAgents) ?? {}),
  };
}

function read(): Setup {
  const kept = readKv(KEY);
  if (kept !== undefined) {
    try {
      return parseSetup(kept);
    } catch (e) {
      throw new Error("stored setup is damaged", { cause: e });
    }
  }
  // Migrate legacy `<DOCS>/setup.json` once into SQLite; back up corrupt files instead of silently overwriting them.
  const legacy = LEGACY_FILE();
  if (!existsSync(legacy)) return { ...FIRST };
  try {
    const migrated = parseSetup(readFileSync(legacy, "utf8"));
    writeKv(KEY, JSON.stringify(migrated));
    rmSync(legacy, { force: true });
    return migrated;
  } catch (e) {
    const backup = `${legacy}.corrupt`;
    try {
      renameSync(legacy, backup);
      console.error(`[cad] setup.json is damaged; backed up to ${backup}:`, e instanceof Error ? e.message : e);
    } catch {
      console.error("[cad] setup.json is damaged:", e instanceof Error ? e.message : e);
    }
    return { ...FIRST };
  }
}

/** A Bambu print delivery mode pick as stored, where it is one. */
function sendModeOf(m: unknown): { bambuSendMode: PrintDeliveryMode } | undefined {
  return typeof m === "string" && (PRINT_DELIVERY_MODES as readonly string[]).includes(m) ? { bambuSendMode: m as PrintDeliveryMode } : undefined;
}

/** A filament profile pick as stored, where it is one. */
function profileOf(p: unknown): { filamentProfile: FilamentProfile } | undefined {
  return typeof p === "string" && (FILAMENT_PROFILES as readonly string[]).includes(p) ? { filamentProfile: p as FilamentProfile } : undefined;
}

/** A printer pick as stored, where it is one. */
function pickOf(p: unknown): { printer: PrinterPick } | undefined {
  const o = p as { name?: unknown; bed?: unknown } | null | undefined;
  if (typeof o?.name === "string") return { printer: { name: o.name } };
  const bed = o?.bed;
  if (Array.isArray(bed) && bed.length === 3 && bed.every((v) => typeof v === "number" && Number.isFinite(v))) return { printer: { bed: bed as [number, number, number] } };
  return undefined;
}

/** The setup as it stands, read from `documents.db`. */
export function setup(): Setup {
  return read();
}

/** The setup changed and committed atomically to `documents.db`. */
export function changeSetup(change: (now: Setup) => Setup): Setup {
  const next = change(setup());
  writeKv(KEY, JSON.stringify(next));
  return next;
}

/** The tools' configurations the app wrote its MCP address into, as Connect keeps them (@platform/agent/connect.ts). */
export const connections: Connections = {
  connected: () => setup().connected,
  change: (next) => void changeSetup((s) => ({ ...s, connected: next(s.connected) })),
  timeoutS: TOOL_TIMEOUT_S,
};

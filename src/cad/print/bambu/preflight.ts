import { inflateRawSync } from "node:zlib";
import type { PlateObjectInfo, PrintPreflightSummary } from "../../../shared/printJob";
import { type BambuModelSpec, MATERIAL_TEMP_DEFAULTS } from "./models";

/**
 * Offline `.gcode.3mf` zip inspector and live-telemetry preflight validator:
 * reads plate metadata, printable object IDs (for `skip_objects`), declared
 * nozzle/bed settings, and G-code temperature peaks using Node's built-in zlib,
 * and cross-checks them against live printer hardware limits and Authorization
 * Control state (`fun` bit 29) before uploading.
 */

/** The plate a sliced file holds, as it numbers it, whichever of the print's it is: each is sliced as a project of its own (slice.ts). */
export const FILE_PLATE = 1;

/** Its G-code in the file, as the printer is told to start it. */
export const GCODE_ENTRY = `Metadata/plate_${FILE_PLATE}.gcode`;

const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_GCODE_BYTES = 64 * 1024 * 1024;

const BED_ALIASES: Readonly<Record<string, string>> = {
  "cool plate": "cool_plate",
  cool_plate: "cool_plate",
  "engineering plate": "eng_plate",
  eng_plate: "eng_plate",
  "high temp plate": "hot_plate",
  "smooth pei plate": "hot_plate",
  "smooth pei plate / high temp plate": "hot_plate",
  "high temperature plate": "hot_plate",
  hot_plate: "hot_plate",
  "textured pei plate": "textured_plate",
  textured_plate: "textured_plate",
  "supertack plate": "supertack_plate",
  "bambu cool plate supertack": "supertack_plate",
  "cool plate supertack": "supertack_plate",
  supertack_plate: "supertack_plate",
};

/** Normalize Bambu Studio / OrcaSlicer bed plate labels into canonical firmware tokens. */
function normalizeBedType(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (!clean) return undefined;
  return BED_ALIASES[clean] ?? BED_ALIASES[clean.replace(/[_-]+/g, " ")] ?? clean;
}

/** Normalize nozzle material strings reported by firmware and slicers. */
function normalizeNozzleType(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!clean || clean === "unknown") return undefined;
  if (clean.includes("hardened")) return "hardened_steel";
  if (clean.includes("stainless")) return "stainless_steel";
  if (clean.includes("tungsten")) return "tungsten_carbide";
  if (clean.includes("brass")) return "brass";
  return clean;
}

/** Normalize nozzle flow variant strings (`standard` vs `high_flow`). */
function normalizeNozzleFlow(raw: unknown): "standard" | "high_flow" | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (clean === "high_flow" || clean === "hf" || clean.includes("high_flow")) return "high_flow";
  if (clean === "standard" || clean === "std") return "standard";
  return undefined;
}

/**
 * Detect whether Bambu Authorization Control is active from the MQTT `fun`
 * capability hex bitmask (bit 29 = `1 << 29`).
 */
export function detectAuthControlRequired(status: Record<string, unknown>): boolean {
  const raw = status.fun;
  if (typeof raw === "string") {
    const trimmed = raw.trim().replace(/^0x/i, "");
    if (!trimmed || !/^[0-9a-f]+$/i.test(trimmed)) return false;
    try {
      return (BigInt(`0x${trimmed}`) & (1n << 29n)) !== 0n;
    } catch {
      return false;
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return (BigInt(Math.trunc(raw)) & (1n << 29n)) !== 0n;
  }
  return false;
}

/** A file in a zip archive, as its central directory lists it: where it is there, how long unpacked, and it unpacked, none where it is longer than `limit` or does not unpack. */
interface ZipEntry {
  name: string;
  size: number;
  read(limit?: number): Buffer | undefined;
}

/** A zip archive's entries, by Node's built-in zlib. */
function* zipEntries(bytes: Uint8Array): Generator<ZipEntry> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return;
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const end = Math.min(buf.length, cdOffset + cdSize);
  let pos = cdOffset;
  while (pos + 46 <= end && buf.readUInt32LE(pos) === 0x02014b50) {
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > end) break;
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    yield {
      name,
      size: uncompSize,
      read(limit = Math.max(1, uncompSize)) {
        if (uncompSize > limit || localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) return undefined;
        const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
        if (dataStart + compSize > buf.length) return undefined;
        const packed = buf.subarray(dataStart, dataStart + compSize);
        if (method === 0) return Buffer.from(packed);
        if (method !== 8) return undefined;
        try {
          return inflateRawSync(packed, { maxOutputLength: limit });
        } catch {
          // A corrupt entry, or one longer than it says.
          return undefined;
        }
      },
    };
  }
}

/** Whether a sliced file holds its plate's G-code, which OrcaSlicer may write one without. */
export const hasGcode = (bytes: Uint8Array): boolean => [...zipEntries(bytes)].some((e) => e.name === GCODE_ENTRY && e.size > 0);

/** A sliced file's G-code alone, as a printer that takes no 3MF prints it. */
export const gcodeOf = (bytes: Uint8Array): Uint8Array | undefined => [...zipEntries(bytes)].find((e) => e.name === GCODE_ENTRY)?.read();

/** Scan G-code lines for peak nozzle (`M104`/`M109`), bed (`M140`/`M190`), and chamber (`M141`/`M191`) targets. */
function scanGcodeTempPeaks(gcode: string): { maxNozzleTemp?: number; maxBedTemp?: number; maxChamberTemp?: number } {
  let maxNozzle = 0;
  let maxBed = 0;
  let maxChamber = 0;
  for (const rawLine of gcode.split(/\r?\n/)) {
    const semi = rawLine.indexOf(";");
    const line = (semi >= 0 ? rawLine.slice(0, semi) : rawLine).trim();
    if (!line || line[0] !== "M") continue;
    const cmd = /^M(104|109|140|190|141|191)\b(.*)$/.exec(line);
    if (!cmd) continue;
    const target = /\bS([+-]?\d+(?:\.\d+)?)\b/.exec(cmd[2]!);
    if (!target) continue;
    const temp = Number.parseFloat(target[1]!);
    if (!Number.isFinite(temp) || temp <= 0) continue;
    if (cmd[1] === "104" || cmd[1] === "109") maxNozzle = Math.max(maxNozzle, temp);
    else if (cmd[1] === "140" || cmd[1] === "190") maxBed = Math.max(maxBed, temp);
    else maxChamber = Math.max(maxChamber, temp);
  }
  return {
    ...(maxNozzle > 0 ? { maxNozzleTemp: maxNozzle } : {}),
    ...(maxBed > 0 ? { maxBedTemp: maxBed } : {}),
    ...(maxChamber > 0 ? { maxChamberTemp: maxChamber } : {}),
  };
}

export interface SlicedPlateInspection extends PrintPreflightSummary {
  /** Per-filament physical nozzle index (`0` = right/main, `1` = left/deputy) when declared on dual-nozzle plates. */
  filamentNozzleIndices?: number[];
  /** Material families declared in `project_settings.config`. */
  materials?: string[];
}

function parseNumberList(raw: unknown): number[] {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[;,]/) : [];
  return items
    .map((v) => (typeof v === "number" ? v : Number.parseFloat(String(v).trim())))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function parseStringList(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[;,]/) : [];
  return items.map((v) => String(v).trim()).filter(Boolean);
}

/** Inspect a sliced `.gcode.3mf` archive for plate metadata, objects, nozzle/bed settings, and G-code temp peaks. */
export function inspectSliced3mf(bytes: Uint8Array): SlicedPlateInspection {
  const projectKey = "Metadata/project_settings.config";
  const plateJsonKey = `Metadata/plate_${FILE_PLATE}.json`;
  const wanted = [projectKey, plateJsonKey, GCODE_ENTRY];
  const entries = new Map([...zipEntries(bytes)].filter((e) => wanted.includes(e.name)).map((e) => [e.name, e.read(e.name === GCODE_ENTRY ? MAX_GCODE_BYTES : MAX_METADATA_BYTES)]));

  let projectSettings: Record<string, unknown> = {};
  const projectBuf = entries.get(projectKey);
  if (projectBuf) {
    try {
      const parsed = JSON.parse(projectBuf.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) projectSettings = parsed as Record<string, unknown>;
    } catch {
      // Ignore unparseable metadata.
    }
  }

  let plateMeta: Record<string, unknown> = {};
  const plateBuf = entries.get(plateJsonKey);
  if (plateBuf) {
    try {
      const parsed = JSON.parse(plateBuf.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) plateMeta = parsed as Record<string, unknown>;
    } catch {
      // Ignore unparseable metadata.
    }
  }

  const nozzleDiameters = parseNumberList(projectSettings.nozzle_diameter);
  const nozzleTypes = parseStringList(projectSettings.nozzle_type).map(normalizeNozzleType).filter((v): v is string => Boolean(v));
  const nozzleFlows = parseStringList(projectSettings.nozzle_volume_type ?? projectSettings.nozzle_hrc)
    .map(normalizeNozzleFlow)
    .filter((v): v is "standard" | "high_flow" => Boolean(v));
  const bedType = normalizeBedType(plateMeta.bed_type ?? projectSettings.curr_bed_type);
  const materials = parseStringList(projectSettings.filament_type);

  const objects: PlateObjectInfo[] = [];
  if (Array.isArray(plateMeta.bbox_objects)) {
    const seenIds = new Set<number>();
    for (const item of plateMeta.bbox_objects) {
      if (!item || typeof item !== "object") continue;
      const obj = item as { id?: unknown; identify_id?: unknown; name?: unknown };
      const id = typeof obj.id === "number" ? obj.id : typeof obj.identify_id === "number" ? obj.identify_id : Number.NaN;
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!Number.isInteger(id) || id <= 0 || seenIds.has(id)) continue;
      if (/^wipe_?tower$/i.test(name)) continue;
      seenIds.add(id);
      objects.push({ id, name: name || `Object ${id}` });
    }
  }

  let filamentNozzleIndices: number[] | undefined;
  const rawFilMap = Array.isArray(plateMeta.filament_map) ? plateMeta.filament_map : undefined;
  const rawPhysMap = Array.isArray(plateMeta.physical_extruder_map) ? plateMeta.physical_extruder_map : undefined;
  if (rawFilMap && rawPhysMap) {
    const composed = rawFilMap.map((slot) => {
      const idx = typeof slot === "number" ? slot : Number.parseInt(String(slot), 10);
      const phys = Number.isInteger(idx) && idx >= 0 && idx < rawPhysMap.length ? rawPhysMap[idx] : undefined;
      return typeof phys === "number" && (phys === 0 || phys === 1) ? phys : -1;
    });
    if (composed.some((n) => n >= 0)) filamentNozzleIndices = composed;
  }

  const gcodeBuf = entries.get(GCODE_ENTRY);
  const peaks = gcodeBuf ? scanGcodeTempPeaks(gcodeBuf.toString("utf8")) : {};

  return {
    ...(nozzleDiameters.length ? { nozzleDiameters } : {}),
    ...(nozzleTypes.length ? { nozzleTypes } : {}),
    ...(nozzleFlows.length ? { nozzleFlows } : {}),
    ...(bedType ? { bedType } : {}),
    ...(materials.length ? { materials } : {}),
    ...(objects.length ? { objects } : {}),
    ...(filamentNozzleIndices ? { filamentNozzleIndices } : {}),
    ...peaks,
  };
}

/** Extract installed nozzle diameters/types/flow from legacy or V2 `device.nozzle` MQTT telemetry. */
export function liveNozzlesOf(status: Record<string, unknown>): Array<{ diameter?: number; type?: string; flow?: "standard" | "high_flow" }> {
  const device = status.device as { nozzle?: { info?: Array<Record<string, unknown>> } } | undefined;
  if (Array.isArray(device?.nozzle?.info) && device.nozzle.info.length > 0) {
    return device.nozzle.info.map((n) => {
      const diameter = typeof n.diameter === "number" ? n.diameter : Number.parseFloat(String(n.diameter ?? ""));
      const type = normalizeNozzleType(n.type);
      const flow = normalizeNozzleFlow(n.flow ?? n.volume_type);
      return {
        ...(Number.isFinite(diameter) && diameter > 0 ? { diameter } : {}),
        ...(type ? { type } : {}),
        ...(flow ? { flow } : {}),
      };
    });
  }
  const diameter = typeof status.nozzle_diameter === "number" ? status.nozzle_diameter : Number.parseFloat(String(status.nozzle_diameter ?? ""));
  const type = normalizeNozzleType(status.nozzle_type);
  const flow = normalizeNozzleFlow(status.nozzle_volume_type);
  if (!Number.isFinite(diameter) && !type && !flow) return [];
  return [
    {
      ...(Number.isFinite(diameter) && diameter > 0 ? { diameter } : {}),
      ...(type ? { type } : {}),
      ...(flow ? { flow } : {}),
    },
  ];
}

export interface PreflightValidation {
  /** Blocking safety errors that must stop direct LAN submission. */
  errors: string[];
  /** Non-blocking advisories surfaced on the confirmation card. */
  warnings: string[];
  authControlRequired: boolean;
}

/**
 * Cross-check an inspected `.gcode.3mf` plate against live printer status and
 * hardware limits before uploading: catches nozzle mismatches, temperature peak
 * exceedances, bed plate mismatches, and Authorization Control upfront.
 */
export function validatePreflightAgainstPrinter(
  inspection: SlicedPlateInspection,
  status: Record<string, unknown>,
  model?: BambuModelSpec,
): PreflightValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const authControlRequired = detectAuthControlRequired(status);

  // Nozzle diameter, type, and flow checks against live telemetry.
  const liveNozzles = liveNozzlesOf(status);
  if (liveNozzles.length > 0) {
    const slicedDiams = inspection.nozzleDiameters ?? [];
    for (let i = 0; i < Math.min(liveNozzles.length, slicedDiams.length); i++) {
      const liveDiam = liveNozzles[i]!.diameter;
      const wantedDiam = slicedDiams[i]!;
      if (liveDiam !== undefined && Math.abs(liveDiam - wantedDiam) > 0.02) {
        errors.push(`nozzle mismatch: sliced for a ${wantedDiam} mm nozzle, but the printer reports a ${liveDiam} mm nozzle installed`);
      }
    }
    const slicedTypes = inspection.nozzleTypes ?? [];
    for (let i = 0; i < Math.min(liveNozzles.length, slicedTypes.length); i++) {
      const liveType = liveNozzles[i]!.type;
      const wantedType = slicedTypes[i]!;
      if (liveType && liveType !== wantedType) {
        // Hardened/tungsten nozzles safely print stainless profiles; the reverse is a wear warning or block for abrasive CF.
        const liveHarder = (liveType === "hardened_steel" || liveType === "tungsten_carbide") && wantedType === "stainless_steel";
        if (liveHarder) {
          warnings.push(`sliced for ${wantedType.replace(/_/g, " ")} nozzle, printer has ${liveType.replace(/_/g, " ")} installed`);
        } else {
          errors.push(`nozzle material mismatch: sliced for ${wantedType.replace(/_/g, " ")}, but printer reports ${liveType.replace(/_/g, " ")}`);
        }
      }
    }
    const slicedFlows = inspection.nozzleFlows ?? [];
    for (let i = 0; i < Math.min(liveNozzles.length, slicedFlows.length); i++) {
      const liveFlow = liveNozzles[i]!.flow;
      const wantedFlow = slicedFlows[i]!;
      if (liveFlow && wantedFlow === "high_flow" && liveFlow !== "high_flow") {
        errors.push("nozzle flow mismatch: sliced for a high-flow nozzle, but the printer reports a standard-flow nozzle");
      }
    }
  }

  // Hardware temperature ceiling checks.
  if (model) {
    if (inspection.maxNozzleTemp !== undefined && inspection.maxNozzleTemp > model.maxNozzleTemp) {
      errors.push(`G-code commands ${inspection.maxNozzleTemp}°C nozzle temp, above ${model.model}'s ${model.maxNozzleTemp}°C limit`);
    }
    if (inspection.maxBedTemp !== undefined && inspection.maxBedTemp > model.maxBedTemp) {
      errors.push(`G-code commands ${inspection.maxBedTemp}°C bed temp, above ${model.model}'s ${model.maxBedTemp}°C limit`);
    }
    if (inspection.maxChamberTemp !== undefined && inspection.maxChamberTemp > 0) {
      if (model.maxChamberTemp === 0) {
        warnings.push(`G-code requests ${inspection.maxChamberTemp}°C active chamber heating, which ${model.model} does not support`);
      } else if (inspection.maxChamberTemp > model.maxChamberTemp) {
        errors.push(`G-code commands ${inspection.maxChamberTemp}°C chamber temp, above ${model.model}'s ${model.maxChamberTemp}°C limit`);
      }
    }
  }

  // Material temperature sanity check when a single material family is declared.
  if (inspection.maxNozzleTemp !== undefined && inspection.materials?.length) {
    const ceilings = inspection.materials
      .map((m) => MATERIAL_TEMP_DEFAULTS[m.toUpperCase()]?.ceiling)
      .filter((c): c is number => c !== undefined);
    if (ceilings.length === inspection.materials.length) {
      const maxAllowed = Math.max(...ceilings);
      if (inspection.maxNozzleTemp > maxAllowed + 20) {
        warnings.push(`peak G-code nozzle temp (${inspection.maxNozzleTemp}°C) is unusually high for ${inspection.materials.join("/")}`);
      }
    }
  }

  // Bed plate check when the printer reports its detected/selected plate type.
  const liveBed = normalizeBedType((status.plate as { type?: unknown } | undefined)?.type ?? status.bed_type);
  if (liveBed && inspection.bedType && liveBed !== inspection.bedType) {
    warnings.push(`build plate mismatch: sliced for ${inspection.bedType.replace(/_/g, " ")}, printer reports ${liveBed.replace(/_/g, " ")}`);
  }

  return { errors, warnings, authControlRequired };
}

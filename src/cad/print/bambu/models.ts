import type { CameraTransport } from "../../../shared/printJob";

/**
 * Bambu Lab hardware model registry, serial-prefix detection, transport routing
 * rules, temperature ceilings, and `ams_mapping2` encoding for single-nozzle,
 * dual-nozzle (H2D / H2D Pro / H2C / X2D), and AMS-3H (H3C) printers.
 */

export interface BambuModelSpec {
  /** Three-character uppercase serial prefix. */
  readonly prefix: string;
  /** Display / profile base name, e.g. "Bambu Lab H2D". */
  readonly model: string;
  /** Number of physical nozzles (1 or 2). */
  readonly nozzles: 1 | 2;
  /** True on H2 / P2 / A2 / X2 / H3 models that expect `ams_mapping2` alongside `ams_mapping`. */
  readonly usesAmsMapping2: boolean;
  /** FTPS upload directory: SD root `/` on H2/H3/X2 series, `/cache` on A1/P1/X1/P2S/A2L. */
  readonly uploadDir: "/" | "/cache";
  /** `project_file` URL scheme (`file:///sdcard/...` on X1 series, `ftp:///...` elsewhere). */
  readonly projectUrlScheme: "sdcard" | "ftp";
  /** Chamber camera protocol. */
  readonly cameraTransport: CameraTransport;
  /** True on dual-nozzle printers with separate left (`254`) and right (`255`) external spool holders. */
  readonly dualExternalTrays: boolean;
  /** True on H3C printers with a 9-dock AMS-3H tool rack (absolute tray indices 28..36, `ams_id: 32`). */
  readonly hasAms3h: boolean;
  /** Safe hardware ceilings in degrees Celsius used for preflight G-code verification. */
  readonly maxNozzleTemp: number;
  readonly maxBedTemp: number;
  readonly maxChamberTemp: number;
}

const BAMBU_MODELS: readonly BambuModelSpec[] = [
  { prefix: "039", model: "Bambu Lab A1", nozzles: 1, usesAmsMapping2: false, uploadDir: "/cache", projectUrlScheme: "ftp", cameraTransport: "tcp-6000", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 100, maxChamberTemp: 0 },
  { prefix: "030", model: "Bambu Lab A1 mini", nozzles: 1, usesAmsMapping2: false, uploadDir: "/cache", projectUrlScheme: "ftp", cameraTransport: "tcp-6000", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 80, maxChamberTemp: 0 },
  { prefix: "01S", model: "Bambu Lab P1P", nozzles: 1, usesAmsMapping2: false, uploadDir: "/cache", projectUrlScheme: "ftp", cameraTransport: "tcp-6000", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 100, maxChamberTemp: 0 },
  { prefix: "01P", model: "Bambu Lab P1S", nozzles: 1, usesAmsMapping2: false, uploadDir: "/cache", projectUrlScheme: "ftp", cameraTransport: "tcp-6000", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 100, maxChamberTemp: 0 },
  { prefix: "00M", model: "Bambu Lab X1 Carbon", nozzles: 1, usesAmsMapping2: false, uploadDir: "/cache", projectUrlScheme: "sdcard", cameraTransport: "rtsps-322", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 110, maxChamberTemp: 60 },
  { prefix: "00W", model: "Bambu Lab X1", nozzles: 1, usesAmsMapping2: false, uploadDir: "/cache", projectUrlScheme: "sdcard", cameraTransport: "rtsps-322", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 110, maxChamberTemp: 60 },
  { prefix: "03W", model: "Bambu Lab X1E", nozzles: 1, usesAmsMapping2: false, uploadDir: "/cache", projectUrlScheme: "sdcard", cameraTransport: "rtsps-322", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 320, maxBedTemp: 120, maxChamberTemp: 65 },
  { prefix: "26A", model: "Bambu Lab A2L", nozzles: 1, usesAmsMapping2: true, uploadDir: "/cache", projectUrlScheme: "ftp", cameraTransport: "tcp-6000", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 100, maxChamberTemp: 0 },
  { prefix: "22E", model: "Bambu Lab P2S", nozzles: 1, usesAmsMapping2: true, uploadDir: "/cache", projectUrlScheme: "ftp", cameraTransport: "rtsps-322", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 300, maxBedTemp: 110, maxChamberTemp: 60 },
  { prefix: "093", model: "Bambu Lab H2S", nozzles: 1, usesAmsMapping2: true, uploadDir: "/", projectUrlScheme: "ftp", cameraTransport: "rtsps-322", dualExternalTrays: false, hasAms3h: false, maxNozzleTemp: 350, maxBedTemp: 120, maxChamberTemp: 65 },
  { prefix: "094", model: "Bambu Lab H2D", nozzles: 2, usesAmsMapping2: true, uploadDir: "/", projectUrlScheme: "ftp", cameraTransport: "rtsps-322", dualExternalTrays: true, hasAms3h: false, maxNozzleTemp: 350, maxBedTemp: 120, maxChamberTemp: 65 },
  { prefix: "239", model: "Bambu Lab H2D Pro", nozzles: 2, usesAmsMapping2: true, uploadDir: "/", projectUrlScheme: "ftp", cameraTransport: "rtsps-322", dualExternalTrays: true, hasAms3h: false, maxNozzleTemp: 350, maxBedTemp: 120, maxChamberTemp: 65 },
  { prefix: "31B", model: "Bambu Lab H2C", nozzles: 2, usesAmsMapping2: true, uploadDir: "/", projectUrlScheme: "ftp", cameraTransport: "rtsps-322", dualExternalTrays: true, hasAms3h: false, maxNozzleTemp: 350, maxBedTemp: 120, maxChamberTemp: 65 },
  { prefix: "20P", model: "Bambu Lab X2D", nozzles: 2, usesAmsMapping2: true, uploadDir: "/", projectUrlScheme: "ftp", cameraTransport: "rtsps-322", dualExternalTrays: true, hasAms3h: false, maxNozzleTemp: 350, maxBedTemp: 120, maxChamberTemp: 65 },
  { prefix: "32X", model: "Bambu Lab H3C", nozzles: 1, usesAmsMapping2: true, uploadDir: "/", projectUrlScheme: "ftp", cameraTransport: "rtsps-322", dualExternalTrays: false, hasAms3h: true, maxNozzleTemp: 350, maxBedTemp: 120, maxChamberTemp: 65 },
];

export const AMS_HT_FIRST_ID = 128;
export const AMS_3H_UNIT_ID = 32;
export const AMS_3H_TRAY_FIRST = 28;
export const AMS_3H_TRAY_COUNT = 9;
export const EXTERNAL_TRAY_LEFT = 254;
export const EXTERNAL_TRAY_RIGHT = 255;

/** Default safe nozzle temperature bands for manual `ams_filament_setting` declarations. */
export const MATERIAL_TEMP_DEFAULTS: Readonly<Record<string, { min: number; max: number; ceiling: number; genericId: string }>> = {
  PLA: { min: 190, max: 230, ceiling: 250, genericId: "GFL99" },
  PETG: { min: 220, max: 260, ceiling: 280, genericId: "GFG99" },
  TPU: { min: 200, max: 240, ceiling: 260, genericId: "GFU99" },
  "TPU-AMS": { min: 210, max: 245, ceiling: 260, genericId: "GFU98" },
  ASA: { min: 240, max: 280, ceiling: 300, genericId: "GFB98" },
  ABS: { min: 240, max: 280, ceiling: 300, genericId: "GFB99" },
  PA: { min: 260, max: 300, ceiling: 320, genericId: "GFN99" },
  "PA-CF": { min: 260, max: 300, ceiling: 330, genericId: "GFN98" },
  PC: { min: 260, max: 290, ceiling: 310, genericId: "GFC99" },
  PVA: { min: 190, max: 220, ceiling: 240, genericId: "GFS99" },
  SUPPORT: { min: 190, max: 230, ceiling: 260, genericId: "GFS00" },
};

/** Look up hardware spec by printer serial prefix. */
export function bambuModelSpecFromSerial(serial: string): BambuModelSpec | undefined {
  const upper = serial.trim().toUpperCase();
  return BAMBU_MODELS.find((m) => upper.startsWith(m.prefix));
}

/** Compute the FTPS remote upload path for a job filename on a given serial. */
export function bambuRemotePath(serial: string, fileName: string): string {
  const spec = bambuModelSpecFromSerial(serial);
  const clean = fileName.replace(/^\/+/, "");
  return spec?.uploadDir === "/" ? `/${clean}` : `/cache/${clean}`;
}

/** Compute the `project_file` MQTT `url` for a remote path on a given serial. */
export function bambuProjectFileUrl(serial: string, remotePath: string): string {
  const spec = bambuModelSpecFromSerial(serial);
  const normalized = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
  return spec?.projectUrlScheme === "sdcard" ? `file:///sdcard${normalized}` : `ftp://${normalized}`;
}

export interface AmsMapping2Entry {
  ams_id: number;
  slot_id: number;
}

/**
 * Convert a single tray index from `ams_mapping` into its `{ ams_id, slot_id }`
 * pair for `ams_mapping2`: unused `-1` maps to `{ ams_id: 255, slot_id: 255 }`,
 * 4-slot AMS `0..15` splits by 4, H3C AMS-3H `28..36` maps to `ams_id: 32`,
 * AMS-HT `128+` maps to `slot_id: 0`, and external trays `254`/`255` keep their ids.
 */
function trayIndexToMapping2(trayIndex: number): AmsMapping2Entry {
  if (trayIndex < 0) return { ams_id: 255, slot_id: 255 };
  if (trayIndex === EXTERNAL_TRAY_LEFT) return { ams_id: EXTERNAL_TRAY_LEFT, slot_id: 0 };
  if (trayIndex === EXTERNAL_TRAY_RIGHT) return { ams_id: EXTERNAL_TRAY_RIGHT, slot_id: 0 };
  if (trayIndex >= AMS_HT_FIRST_ID) return { ams_id: trayIndex, slot_id: 0 };
  if (trayIndex >= AMS_3H_TRAY_FIRST && trayIndex < AMS_3H_TRAY_FIRST + AMS_3H_TRAY_COUNT) {
    return { ams_id: AMS_3H_UNIT_ID, slot_id: trayIndex - AMS_3H_TRAY_FIRST };
  }
  return { ams_id: Math.floor(trayIndex / 4), slot_id: trayIndex % 4 };
}

/** Build the parallel `ams_mapping2` array required by H2/P2S/A2L/X2D/H3C firmware. */
function buildAmsMapping2(amsMapping: readonly number[]): AmsMapping2Entry[] {
  return amsMapping.map(trayIndexToMapping2);
}

/** True when a tray index refers to an external spool holder (254 single/left, 255 right on dual-nozzle). */
function isExternalTrayIndex(trayIndex: number): boolean {
  return trayIndex === EXTERNAL_TRAY_LEFT || trayIndex === EXTERNAL_TRAY_RIGHT;
}

/**
 * Build the `use_ams`, `ams_mapping`, and optional `ams_mapping2` fields for a
 * `project_file` MQTT payload according to the target printer model's firmware rules.
 */
export function buildProjectAmsFields(
  serial: string,
  amsMapping: readonly number[],
): { use_ams: boolean; ams_mapping?: number[]; ams_mapping2?: AmsMapping2Entry[] } {
  const spec = bambuModelSpecFromSerial(serial);
  const activeTrays = amsMapping.filter((slot) => slot >= 0);
  const usesExternalOnly = activeTrays.length > 0 && activeTrays.every(isExternalTrayIndex);
  const useAms = activeTrays.length > 0 && !usesExternalOnly;

  if (spec?.usesAmsMapping2) {
    // H2/P2S/X2D/H3C firmware requires project-length mapping and parallel ams_mapping2 whenever filaments are declared.
    if (amsMapping.length === 0) return { use_ams: false };
    return {
      use_ams: useAms,
      ams_mapping: [...amsMapping],
      ams_mapping2: buildAmsMapping2(amsMapping),
    };
  }

  return {
    use_ams: useAms,
    ...(useAms ? { ams_mapping: [...amsMapping] } : {}),
  };
}

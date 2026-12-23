import type { HmsIssue, HmsSeverity } from "../../../shared/printJob";

/**
 * Clean-room Bambu Lab Health Management System (HMS) code formatter and
 * human-readable error decoder covering common hardware, filament, AMS,
 * thermal, motion, and security/authorization alerts, with structured module
 * and severity fallback for unrecognized firmware codes.
 */

/** HMS code emitted when Bambu Authorization Control rejects an unsigned local MQTT command. */
export const HMS_MQTT_VERIFY_FAILED = "0500_0500_0001_0007";

const MODULES: Readonly<Record<string, string>> = {
  "0300": "Motion & Heating",
  "0500": "System & Security",
  "0700": "AMS",
  "0701": "AMS 2",
  "0702": "AMS 3",
  "0703": "AMS 4",
  "0C00": "Vision & Lidar",
  "1200": "AMS Filament",
  "1201": "AMS 2 Filament",
  "1202": "AMS 3 Filament",
  "1203": "AMS 4 Filament",
};

const KNOWN_HMS: Readonly<Record<string, { severity: HmsSeverity; message: string }>> = {
  // System & security
  "0500_0500_0001_0007": {
    severity: "fatal",
    message: "MQTT command verification failed (Authorization Control active — enable LAN Only + Developer Mode, or use Bambu Connect / bridge)",
  },
  "0500_0300_0001_0002": { severity: "serious", message: "MicroSD card read/write error; check or re-seat the SD card" },
  "0500_0300_0001_0003": { severity: "serious", message: "MicroSD card is missing or not mounted" },
  "0500_0400_0001_0001": { severity: "common", message: "Chamber camera offline or disconnected" },
  "0500_0400_0001_0008": { severity: "common", message: "Wi-Fi connection unstable or signal weak" },

  // Motion, thermal & bed
  "0300_0100_0001_0001": { severity: "fatal", message: "Heatbed temperature sensor (NTC) open circuit or abnormal" },
  "0300_0100_0001_0002": { severity: "fatal", message: "Heatbed failed to heat as expected" },
  "0300_0200_0001_0001": { severity: "fatal", message: "Nozzle temperature sensor abnormal or disconnected" },
  "0300_0200_0001_0002": { severity: "fatal", message: "Nozzle failed to reach target temperature (heater abnormal)" },
  "0300_0200_0001_0007": { severity: "fatal", message: "Nozzle thermal runaway or heater short detected" },
  "0300_0300_0001_0001": { severity: "serious", message: "Hotend cooling fan speed abnormal or stalled" },
  "0300_0300_0001_0002": { severity: "serious", message: "Part cooling fan speed abnormal" },
  "0300_0A00_0001_0001": { severity: "fatal", message: "Toolhead front housing cover fell off" },
  "0300_0A00_0001_0004": { severity: "serious", message: "Filament cutter handle is stuck" },
  "0300_0B00_0001_0001": { severity: "fatal", message: "Z-axis homing failed; check for obstructions under the build plate" },
  "0300_0C00_0001_0001": { severity: "serious", message: "Auto bed leveling sensor force reading abnormal" },
  "0300_0D00_0001_0001": { severity: "serious", message: "XY-axis homing failed; check belt tension and gantry clearance" },
  "0300_0E00_0001_0001": { severity: "serious", message: "Build plate not detected or placed incorrectly" },
  "0300_1200_0002_0001": { severity: "common", message: "Filament runout detected on the toolhead sensor" },
  "0300_1200_0002_0002": { severity: "serious", message: "Possible nozzle clog or extruder slip detected" },
  "0300_1700_0001_0001": { severity: "common", message: "Front chamber door is open" },
  "0300_1800_0001_0001": { severity: "serious", message: "Chamber heater or chamber temperature sensor abnormal" },

  // Vision & lidar
  "0C00_0100_0001_0001": { severity: "common", message: "Lidar calibration or first-layer inspection camera lens may be dirty" },
  "0C00_0300_0002_0002": { severity: "serious", message: "Spaghetti or detached extrusion defect detected by camera" },
  "0C00_0300_0002_0004": { severity: "common", message: "First-layer defect detected; inspect the bed before continuing" },
  "0C00_0300_0003_0008": { severity: "common", message: "Build plate localization marker does not match the sliced plate type" },

  // AMS & filament feeding (normalized for unit 0..3 via wildcard prefix matching below)
  "0700_2000_0002_0001": { severity: "serious", message: "AMS slot filament has run out; load a new spool" },
  "0700_2000_0002_0002": { severity: "serious", message: "AMS failed to feed filament to the extruder; check for tangles or PTFE friction" },
  "0700_2000_0002_0003": { severity: "serious", message: "AMS failed to pull back filament from the toolhead; check the cutter and PTFE tube" },
  "0700_2000_0002_0004": { severity: "serious", message: "AMS failed to cut or unload the previous filament" },
  "0700_4000_0002_0001": { severity: "serious", message: "AMS assist motor overloaded; spool may be tangled or stuck" },
  "0700_4500_0002_0001": { severity: "serious", message: "External filament spool is empty or tangled" },
  "0700_5000_0002_0001": { severity: "common", message: "AMS communication timeout; check the 6-pin/4-pin bus cable" },
  "0700_8000_0002_0001": { severity: "common", message: "AMS failed to read spool RFID tag" },
  "1200_2000_0002_0001": { severity: "serious", message: "Filament spool tangled or blocked in AMS feeder" },
  "1200_2000_0002_0002": { severity: "serious", message: "Filament ran out during printing" },
};

/** Format a Bambu HMS `{ attr, code }` pair as standard uppercase `XXXX_XXXX_XXXX_XXXX`. */
function formatHmsCode(attr: number, code: number): string {
  const hi = (attr >>> 0).toString(16).toUpperCase().padStart(8, "0");
  const lo = (code >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return `${hi.slice(0, 4)}_${hi.slice(4)}_${lo.slice(0, 4)}_${lo.slice(4)}`;
}

/** Infer HMS severity from the standard Bambu `code` upper-word severity nibble (1=fatal, 2=serious, 3=common, 4=info). */
function severityOf(code: number): HmsSeverity {
  const level = (code >>> 16) & 0xffff;
  if (level === 1) return "fatal";
  if (level === 2) return "serious";
  if (level === 4) return "info";
  return "common";
}

/** Resolve module label from the top 16 bits of `attr`. */
function moduleOf(prefix: string): string {
  return MODULES[prefix] ?? `Printer (${prefix})`;
}

/** Decode one HMS `{ attr, code }` entry into a human-readable `HmsIssue`. */
export function decodeHmsEntry(attr: number, code: number): HmsIssue {
  const raw = formatHmsCode(attr, code);
  const prefix = raw.slice(0, 4);
  const dashed = raw.replace(/_/g, "-");
  // Normalize secondary AMS unit prefixes (0701..0703 -> 0700, 1201..1203 -> 1200) for table lookup.
  const normalized = /^070[1-3]_/.test(raw)
    ? `0700_${raw.slice(5)}`
    : /^120[1-3]_/.test(raw)
      ? `1200_${raw.slice(5)}`
      : raw;
  const known = KNOWN_HMS[raw] ?? KNOWN_HMS[normalized];
  const mod = moduleOf(prefix);
  if (known) {
    return { code: dashed, severity: known.severity, module: mod, message: known.message };
  }
  const severity = severityOf(code);
  return {
    code: dashed,
    severity,
    module: mod,
    message: `${mod} ${severity} alert (${dashed})`,
  };
}

/** Extract raw uppercase `XXXX_XXXX_XXXX_XXXX` codes from an MQTT `hms` array. */
export function hmsCodesOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { attr, code } = item as { attr?: unknown; code?: unknown };
    if (typeof attr === "number" && typeof code === "number" && Number.isFinite(attr) && Number.isFinite(code)) {
      out.push(formatHmsCode(attr, code));
    }
  }
  return out;
}

/** Decode an MQTT `hms` array into deduplicated human-readable `HmsIssue` items. */
export function decodeHmsList(raw: unknown): HmsIssue[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: HmsIssue[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { attr, code } = item as { attr?: unknown; code?: unknown };
    if (typeof attr !== "number" || typeof code !== "number" || !Number.isFinite(attr) || !Number.isFinite(code)) continue;
    const issue = decodeHmsEntry(attr, code);
    if (seen.has(issue.code)) continue;
    seen.add(issue.code);
    out.push(issue);
  }
  return out;
}

/** Concise one-line summary of decoded HMS alerts for error messages and agent reports. */
export function formatHmsSummary(issues: readonly HmsIssue[]): string {
  return issues.map((i) => `${i.code}: ${i.message}`).join("; ");
}

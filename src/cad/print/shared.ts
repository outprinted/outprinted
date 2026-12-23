import { fmt } from "@platform/shared/fmt.ts";

/** Browser-safe print helpers shared by server and UI. */

/** Print time formatted to the minute: "45 min", "3 h 54 min". */
export function printTime(seconds: number): string {
  const m = Math.max(1, Math.round(seconds / 60));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** A filament weight as the Print tab and print sheet say it: "< 0.1 g", "4.2 g", "312 g", "1.25 kg". */
export function grams(g: number): string {
  if (g < 0.1) return "< 0.1 g";
  if (g < 10) return `${fmt(g, 1)} g`;
  if (g < 1000) return `${Math.round(g)} g`;
  return `${fmt(g / 1000, 2)} kg`;
}

/** A preset's name without the printer's, which every one of a printer's presets ends in: "Bambu PLA Basic" of "Bambu PLA Basic @BBL A1". */
export const presetSaid = (name: string): string => name.replace(/\s*@.*$/, "");

type Colored = { ok: boolean; colors?: unknown[] } | null | undefined;

/** True when a successful build sets two or more filament colors (eligible for AMS optimization). */
export const printsInColors = (r: Colored): boolean => !!r?.ok && (r.colors?.length ?? 0) > 1;

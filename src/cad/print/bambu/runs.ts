import type { PrintRunRecord } from "../../../shared/printJob";
import { readKv, writeKv } from "../../../store/store";
import type { PrinterStateInfo } from "../spools";

/**
 * Persistent print-run log stored in `documents.db` (`kv` key `"print-runs"`),
 * recording every print sent from a document version and reconciling its live
 * progress and completion (`finished` / `failed` / `canceled`) from printer
 * telemetry.
 */

const KEY = "print-runs";
const MAX_RUNS = 200;
const ACTIVE_OUTCOMES = new Set(["sent", "printing"]);
const PRINTING_CODES = new Set(["RUNNING", "PREPARE", "PAUSE"]);

function loadAll(): PrintRunRecord[] {
  const raw = readKv(KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PrintRunRecord[]) : [];
  } catch {
    return [];
  }
}

function saveAll(runs: PrintRunRecord[]): void {
  writeKv(KEY, JSON.stringify(runs.slice(-MAX_RUNS)));
}

/** Record a newly sent print run for a document version. */
export function recordPrintRun(run: PrintRunRecord): void {
  const all = loadAll().filter((r) => r.id !== run.id);
  all.push(run);
  saveAll(all);
}

/** List print runs recorded for one document, newest first. */
export function listPrintRuns(sessionId: string): PrintRunRecord[] {
  return loadAll()
    .filter((r) => r.sessionId === sessionId)
    .sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Reconcile the newest unfinalized run on `serial` against fresh live telemetry
 * so version history reflects active progress and final outcome automatically.
 */
export function reconcilePrintRuns(serial: string, state: PrinterStateInfo): void {
  const cleanSerial = serial.trim().toUpperCase();
  if (!cleanSerial) return;
  const all = loadAll();
  let idx = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    const r = all[i]!;
    if (r.serial?.toUpperCase() === cleanSerial && ACTIVE_OUTCOMES.has(r.outcome)) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return;

  const cur = all[idx]!;
  let changed = false;
  const next: PrintRunRecord = { ...cur };

  if (PRINTING_CODES.has(state.code)) {
    if (next.outcome !== "printing") {
      next.outcome = "printing";
      changed = true;
    }
    if (state.progress !== undefined && next.progress !== state.progress) {
      next.progress = state.progress;
      changed = true;
    }
    if (state.layer !== undefined && next.layer !== state.layer) {
      next.layer = state.layer;
      changed = true;
    }
    if (state.totalLayers !== undefined && next.totalLayers !== state.totalLayers) {
      next.totalLayers = state.totalLayers;
      changed = true;
    }
  } else if (state.code === "FINISH" && next.outcome === "printing") {
    next.outcome = "finished";
    next.progress = 100;
    next.finishedAt = Date.now();
    changed = true;
  } else if (state.code === "FAILED" && next.outcome === "printing") {
    next.outcome = "failed";
    next.finishedAt = Date.now();
    changed = true;
  }

  if (changed) {
    all[idx] = next;
    saveAll(all);
  }
}

/** Mark the newest active print run on `serial` as canceled after `cancelBambuPrint` succeeds. */
export function markPrintRunCanceled(serial: string): void {
  const cleanSerial = serial.trim().toUpperCase();
  if (!cleanSerial) return;
  const all = loadAll();
  for (let i = all.length - 1; i >= 0; i--) {
    const r = all[i]!;
    if (r.serial?.toUpperCase() === cleanSerial && ACTIVE_OUTCOMES.has(r.outcome)) {
      all[i] = { ...r, outcome: "canceled", finishedAt: Date.now() };
      saveAll(all);
      return;
    }
  }
}

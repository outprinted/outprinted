import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite } from "@platform/shared/files.ts";
import { changeSetup, setup } from "../../../store/setup";
import { DOCS } from "../../../store/store";
import type { Stock } from "./stock";

/**
 * Local JSON store (`<DOCS>/inventory.json`) for on-hand hardware/filament
 * lines (`items`, in insertion order) and `colorsFromPrinter` (defaults to on).
 * `printerLan` (opt-in Bambu Lab LAN status reading) lives in `setup` (`documents.db` `kv`),
 * migrated once from any legacy `inventory.json` entry.
 */

type StoredInventory = { items: unknown[]; colorsFromPrinter?: boolean; printerLan?: boolean };

const inventoryPath = () => join(DOCS, "inventory.json");

let backupSeq = 0;

/** Move a corrupt inventory file aside so a subsequent write never destroys the user's unreadable data. */
function backupCorrupt(path: string): void {
  const backup = `${path}.corrupt.${Date.now()}-${backupSeq++}`;
  renameSync(path, backup);
  console.error(`[cad] backed up corrupt inventory file to ${backup}`);
}

function readStored(): StoredInventory {
  const path = inventoryPath();
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { items: [] };
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    backupCorrupt(path);
    return { items: [] };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    ("items" in parsed && (parsed as { items?: unknown }).items !== undefined && !Array.isArray((parsed as { items?: unknown }).items))
  ) {
    backupCorrupt(path);
    return { items: [] };
  }
  const s = parsed as Partial<StoredInventory>;
  return { ...s, items: Array.isArray(s.items) ? s.items : [] };
}

function writeStored(s: StoredInventory): void {
  mkdirSync(DOCS, { recursive: true });
  atomicWrite(inventoryPath(), JSON.stringify(s, null, 1), { sync: true });
}

const idOf = (record: unknown) => (record && typeof record === "object" ? (record as { id?: unknown }).id : undefined);

const LIMITS = { kind: 40, name: 200, lines: 1000 };

const AMOUNT = "amount is { n }, or left out for some";

/** Trimmed, and refused with `why` where nothing or more than `most` characters is left. */
const said = (most: number, why: string) => z.string(why).trim().min(1, why).max(most, why);

/** A line as sent or stored, its fields checked in order, each refused with what it should be; an id that is no string is not one. */
const LINE = z.object({
  id: z.string().min(1).optional().catch(undefined),
  kind: said(LIMITS.kind, `kind is a heading of at most ${LIMITS.kind} characters, e.g. "Magnets"`),
  name: said(LIMITS.name, `name is what it is, as a shop lists it, at most ${LIMITS.name} characters`),
  amount: z.object({ n: z.number(AMOUNT).refine((n) => Number.isInteger(n) && n >= 0, AMOUNT) }, AMOUNT).optional(),
});

/** A line as sent or stored, checked: the line, its id kept when it has one, or why it is not one. */
export function stockFrom(v: unknown): (Omit<Stock, "id"> & { id?: string }) | { refused: string } {
  const read = LINE.safeParse(v && typeof v === "object" && !Array.isArray(v) ? v : {});
  if (!read.success) return { refused: read.error.issues[0]!.message };
  const { id, kind, name, amount } = read.data;
  return { ...(id ? { id } : {}), kind, name, ...(amount ? { amount: { n: amount.n } } : {}) };
}

/** Lines as stored, checked; one that is not a line is left out. */
const checked = (lines: unknown[]): Stock[] => lines.map(stockFrom).filter((s): s is Stock => !("refused" in s) && !!s.id);

/** Inventory lines in the order they were added; malformed lines are skipped. */
export const readInventory = async (): Promise<Stock[]> => checked(readStored().items);

/** Whether a multi-color part takes its colors from what is loaded in the printer: on unless turned off. */
export const colorsFromPrinter = async (): Promise<boolean> => readStored().colorsFromPrinter !== false;

/** Turn printer-color selection on or off; returns the new state. */
export async function setColorsFromPrinter(on: boolean): Promise<boolean> {
  const s = readStored();
  if (on) delete s.colorsFromPrinter;
  else s.colorsFromPrinter = false;
  writeStored(s);
  return on;
}

let legacyLanCheckedDocs: string | null = null;

/** Best-effort one-time strip of a legacy `printerLan` field from `inventory.json` without re-reading disk on every check. */
function stripLegacyPrinterLan(migrate: boolean): boolean {
  if (legacyLanCheckedDocs === DOCS) return false;
  try {
    const s = readStored();
    legacyLanCheckedDocs = DOCS;
    if (!("printerLan" in s)) return false;
    const was = s.printerLan === true;
    delete s.printerLan;
    writeStored(s);
    if (migrate && was) changeSetup((cur) => ({ ...cur, printerLan: true }));
    return was;
  } catch {
    return false;
  }
}

/** Whether reading loaded filament from a Bambu Lab printer over the local network is opted in (off by default). */
export function printerLanEnabled(): boolean {
  if (setup().printerLan === true) return true;
  return stripLegacyPrinterLan(true);
}

/** Turn opt-in Bambu Lab LAN printer status reading on or off. */
export function setPrinterLan(on: boolean): void {
  changeSetup(({ printerLan: _, ...rest }) => (on ? { ...rest, printerLan: true } : rest));
  stripLegacyPrinterLan(false);
}

/** Add a line, or update the one with its id; returns the updated inventory or a refusal. */
export async function putStock(line: Omit<Stock, "id"> & { id?: string }): Promise<Stock[] | { refused: string }> {
  const s = readStored();
  if (line.id) {
    if (!s.items.some((r) => idOf(r) === line.id)) return { refused: "no line of the inventory has that id" };
    writeStored({ ...s, items: s.items.map((r) => (idOf(r) === line.id ? { ...line, id: line.id } : r)) });
  } else {
    if (s.items.length >= LIMITS.lines) return { refused: `the inventory holds at most ${LIMITS.lines} lines` };
    writeStored({ ...s, items: [...s.items, { ...line, id: randomUUID().slice(0, 8) }] });
  }
  return readInventory();
}

/** Remove a line by id; returns the updated inventory. */
export async function dropStock(id: string): Promise<Stock[]> {
  const s = readStored();
  writeStored({ ...s, items: s.items.filter((r) => idOf(r) !== id) });
  return readInventory();
}

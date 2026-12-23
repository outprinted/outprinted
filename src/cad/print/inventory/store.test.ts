import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOCS } from "../../../store/store";
import { printerLanEnabled, putStock, readInventory, setPrinterLan } from "./store";

/**
 * Inventory persistence resilience (`store.ts`): distinguishes missing files
 * from corrupt JSON (backing up damaged files before resetting) and surfaces
 * filesystem read errors rather than wiping on-hand records.
 */
const inventoryFile = () => join(DOCS, "inventory.json");

afterEach(() => {
  vi.restoreAllMocks();
  setPrinterLan(false);
  for (const name of readdirSync(DOCS, { withFileTypes: true }).map((d) => d.name)) {
    if (name.startsWith("inventory.json")) rmSync(join(DOCS, name), { recursive: true, force: true });
  }
});

describe("inventory store error handling", () => {
  it("treats ENOENT as an empty inventory without creating any backup", async () => {
    expect(await readInventory()).toEqual([]);
    expect(readdirSync(DOCS).filter((f) => f.includes("corrupt"))).toEqual([]);
  });

  it("backs up corrupt JSON before resetting so subsequent writes never lose the original file", async () => {
    mkdirSync(DOCS, { recursive: true });
    writeFileSync(inventoryFile(), "{not-valid-json");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await readInventory()).toEqual([]);
    const backups = readdirSync(DOCS).filter((f) => f.startsWith("inventory.json.corrupt."));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(DOCS, backups[0]!), "utf8")).toBe("{not-valid-json");
    expect(errors).toHaveBeenCalled();

    const saved = await putStock({ kind: "Magnets", name: "6x3mm" });
    expect(Array.isArray(saved) && saved).toHaveLength(1);
    expect(readFileSync(join(DOCS, backups[0]!), "utf8")).toBe("{not-valid-json");
  });

  it("surfaces non-ENOENT read errors instead of treating the inventory as empty", async () => {
    mkdirSync(inventoryFile(), { recursive: true });
    await expect(readInventory()).rejects.toThrow();
    await expect(putStock({ kind: "Screws", name: "M3" })).rejects.toThrow();
  });

  it("defaults printerLan to false and persists opt-in changes alongside inventory items", async () => {
    expect(printerLanEnabled()).toBe(false);
    await putStock({ kind: "Magnets", name: "6x3mm" });
    expect(printerLanEnabled()).toBe(false);

    setPrinterLan(true);
    expect(printerLanEnabled()).toBe(true);
    expect(await readInventory()).toHaveLength(1);

    setPrinterLan(false);
    expect(printerLanEnabled()).toBe(false);
    expect(await readInventory()).toHaveLength(1);
  });
});

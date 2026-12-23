import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DOCS } from "../../../store/store";
import { BAMBU_PRINTER } from "../bambu/printer";
import { LOADED } from "../chosen";
import type { Loaded } from "../spools";
import { INVENTORY_ROUTE } from "./inventory";
import { setPrinterLan } from "./store";

/**
 * The inventory command and routes (`/api/inventory`, `/api/printer`), beside
 * opt-in Bambu Lab LAN status gating.
 */

const savedEnv = {
  BAMBU_STUDIO: process.env.BAMBU_STUDIO,
  HOME: process.env.HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  APPDATA: process.env.APPDATA,
  WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
  WSL_INTEROP: process.env.WSL_INTEROP,
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setPrinterLan(false);
  try {
    for (const name of readdirSync(DOCS)) {
      if (name.startsWith("inventory.json")) rmSync(join(DOCS, name), { recursive: true, force: true });
    }
  } catch {
    // DOCS not created yet.
  }
});

function isolateHome() {
  const dir = mkdtempSync(join(tmpdir(), "inv-printer-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  delete process.env.BAMBU_STUDIO;
  delete process.env.WSL_DISTRO_NAME;
  delete process.env.WSL_INTEROP;
  process.env.HOME = dir;
  process.env.XDG_CONFIG_HOME = join(dir, ".config");
  process.env.APPDATA = join(dir, "AppData");
  return dir;
}

function writeFakeStudioConfig(homeDir: string): string {
  const conf =
    process.platform === "win32"
      ? join(homeDir, "AppData", "BambuStudio", "BambuStudio.conf")
      : process.platform === "darwin"
        ? join(homeDir, "Library", "Application Support", "BambuStudio", "BambuStudio.conf")
        : join(homeDir, ".config", "BambuStudio", "BambuStudio.conf");
  mkdirSync(join(conf, ".."), { recursive: true });
  writeFileSync(conf, JSON.stringify({ access_code: { "01P00SECRET": "SUPERSECRET" } }));
  return conf;
}

async function callInventoryTool(): Promise<string[]> {
  const { createMcpServer } = await import("../../../mcp/server");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ appUrl: "http://app.test/" }).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const result = await client.callTool({ name: "inventory", arguments: {} });
  return (result.content as Array<{ text: string }>)[0].text.split("\n").filter((l) => !l.startsWith('- "'));
}

/** The inventory command's answer with LAN opt-in enabled and a stubbed printer reading. */
async function answered(loaded: Loaded): Promise<string[]> {
  setPrinterLan(true);
  vi.spyOn(BAMBU_PRINTER, "loaded").mockResolvedValue(loaded);
  return callInventoryTool();
}

const patchInventory = (body: unknown) =>
  INVENTORY_ROUTE.PATCH({
    request: new Request("http://app.test/api/inventory", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });

describe("the inventory command", () => {
  it("says a printer with no filament changer and nothing on its holder has nothing loaded, not a list with no slot in it", async () => {
    const lines = await answered({ spools: [] });
    expect(lines).toContain("Nothing is loaded in the printer: it reports no filament changer and no spool on its holder.");
    expect(lines).not.toContain("Loaded in the printer now:");
  });

  it("never reads BambuStudio.conf or scans the LAN when printerLan is off, and enables reading once opted in or BAMBU_STUDIO is set", async () => {
    const homeDir = isolateHome();
    const loadedSpy = vi.spyOn(BAMBU_PRINTER, "loaded").mockResolvedValue({ spools: [{ slot: "1", material: "PLA", color: "#ffffff" }] });
    vi.spyOn(BAMBU_PRINTER, "until").mockReturnValue(123_456);

    // Default off with no config on disk: reports not set up, optIn disabled without configPath, zero printer calls.
    const noConf = (await (await LOADED.GET()).json()) as { ok: boolean; loaded: Loaded; until: number; optIn: { enabled: boolean; configPath?: string } };
    expect(noConf).toEqual({
      ok: true,
      loaded: { unavailable: expect.stringMatching(/^No printer is set up here/) },
      until: 0,
      optIn: { enabled: false },
      printers: [],
      bridgeConfigured: false,
    });
    expect(loadedSpy).not.toHaveBeenCalled();

    // Default off with a local BambuStudio.conf present: reports opt-in prompt + configPath, never reads access code or scans LAN.
    writeFakeStudioConfig(homeDir);
    const withConf = (await (await LOADED.GET()).json()) as { ok: boolean; loaded: Loaded; until: number; optIn: { enabled: boolean; configPath?: string } };
    expect(withConf).toEqual({
      ok: true,
      loaded: { unavailable: "Bambu Lab LAN status is off. Turn it on to read loaded filament from your printer over your local network." },
      until: 0,
      optIn: { enabled: false, configPath: expect.stringContaining("BambuStudio.conf") },
      printers: [],
      bridgeConfigured: false,
    });
    expect(JSON.stringify(withConf)).not.toContain("SUPERSECRET");
    expect(loadedSpy).not.toHaveBeenCalled();

    // MCP inventory command also stays gated off and never invokes BAMBU_PRINTER.loaded().
    const mcpOff = await callInventoryTool();
    expect(mcpOff.join("\n")).toContain("Bambu Lab LAN status is off.");
    expect(loadedSpy).not.toHaveBeenCalled();

    // GET /api/inventory reports printerLan: false; PATCH turns it on and persists it.
    const initialInv = (await (await INVENTORY_ROUTE.GET()).json()) as { ok: boolean; colorsFromPrinter: boolean; printerLan: boolean };
    expect(initialInv).toMatchObject({ ok: true, colorsFromPrinter: true, printerLan: false });

    expect((await patchInventory({})).status).toBe(400);
    expect((await patchInventory({ printerLan: "yes" })).status).toBe(400);

    const patchedOn = (await (await patchInventory({ printerLan: true })).json()) as { ok: boolean; colorsFromPrinter: boolean; printerLan: boolean };
    expect(patchedOn).toMatchObject({ ok: true, colorsFromPrinter: true, printerLan: true });

    // Once opted in, GET /api/printer reads the printer and reports optIn.enabled = true.
    const enabledRes = (await (await LOADED.GET()).json()) as { ok: boolean; loaded: Loaded; until: number; optIn: { enabled: boolean; configPath?: string } };
    expect(enabledRes).toMatchObject({
      ok: true,
      loaded: { spools: [{ slot: "1", material: "PLA", color: "#ffffff" }] },
      until: 123_456,
      optIn: { enabled: true, configPath: expect.stringContaining("BambuStudio.conf") },
      bridgeConfigured: false,
    });
    expect(JSON.stringify(enabledRes)).not.toContain("SUPERSECRET");
    expect(loadedSpy).toHaveBeenCalledTimes(1);

    // Turning printerLan back off gates it again, unless BAMBU_STUDIO is explicitly set.
    const patchedOff = (await (await patchInventory({ printerLan: false, colorsFromPrinter: false })).json()) as { ok: boolean; colorsFromPrinter: boolean; printerLan: boolean };
    expect(patchedOff).toMatchObject({ ok: true, colorsFromPrinter: false, printerLan: false });
    expect((await (await LOADED.GET()).json()) as { optIn: { enabled: boolean } }).toMatchObject({ optIn: { enabled: false } });
    expect(loadedSpy).toHaveBeenCalledTimes(1);

    // Explicit BAMBU_STUDIO env override enables reading even when printerLan is false.
    process.env.BAMBU_STUDIO = join(homeDir, "nonexistent.conf");
    const envEnabled = (await (await LOADED.GET()).json()) as { ok: boolean; optIn: { enabled: boolean; configPath?: string } };
    expect(envEnabled.optIn).toEqual({ enabled: true });
    expect(loadedSpy).toHaveBeenCalledTimes(2);
  });
});

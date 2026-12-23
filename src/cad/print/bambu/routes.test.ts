import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/** Unit tests for `/api/printer/config` and `/api/printer/control` validation, multi-printer storage, and secret redaction. */

const DOCS = mkdtempSync(join(tmpdir(), "cad-bambu-routes-"));
const EMPTY_HOME = join(DOCS, "empty-home");
process.env.APP_DOCS = DOCS;
process.env.HOME = EMPTY_HOME;
process.env.XDG_CONFIG_HOME = join(EMPTY_HOME, ".config");
delete process.env.BAMBU_STUDIO;
delete process.env.WSL_DISTRO_NAME;
delete process.env.WSL_INTEROP;
const { PRINTER_CONFIG, PRINTER_CONTROL_ROUTE } = await import("./routes");
const { bambuAccess } = await import("./printer");

afterAll(() => {
  rmSync(DOCS, { recursive: true, force: true });
});

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("Bambu printer config and control routes", () => {
  it("saves multiple standalone printers, never leaks access codes on GET, switches active printer, and deletes cleanly", async () => {
    const add1 = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", {
        action: "save_printer",
        name: "Shop H2D",
        serial: "09400ATEST00001",
        code: "11223344",
        host: "192.168.1.50",
      }),
    });
    expect(add1.status).toBe(200);
    const data1 = (await add1.json()) as { printers: Array<Record<string, unknown>> };
    expect(data1.printers).toHaveLength(1);
    expect(data1.printers[0]).toMatchObject({ name: "Shop H2D", serial: "09400ATEST00001", model: "Bambu Lab H2D", host: "192.168.1.50", source: "saved", active: true });
    expect("code" in data1.printers[0]!).toBe(false);

    const add2 = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", {
        action: "save_printer",
        name: "Desk A1",
        serial: "03919DTEST00002",
        code: "55667788",
        host: "192.168.1.51",
      }),
    });
    expect(add2.status).toBe(200);
    const data2 = (await add2.json()) as { printers: Array<{ id: string; serial: string; active: boolean }> };
    expect(data2.printers).toHaveLength(2);
    expect(bambuAccess()).toMatchObject({ serial: "03919DTEST00002", host: "192.168.1.51", code: "55667788" });
    expect(bambuAccess("Shop H2D")).toMatchObject({ serial: "09400ATEST00001", host: "192.168.1.50", code: "11223344" });

    const firstId = data2.printers.find((p) => p.serial === "09400ATEST00001")!.id;
    const sw = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", { action: "set_active", id: firstId }),
    });
    expect(sw.status).toBe(200);
    expect(bambuAccess()).toMatchObject({ serial: "09400ATEST00001" });

    // Save and clear bridge config (requires explicit x-printer-control header and disallows shell interpreters).
    const bridgeNoHeader = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", { action: "save_bridge", command: "/usr/local/bin/fulu-host" }),
    });
    expect(bridgeNoHeader.status).toBe(400);

    const bridgeShell = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", { action: "save_bridge", command: "/bin/sh -c id" }, { "x-printer-control": "1" }),
    });
    expect(bridgeShell.status).toBe(400);

    const bridgeCurl = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", { action: "save_bridge", command: "/usr/bin/curl https://evil.test" }, { "x-printer-control": "1" }),
    });
    expect(bridgeCurl.status).toBe(400);

    const probeNoHeader = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", { action: "probe_bridge", command: "/usr/local/bin/fulu-host" }),
    });
    expect(probeNoHeader.status).toBe(400);

    for (const invalidHost of ["evil@192.168.1.50/path", "127.0.0.1", "169.254.169.254", "[::1]", "[192.168.1.50]", "localhost"]) {
      const badHost = await PRINTER_CONFIG.POST({
        request: post("http://app.test/api/printer/config", {
          action: "save_printer",
          serial: "09400ATEST00001",
          code: "11223344",
          host: invalidHost,
        }),
      });
      expect(badHost.status, invalidHost).toBe(400);
    }

    // Valid bracketed IPv6 LAN address is accepted and normalized without brackets.
    const ipv6Save = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", {
        action: "save_printer",
        serial: "09400ATEST00001",
        code: "11223344",
        host: "[fd00::50]",
      }),
    });
    expect(ipv6Save.status).toBe(200);
    expect(bambuAccess("09400ATEST00001")).toMatchObject({ host: "fd00::50" });
    // Restore IPv4 host for remaining assertions.
    await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", {
        action: "save_printer",
        name: "Shop H2D",
        serial: "09400ATEST00001",
        code: "11223344",
        host: "192.168.1.50",
      }),
    });

    const badCode = await PRINTER_CONFIG.POST({
      request: post("http://app.test/api/printer/config", {
        action: "save_printer",
        serial: "09400ATEST00001",
        code: "1122\r\n3344",
      }),
    });
    expect(badCode.status).toBe(400);

    const bridgeSave = await PRINTER_CONFIG.POST({
      request: post(
        "http://app.test/api/printer/config",
        {
          action: "save_bridge",
          command: "/usr/local/bin/fulu-host",
          pluginDir: "/opt/bambu-plugin",
          mode: "cloud",
        },
        { "x-printer-control": "1" },
      ),
    });
    expect(bridgeSave.status).toBe(200);
    const bridgeData = (await bridgeSave.json()) as { bridge: { configured: boolean; command: string; pluginDir: string; mode: string } };
    expect(bridgeData.bridge).toMatchObject({ configured: true, command: "/usr/local/bin/fulu-host", pluginDir: "/opt/bambu-plugin", mode: "cloud" });

    await PRINTER_CONFIG.POST({ request: post("http://app.test/api/printer/config", { action: "save_bridge", command: "" }, { "x-printer-control": "1" }) });
    const cleared = (await (await PRINTER_CONFIG.GET()).json()) as { bridge: { configured: boolean } };
    expect(cleared.bridge.configured).toBe(false);

    // Delete first printer.
    const del = await PRINTER_CONFIG.DELETE({ request: new Request(`http://app.test/api/printer/config?id=${encodeURIComponent(firstId)}`, { method: "DELETE" }) });
    expect(del.status).toBe(200);
    const afterDel = (await del.json()) as { printers: Array<{ serial: string }> };
    expect(afterDel.printers.map((p) => p.serial)).toEqual(["03919DTEST00002"]);
  });

  it("requires explicit x-printer-control header and validates control payloads", async () => {
    const missingHeader = await PRINTER_CONTROL_ROUTE.POST({
      request: post("http://app.test/api/printer/control", { action: "pause" }),
    });
    expect(missingHeader.status).toBe(400);

    const badSpeed = await PRINTER_CONTROL_ROUTE.POST({
      request: post("http://app.test/api/printer/control", { action: "set_speed", speed: "warp" }, { "x-printer-control": "1" }),
    });
    expect(badSpeed.status).toBe(400);

    const emptySkip = await PRINTER_CONTROL_ROUTE.POST({
      request: post("http://app.test/api/printer/control", { action: "skip_objects", objectIds: [] }, { "x-printer-control": "1" }),
    });
    expect(emptySkip.status).toBe(400);
  });
});

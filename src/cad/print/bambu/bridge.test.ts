import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bambuBridgeStatus, probeBambuBridge, sendViaBambuBridge } from "./bridge";

/** Unit tests for the optional FULU BambuNetwork RBJP framed RPC bridge client. */

const DIR = mkdtempSync(join(tmpdir(), "cad-bambu-bridge-"));
const MOCK_HOST = join(DIR, "mock-fulu-host.mjs");

beforeAll(() => {
  // Minimal mock FULU host implementing the 16-byte RBJP stdio frame protocol.
  writeFileSync(
    MOCK_HOST,
    `
const MAGIC = 0x52424a50;
let buf = Buffer.alloc(0);
function writeFrame(id, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(16);
  head.writeUInt32LE(MAGIC, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(id, 8);
  head.writeUInt32LE(body.length, 12);
  const full = Buffer.concat([head, body]);
  // Split across an arbitrary boundary inside the 16-byte header to exercise incremental frame decoding.
  process.stdout.write(full.subarray(0, 10));
  setTimeout(() => process.stdout.write(full.subarray(10)), 5);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 16) {
    if (buf.readUInt32LE(0) !== MAGIC) process.exit(2);
    const id = buf.readUInt32LE(8);
    const len = buf.readUInt32LE(12);
    if (buf.length < 16 + len) return;
    const req = JSON.parse(buf.subarray(16, 16 + len).toString("utf8"));
    buf = buf.subarray(16 + len);
    if (req.method === "bambu_network_get_version") writeFrame(id, { ok: true, version: "1.0.0-mock" });
    else if (req.method === "bambu_network_create_agent") writeFrame(id, { ok: true, agent_handle: 7 });
    else if (req.method === "bambu_network_start") writeFrame(id, { ok: true });
    else if (req.method === "bambu_network_start_print") {
      if (req.payload.project_name === "FAIL_JOB") writeFrame(id, { ok: false, result: -2120, error: "cloud refused" });
      else writeFrame(id, { ok: true, result: 0, ams_mapping2: req.payload.ams_mapping2 });
    } else writeFrame(id, { ok: true });
  }
});
`,
    "utf8",
  );
});

afterAll(() => {
  rmSync(DIR, { recursive: true, force: true });
});

describe("FULU BambuNetwork bridge client", () => {
  it("probes version and dispatches prints across split RBJP frames through a configured bridge host", async () => {
    const cmd = `"${process.execPath}" "${MOCK_HOST}"`;
    expect(bambuBridgeStatus({ command: cmd, mode: "lan" })).toMatchObject({ configured: true, available: true, mode: "lan" });

    const probe = await probeBambuBridge({ command: cmd, mode: "lan" });
    expect(probe).toEqual({ ok: true, version: "1.0.0-mock" });

    const sent = await sendViaBambuBridge({
      bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      name: "Bracket",
      plate: 1,
      amsMapping: [0, 1],
      bridgeOverride: { command: cmd, mode: "lan" },
      accessOverride: { serial: "09400A000000001", code: "12345678", host: "127.0.0.1" },
    });
    expect(sent.ok).toBe(true);
    if (sent.ok) rmSync(sent.jobPath, { force: true });

    const failed = await sendViaBambuBridge({
      bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      name: "FAIL_JOB",
      plate: 1,
      amsMapping: [0],
      bridgeOverride: { command: cmd, mode: "cloud" },
      accessOverride: { serial: "09400A000000001", code: "12345678" },
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain("cloud refused");
  });
});

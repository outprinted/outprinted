import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cancelBambuPrint,
  clearBambuHmsErrors,
  pauseBambuPrint,
  rereadBambuAmsRfid,
  resumeBambuPrint,
  setBambuAmsSlot,
  setBambuChamberLight,
  setBambuPrintSpeed,
  skipBambuObjects,
} from "./control";

/** Loopback TLS MQTT tests for Bambu active job control, HMS clearing, AMS slot declaration, and RFID re-read. */

const SERIAL = "03919DCTRL00001";
const CODE = "42424242";
const DIR = mkdtempSync(join(tmpdir(), "cad-bambu-ctrl-"));
const OPENSSL = spawnSync("openssl", ["version"]).status === 0;

const mqttString = (s: string) => Buffer.concat([Buffer.from([0, Buffer.byteLength(s)]), Buffer.from(s)]);
const mqttPkt = (head: number, body: Buffer) => {
  const len: number[] = [];
  let n = body.length;
  do {
    len.push((n % 128) | (n >= 128 ? 128 : 0));
    n = Math.floor(n / 128);
  } while (n > 0);
  return Buffer.concat([Buffer.from([head, ...len]), body]);
};
const publish = (topic: string, payload: string) => mqttPkt(0x30, Buffer.concat([mqttString(topic), Buffer.from(payload)]));

const broker = {
  gcodeState: "RUNNING",
  hms: [] as Array<{ attr: number; code: number }>,
  tray2Type: "",
  tray2Color: "00000000",
  commands: [] as Array<Record<string, unknown>>,
};

let server: Server;
let port = 0;

beforeAll(async () => {
  if (!OPENSSL) return;
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${SERIAL}`, "-keyout", join(DIR, "k.pem"), "-out", join(DIR, "c.pem")],
    { stdio: "ignore" },
  );
  const key = readFileSync(join(DIR, "k.pem"));
  const cert = readFileSync(join(DIR, "c.pem"));

  server = createServer({ key, cert }, (socket: TLSSocket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        let len = 0;
        let at = 1;
        for (let shift = 1; ; shift *= 128) {
          if (at >= buf.length) return;
          const b = buf[at++]!;
          len += (b & 127) * shift;
          if (!(b & 128)) break;
        }
        if (buf.length < at + len) return;
        const head = buf[0]!;
        const body = buf.subarray(at, at + len);
        buf = buf.subarray(at + len);
        const type = head >> 4;
        if (type === 1) {
          socket.write(Buffer.from([0x20, 2, 0, 0]));
        } else if (type === 8) {
          socket.write(Buffer.from([0x90, 3, body[0]!, body[1]!, 0]));
        } else if (type === 3) {
          const qos = (head >> 1) & 3;
          const tlen = body.readUInt16BE(0);
          const pid = qos ? body.readUInt16BE(2 + tlen) : 0;
          const payload = JSON.parse(body.subarray(2 + tlen + (qos ? 2 : 0)).toString("utf8")) as Record<string, unknown>;
          if (qos === 1) socket.write(Buffer.from([0x40, 2, pid >> 8, pid & 255]));
          if ("pushing" in payload) {
            socket.write(
              publish(
                `device/${SERIAL}/report`,
                JSON.stringify({
                  print: {
                    command: "push_status",
                    msg: 0,
                    gcode_state: broker.gcodeState,
                    print_error: 0,
                    hms: broker.hms,
                    ams: {
                      tray_exist_bits: "7",
                      ams: [
                        {
                          id: "0",
                          info: "3",
                          tray: [
                            { id: "0", tray_type: "PLA", tray_color: "FFFFFFFF" },
                            { id: "1", tray_type: broker.tray2Type, tray_color: broker.tray2Color },
                          ],
                        },
                      ],
                    },
                  },
                }),
              ),
            );
          } else if (payload.print && typeof payload.print === "object") {
            const cmd = payload.print as Record<string, unknown>;
            broker.commands.push(cmd);
            if (cmd.command === "clean_print_error") {
              broker.hms = [];
            } else if (cmd.command === "ams_filament_setting" && cmd.ams_id === 0 && cmd.tray_id === 1) {
              broker.tray2Type = String(cmd.tray_type ?? "");
              broker.tray2Color = String(cmd.tray_color ?? "00000000");
            }
          } else if (payload.system && typeof payload.system === "object") {
            broker.commands.push(payload.system as Record<string, unknown>);
          }
        }
      }
    });
    socket.on("error", () => {});
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;
});

afterAll(async () => {
  await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  rmSync(DIR, { recursive: true, force: true });
});

const target = () => ({
  transport: { host: "127.0.0.1", mqttPort: port, access: { serial: SERIAL, code: CODE }, readbackTimeoutMs: 400, readbackPollMs: 40 },
});

describe.runIf(OPENSSL)("Bambu active printer control", () => {
  it("pauses, skips objects, sets speed, resumes, and cancels active jobs with state guards", async () => {
    broker.commands = [];
    broker.gcodeState = "RUNNING";
    broker.hms = [];

    expect((await pauseBambuPrint(target())).ok).toBe(true);
    expect((await skipBambuObjects([101, 102], target())).ok).toBe(true);
    expect((await setBambuPrintSpeed("sport", target())).ok).toBe(true);
    expect((await resumeBambuPrint(target())).ok).toBe(false);

    broker.gcodeState = "PAUSE";
    expect((await resumeBambuPrint(target())).ok).toBe(true);
    expect((await cancelBambuPrint(target())).ok).toBe(true);

    expect(broker.commands.map((c) => c.command)).toEqual(["pause", "skip_objects", "print_speed", "resume", "stop"]);
    expect(broker.commands[1]).toMatchObject({ obj_list: [101, 102] });
    expect(broker.commands[2]).toMatchObject({ param: "3" });
  });

  it("clears HMS errors and confirms via fresh status readback", async () => {
    broker.gcodeState = "IDLE";
    broker.hms = [{ attr: 0x05000500, code: 0x00010007 }];

    const cleared = await clearBambuHmsErrors(target());
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.status).toBe("cleared");
      expect(cleared.cleared).toHaveLength(1);
      expect(cleared.cleared[0]?.code).toBe("0500-0500-0001-0007");
      expect(cleared.remaining).toEqual([]);
    }
  });

  it("declares third-party AMS slots with readback confirmation and triggers RFID re-read when idle", async () => {
    broker.commands = [];
    broker.gcodeState = "IDLE";
    broker.tray2Type = "";
    broker.tray2Color = "00000000";

    const setRes = await setBambuAmsSlot({ slot: "2", material: "Generic PETG", color: "#112233" }, target());
    expect(setRes.ok).toBe(true);
    if (setRes.ok) {
      expect(setRes.status).toBe("applied");
      expect(setRes.declaration).toBe("manual");
      expect(setRes.current).toMatchObject({ material: "PETG", color: "#112233" });
    }
    expect(broker.commands.at(-1)).toMatchObject({
      command: "ams_filament_setting",
      ams_id: 0,
      tray_id: 1,
      tray_type: "PETG",
      tray_info_idx: "GFG99",
      tray_color: "112233FF",
    });

    const rfid = await rereadBambuAmsRfid("2", target());
    expect(rfid.ok).toBe(true);
    expect(broker.commands.at(-1)).toMatchObject({ command: "ams_get_rfid", ams_id: 0, slot_id: 1 });

    // Multi-AMS, AMS-HT, H3C AMS-3H, and invalid slot routing through the public control API.
    expect((await rereadBambuAmsRfid("B3", target())).ok).toBe(true);
    expect(broker.commands.at(-1)).toMatchObject({ command: "ams_get_rfid", ams_id: 1, slot_id: 2 });
    expect((await rereadBambuAmsRfid("HT-B", target())).ok).toBe(true);
    expect(broker.commands.at(-1)).toMatchObject({ command: "ams_get_rfid", ams_id: 129, slot_id: 0 });
    expect((await rereadBambuAmsRfid("3H-5", target())).ok).toBe(true);
    expect(broker.commands.at(-1)).toMatchObject({ command: "ams_get_rfid", ams_id: 32, slot_id: 4 });
    expect((await setBambuAmsSlot({ slot: "nonsense", material: "PLA", color: "#FFFFFF" }, target())).ok).toBe(false);
    expect((await setBambuAmsSlot({ slot: "external-right", material: "PLA", color: "#FFFFFF" }, target())).ok).toBe(true);
    expect(broker.commands.at(-1)).toMatchObject({ command: "ams_filament_setting", ams_id: 255, tray_id: 0 });

    expect((await setBambuChamberLight(true, target())).ok).toBe(true);
    expect(broker.commands.at(-1)).toMatchObject({ command: "ledctrl", led_node: "chamber_light", led_mode: "on" });
    expect((await setBambuChamberLight(false, target())).ok).toBe(true);
    expect(broker.commands.at(-1)).toMatchObject({ command: "ledctrl", led_node: "chamber_light", led_mode: "off" });
  });
});

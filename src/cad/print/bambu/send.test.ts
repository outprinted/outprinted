import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bambuProfileMatchesSerial, bambuStateOf, spoolsOf } from "./printer";
import { sendToBambuPrinter } from "./send";

/**
 * Loopback TLS tests for Bambu LAN print submission: exercises model-to-serial
 * verification, plate-clear gating, AMS tray drift detection, implicit FTPS
 * upload with the missing TLS `close_notify` quirk, `project_file` refusal echo
 * matching `sequence_id`, and AMS bitmask / HT / runway decoding.
 */

const SERIAL = "03919DTEST00001";
const CODE = "87654321";
const DIR = mkdtempSync(join(tmpdir(), "cad-bambu-send-"));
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

let key: Buffer;
let cert: Buffer;
let mqttServer: Server;
let ftpServer: Server;
let mqttPort = 0;
let ftpPort = 0;

const state = {
  gcodeState: "IDLE",
  fun: "",
  tray2Material: "PETG",
  tray2Color: "000000FF",
  swapTrayOnSecondPush: false,
  pushCount: 0,
  projectFileResult: "SUCCESS" as "SUCCESS" | "FAIL" | "SILENT" | "HMS_VERIFY_FAIL" | "PREPARE_ON_POLL",
  mqttPublished: [] as Array<{ topic: string; payload: Record<string, unknown> }>,
  uploadedPath: "",
  uploadedBytes: Buffer.alloc(0),
};

beforeAll(async () => {
  if (!OPENSSL) return;
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${SERIAL}`, "-keyout", join(DIR, "key.pem"), "-out", join(DIR, "cert.pem")],
    { stdio: "ignore" },
  );
  key = readFileSync(join(DIR, "key.pem"));
  cert = readFileSync(join(DIR, "cert.pem"));

  mqttServer = createServer({ key, cert }, (socket: TLSSocket) => {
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
          const topic = body.subarray(2, 2 + tlen).toString("utf8");
          const pid = qos ? body.readUInt16BE(2 + tlen) : 0;
          const payload = JSON.parse(body.subarray(2 + tlen + (qos ? 2 : 0)).toString("utf8")) as Record<string, unknown>;
          state.mqttPublished.push({ topic, payload });
          if (qos === 1) {
            socket.write(Buffer.from([0x40, 2, pid >> 8, pid & 255]));
          }
          if ("pushing" in payload) {
            state.pushCount++;
            const mat = state.swapTrayOnSecondPush && state.pushCount >= 2 ? "PLA" : state.tray2Material;
            const reportedState =
              state.projectFileResult === "PREPARE_ON_POLL" && state.pushCount >= 3 ? "PREPARE" : state.gcodeState;
            const reportedHms =
              state.projectFileResult === "HMS_VERIFY_FAIL" && state.pushCount >= 3
                ? [{ attr: 0x05000500, code: 0x00010007 }]
                : [];
            socket.write(
              publish(
                `device/${SERIAL}/report`,
                JSON.stringify({
                  print: {
                    command: "push_status",
                    msg: 0,
                    gcode_state: reportedState,
                    ...(state.fun ? { fun: state.fun } : {}),
                    print_error: 0,
                    hms: reportedHms,
                    mc_percent: reportedState === "RUNNING" ? 42 : 100,
                    ams: {
                      tray_exist_bits: "7",
                      ams: [
                        {
                          id: "0",
                          info: "2003",
                          tray: [
                            { id: "0", tray_type: "PLA", tray_color: "FFFFFFFF" },
                            { id: "1", tray_type: "PLA", tray_color: "FF6910FF" },
                            { id: "2", tray_type: mat, tray_color: state.tray2Color },
                          ],
                        },
                      ],
                    },
                  },
                }),
              ),
            );
          } else if (typeof payload.print === "object" && payload.print && (payload.print as Record<string, unknown>).command === "project_file") {
            const seq = (payload.print as Record<string, unknown>).sequence_id;
            if (state.projectFileResult === "SUCCESS" || state.projectFileResult === "FAIL") {
              socket.write(
                publish(
                  `device/${SERIAL}/report`,
                  JSON.stringify({
                    print: {
                      command: "project_file",
                      sequence_id: seq,
                      result: state.projectFileResult,
                      ...(state.projectFileResult === "FAIL" ? { reason: "INVALID_FILE" } : {}),
                    },
                  }),
                ),
              );
            }
          }
        }
      }
    });
    socket.on("error", () => {});
  });

  ftpServer = createServer({ key, cert }, (control: TLSSocket) => {
    let lineBuf = "";
    let dataServer: Server | null = null;
    let receivedChunks: Buffer[] = [];
    let dataDone: Promise<void> | null = null;

    control.write("220 Bambu FTPS Ready\r\n");
    control.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      for (;;) {
        const nl = lineBuf.indexOf("\n");
        if (nl < 0) return;
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        const [cmd, ...rest] = line.split(" ");
        const arg = rest.join(" ");
        if (cmd === "USER") control.write("331 Password required\r\n");
        else if (cmd === "PASS") control.write(arg === CODE ? "230 Logged in\r\n" : "530 Login incorrect\r\n");
        else if (cmd === "PBSZ" || cmd === "PROT" || cmd === "TYPE") control.write("200 OK\r\n");
        else if (cmd === "PASV") {
          receivedChunks = [];
          dataServer = createServer({ key, cert }, (ds: TLSSocket) => {
            ds.on("data", (d: Buffer) => receivedChunks.push(d));
            // Simulate Bambu firmware omitting TLS close_notify: only reply 226 once client closes/destroys.
            ds.on("close", () => {
              state.uploadedBytes = Buffer.concat(receivedChunks);
              control.write("226 Transfer complete\r\n");
              dataServer?.close();
            });
            ds.on("error", () => {});
          });
          dataDone = new Promise<void>((res) => {
            dataServer!.listen(0, "127.0.0.1", () => {
              const addr = dataServer!.address();
              const port = typeof addr === "object" && addr ? addr.port : 0;
              control.write(`227 Entering Passive Mode (127,0,0,1,${Math.floor(port / 256)},${port % 256})\r\n`);
              res();
            });
          });
        } else if (cmd === "STOR") {
          state.uploadedPath = arg;
          void Promise.resolve(dataDone).then(() => control.write("150 Opening data connection\r\n"));
        } else if (cmd === "QUIT") {
          control.write("221 Bye\r\n");
          control.end();
        }
      }
    });
    control.on("error", () => {});
  });

  await new Promise<void>((res) => mqttServer.listen(0, "127.0.0.1", res));
  await new Promise<void>((res) => ftpServer.listen(0, "127.0.0.1", res));
  mqttPort = (mqttServer.address() as { port: number }).port;
  ftpPort = (ftpServer.address() as { port: number }).port;
});

afterAll(() => {
  mqttServer?.close();
  ftpServer?.close();
  rmSync(DIR, { recursive: true, force: true });
});

describe("Bambu printer model matching and AMS bitmask decoding", () => {
  it("matches Bambu serial prefixes to exact printer profiles including H2S/P2S/H2D/X2D/H3C and rejects mismatches", () => {
    expect(bambuProfileMatchesSerial("03900A123456789", "Bambu Lab A1 0.4 nozzle")).toEqual({ ok: true, model: "Bambu Lab A1" });
    expect(bambuProfileMatchesSerial("03900A123456789", "Bambu Lab A1 mini 0.4 nozzle").ok).toBe(false);
    expect(bambuProfileMatchesSerial("01P00A123456789", "Bambu Lab A1 0.4 nozzle").ok).toBe(false);
    expect(bambuProfileMatchesSerial("09300A123456789", "Bambu Lab H2S 0.4 nozzle")).toEqual({ ok: true, model: "Bambu Lab H2S" });
    expect(bambuProfileMatchesSerial("22E00A123456789", "Bambu Lab P2S 0.4 nozzle")).toEqual({ ok: true, model: "Bambu Lab P2S" });
    expect(bambuProfileMatchesSerial("09400A123456789", "Bambu Lab H2D 0.4 nozzle")).toEqual({ ok: true, model: "Bambu Lab H2D" });
    expect(bambuProfileMatchesSerial("23900A123456789", "Bambu Lab H2D Pro 0.4 nozzle")).toEqual({ ok: true, model: "Bambu Lab H2D Pro" });
    expect(bambuProfileMatchesSerial("20P00A123456789", "Bambu Lab X2D 0.4 nozzle")).toEqual({ ok: true, model: "Bambu Lab X2D" });
    expect(bambuProfileMatchesSerial("ZZZ00A123456789", "Bambu Lab A1 0.4 nozzle").ok).toBe(false);
  });

  it("decodes missed-RFID spools via tray_exist_bits, AMS HT units, remainGrams, print_error, and needsPlateClear", () => {
    const status = {
      gcode_state: "FINISH",
      print_error: 0,
      subtask_name: "Bracket",
      ams: {
        tray_exist_bits: "10003",
        ams: [
          {
            id: "0",
            info: "2003",
            tray: [
              { id: "0", tray_type: "PETG", tray_color: "000000FF", tag_uid: "A1B2C3D4", remain: 65, tray_weight: "1000" },
              { id: "1", tray_type: "" },
              { id: "2", tray_type: "" },
            ],
          },
          {
            id: "128",
            info: "2004",
            tray: [{ id: "0", tray_type: "ASA", tray_color: "222222FF", tag_uid: "11223344", remain: 40, tray_weight: "500" }],
          },
        ],
      },
    };
    const spools = spoolsOf(status, {});
    expect(spools).toEqual([
      { slot: "1", material: "PETG", color: "#000000", left: 65, remainGrams: 650, trayIndex: 0, amsId: 0, localTrayId: 0, unitType: "ams_2_pro" },
      { slot: "2", unassigned: true, trayIndex: 1, amsId: 0, localTrayId: 1, unitType: "ams_2_pro" },
      { slot: "3", empty: true, trayIndex: 2, amsId: 0, localTrayId: 2, unitType: "ams_2_pro" },
      { slot: "HT-A", material: "ASA", color: "#222222", left: 40, remainGrams: 200, trayIndex: 128, amsId: 128, localTrayId: 0, unitType: "ams_ht" },
    ]);
    expect(bambuStateOf(status)).toEqual({ code: "FINISH", ready: true, needsPlateClear: true, job: "Bracket" });
    expect(bambuStateOf({ gcode_state: "IDLE", print_error: 12345 })).toEqual({ code: "IDLE", ready: false });

    // Dual-nozzle telemetry (V2 device.extruder + device.ctc), dual external trays (254/255), and H3C AMS-3H rack.
    const h2dStatus = {
      gcode_state: "RUNNING",
      mc_percent: 42,
      layer_num: 12,
      total_layer_num: 100,
      mc_remaining_time: 18,
      fun: "20000000",
      device: {
        ctc: { info: { temp: (55 << 16) | 48 } },
        extruder: {
          state: 1 << 4,
          info: [
            { id: 0, temp: (220 << 16) | 218 },
            { id: 1, temp: (250 << 16) | 249 },
          ],
        },
        nozzle: { info: [{ diameter: 0.4, type: "hardened_steel", flow: "high_flow" }, { diameter: 0.4, type: "hardened_steel", flow: "standard" }] },
      },
      vir_slot: [
        { id: "254", tray_type: "TPU", tray_color: "FF0000FF" },
        { id: "255", tray_type: "PLA", tray_color: "FFFFFFFF" },
      ],
      ams: {
        ams: [
          {
            id: "32",
            info: "6",
            tray: [{ id: "0", tray_type: "PETG", tray_color: "112233FF" }],
          },
        ],
      },
    };
    expect(bambuStateOf(h2dStatus, "09400A123456789")).toMatchObject({
      code: "RUNNING",
      ready: false,
      progress: 42,
      layer: 12,
      totalLayers: 100,
      remainingMin: 18,
      authControlRequired: true,
      cameraTransport: "rtsps-322",
      nozzleDiameter: 0.4,
      nozzleType: "hardened_steel",
      nozzleFlow: "high_flow",
      temps: {
        nozzle: 249,
        nozzleTarget: 250,
        chamber: 48,
        chamberTarget: 55,
        nozzles: [
          { id: 0, role: "main", actual: 218, target: 220, active: false, diameter: 0.4, type: "hardened_steel", flow: "high_flow" },
          { id: 1, role: "deputy", actual: 249, target: 250, active: true, diameter: 0.4, type: "hardened_steel", flow: "standard" },
        ],
      },
    });
    expect(spoolsOf(h2dStatus, {}, "09400A123456789")).toEqual([
      { slot: "3H-1", material: "PETG", color: "#112233", trayIndex: 28, amsId: 32, localTrayId: 0, unitType: "ams_3h" },
      { slot: "external-left", material: "TPU", color: "#ff0000", trayIndex: 254, amsId: 254, localTrayId: 0 },
      { slot: "external-right", material: "PLA", color: "#ffffff", trayIndex: 255, amsId: 255, localTrayId: 0 },
    ]);
  });
});

describe.runIf(OPENSSL)("direct Bambu LAN print submission", () => {
  it("refuses when profile does not match printer model, when busy, or when FINISH has no plateCleared confirmation", async () => {
    const mismatch = await sendToBambuPrinter({
      bytes: new Uint8Array([1, 2, 3]),
      name: "Clip",
      printerProfile: "Bambu Lab P1S 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE } },
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error).toContain("printer mismatch");

    state.gcodeState = "RUNNING";
    const busy = await sendToBambuPrinter({
      bytes: new Uint8Array([1, 2, 3]),
      name: "Clip",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE } },
    });
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect(busy.error).toContain("RUNNING");

    state.gcodeState = "FINISH";
    const unclear = await sendToBambuPrinter({
      bytes: new Uint8Array([1, 2, 3]),
      name: "Clip",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      plateCleared: false,
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE } },
    });
    expect(unclear.ok).toBe(false);
    if (!unclear.ok) expect(unclear.error).toContain("build plate is clear");
  });

  it("aborts before publishing project_file if the AMS spool changes after upload, and surfaces project_file refusal echoes", async () => {
    state.gcodeState = "IDLE";
    state.swapTrayOnSecondPush = true;
    state.pushCount = 0;
    state.projectFileResult = "SUCCESS";
    const drifted = await sendToBambuPrinter({
      bytes: Buffer.from("PK\x03\x04drifted"),
      name: "Cable clip",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE }, confirmTimeoutMs: 300, confirmPollMs: 50 },
    });
    state.swapTrayOnSecondPush = false;
    expect(drifted.ok).toBe(false);
    if (!drifted.ok) expect(drifted.error).toContain("now holds PLA instead of PETG");

    state.pushCount = 0;
    state.projectFileResult = "FAIL";
    const refused = await sendToBambuPrinter({
      bytes: Buffer.from("PK\x03\x04refused"),
      name: "Cable clip",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE }, confirmTimeoutMs: 300, confirmPollMs: 50 },
    });
    state.projectFileResult = "SUCCESS";
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("INVALID_FILE");
  });

  it("fails loudly instead of false-green when Authorization Control drops project_file silently or emits HMS 0500_0500_0001_0007, and confirms PREPARE on poll", async () => {
    state.gcodeState = "IDLE";
    state.pushCount = 0;
    state.projectFileResult = "SILENT";
    const silent = await sendToBambuPrinter({
      bytes: Buffer.from("PK\x03\x04silent"),
      name: "Silent drop",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE }, confirmTimeoutMs: 250, confirmPollMs: 50 },
    });
    expect(silent.ok).toBe(false);
    if (!silent.ok) {
      expect(silent.code).toBe("unconfirmed");
      expect(silent.error).toContain("Developer Mode");
      expect(silent.error).toContain("Bambu Connect");
    }

    state.pushCount = 0;
    state.projectFileResult = "HMS_VERIFY_FAIL";
    const hmsBlocked = await sendToBambuPrinter({
      bytes: Buffer.from("PK\x03\x04hms-blocked"),
      name: "Auth blocked",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE }, confirmTimeoutMs: 500, confirmPollMs: 40 },
    });
    expect(hmsBlocked.ok).toBe(false);
    if (!hmsBlocked.ok) {
      expect(hmsBlocked.code).toBe("mqtt_verification_failed");
      expect(hmsBlocked.error).toContain("0500-0500-0001-0007");
    }

    state.pushCount = 0;
    state.projectFileResult = "PREPARE_ON_POLL";
    const prepared = await sendToBambuPrinter({
      bytes: Buffer.from("PK\x03\x04prepared"),
      name: "Started on poll",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE }, confirmTimeoutMs: 500, confirmPollMs: 40 },
    });
    state.projectFileResult = "SUCCESS";
    expect(prepared.ok).toBe(true);
  });

  it("uploads over implicit FTPS despite missing close_notify, preserves plate suffix on long names, and starts with ams_mapping", async () => {
    state.gcodeState = "FINISH";
    state.pushCount = 0;
    state.mqttPublished = [];
    state.uploadedBytes = Buffer.alloc(0);
    state.uploadedPath = "";
    state.projectFileResult = "SUCCESS";
    const payload = Buffer.from("PK\x03\x04sliced-gcode-3mf-bytes");
    const longName = "Very_long_parametric_cable_organizer_assembly_with_custom_fluted_caps_v46";

    const res = await sendToBambuPrinter({
      bytes: payload,
      name: longName,
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 2,
      amsMapping: [-1, 2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      plateCleared: true,
      bedLeveling: true,
      timelapse: false,
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE }, confirmTimeoutMs: 300, confirmPollMs: 50 },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.remotePath.endsWith("_p2.gcode.3mf")).toBe(true);
      expect(res.remotePath.length).toBeLessThanOrEqual("/cache/".length + 64);
      expect(res.md5).toBe(createHash("md5").update(payload).digest("hex"));
    }
    expect(state.uploadedBytes.equals(payload)).toBe(true);

    const startMsg = state.mqttPublished.find((m) => (m.payload.print as Record<string, unknown> | undefined)?.command === "project_file");
    expect(startMsg?.topic).toBe(`device/${SERIAL}/request`);
    expect(startMsg?.payload.print).toMatchObject({
      command: "project_file",
      // The print's second plate, sliced as a project of its own, whose one plate it is.
      param: "Metadata/plate_1.gcode",
      use_ams: true,
      ams_mapping: [-1, 2],
      bed_leveling: true,
      timelapse: false,
    });
  });

  it("blocks direct LAN submission before FTPS upload when firmware fun bit 29 reports Authorization Control", async () => {
    state.gcodeState = "IDLE";
    state.fun = "20000000";
    state.uploadedPath = "";
    state.uploadedBytes = Buffer.alloc(0);
    const res = await sendToBambuPrinter({
      bytes: Buffer.from("PK\x03\x04auth-blocked"),
      name: "Blocked before upload",
      printerProfile: "Bambu Lab A1 0.4 nozzle",
      plate: 1,
      amsMapping: [2],
      expectedTrays: [{ trayIndex: 2, slot: "3", material: "PETG", color: "#000000" }],
      transport: { host: "127.0.0.1", ftpPort, mqttPort, access: { serial: SERIAL, code: CODE } },
    });
    state.fun = "";
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("auth_control_required");
    expect(state.uploadedPath).toBe("");
    expect(state.uploadedBytes.length).toBe(0);
  });
});

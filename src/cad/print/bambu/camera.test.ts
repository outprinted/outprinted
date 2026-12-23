import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureBambuCamera, stopBambuCameraStream } from "./camera";

/** Loopback TLS-6000 and mock-ffmpeg RTSPS tests for Bambu chamber camera capture and shared streams. */

const SERIAL = "03919DCAM000001";
const CODE = "99887766";
const DIR = mkdtempSync(join(tmpdir(), "cad-bambu-cam-"));
const OPENSSL = spawnSync("openssl", ["version"]).status === 0;

const STALE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9]);
const LIVE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xaa, 0xbb, 0xff, 0xd9]);

function framePacket(jpeg: Buffer): Buffer {
  const head = Buffer.alloc(16);
  head.writeUInt32LE(jpeg.length, 0);
  head.writeUInt32LE(0, 4);
  head.writeUInt32LE(1, 8);
  head.writeUInt32LE(0, 12);
  return Buffer.concat([head, jpeg]);
}

let server: Server;
let camPort = 0;
let lastAuth = Buffer.alloc(0);
let mockFfmpeg = "";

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
    socket.once("data", (auth: Buffer) => {
      lastAuth = Buffer.from(auth);
      socket.write(framePacket(STALE_JPEG));
      setTimeout(() => {
        if (!socket.destroyed) socket.write(framePacket(LIVE_JPEG));
      }, 25);
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  camPort = typeof addr === "object" && addr ? addr.port : 0;

  // Minimal mock ffmpeg executable emitting a JPEG frame plus a trailing incomplete SOI marker to test MJPEG framing.
  mockFfmpeg = join(DIR, "mock-ffmpeg.sh");
  writeFileSync(mockFfmpeg, `#!/bin/sh\nprintf '\\377\\330\\377\\340\\000\\002\\252\\273\\377\\331\\377\\330\\001'\n`);
  chmodSync(mockFfmpeg, 0o755);
});

afterAll(async () => {
  stopBambuCameraStream();
  await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  rmSync(DIR, { recursive: true, force: true });
});

describe("Bambu chamber camera", () => {
  it.runIf(OPENSSL)("captures a live frame over TLS-6000 after verifying the 80-byte auth header and skipping the stale first frame, and supports shared streaming", async () => {
    const snap = await captureBambuCamera({
      transport: { host: "127.0.0.1", port: camPort, protocol: "tcp-6000", access: { serial: SERIAL, code: CODE } },
      timeoutMs: 3000,
    });
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.transport).toBe("tcp-6000");
      expect(snap.jpeg.equals(LIVE_JPEG)).toBe(true);
    }
    expect(lastAuth.length).toBe(80);
    expect(lastAuth.readUInt32LE(0)).toBe(0x40);
    expect(lastAuth.readUInt32LE(4)).toBe(0x3000);
    expect(lastAuth.subarray(16, 20).toString("ascii")).toBe("bblp");
    expect(lastAuth.subarray(48, 48 + CODE.length).toString("ascii")).toBe(CODE);

    const instant = await captureBambuCamera({
      stream: true,
      allowInitialStale: true,
      idleTimeoutMs: 500,
      timeoutMs: 3000,
      transport: { host: "127.0.0.1", port: camPort, protocol: "tcp-6000", access: { serial: SERIAL, code: CODE } },
    });
    expect(instant.ok).toBe(true);
    if (instant.ok) {
      expect(instant.stale).toBe(true);
      expect(instant.jpeg.equals(STALE_JPEG)).toBe(true);
    }

    const streamed = await captureBambuCamera({
      stream: true,
      idleTimeoutMs: 500,
      timeoutMs: 3000,
      transport: { host: "127.0.0.1", port: camPort, protocol: "tcp-6000", access: { serial: SERIAL, code: CODE } },
    });
    expect(streamed.ok).toBe(true);
    if (streamed.ok) {
      expect(streamed.stale).toBe(false);
      expect(streamed.jpeg.equals(LIVE_JPEG)).toBe(true);
    }
    stopBambuCameraStream(SERIAL);
  });

  it.runIf(OPENSSL && process.platform !== "win32")("verifies TLS CN before invoking ffmpeg for RTSPS and reports a clear hint when ffmpeg is absent", async () => {
    const wrongSerial = await captureBambuCamera({
      transport: {
        host: "127.0.0.1",
        port: camPort,
        protocol: "rtsps-322",
        ffmpegBin: mockFfmpeg,
        access: { serial: "09400AWRONG0001", code: CODE },
      },
      timeoutMs: 3000,
    });
    expect(wrongSerial.ok).toBe(false);
    if (!wrongSerial.ok) expect(wrongSerial.error).toMatch(/certificate did not match/i);

    const rtsp = await captureBambuCamera({
      transport: {
        host: "127.0.0.1",
        port: camPort,
        protocol: "rtsps-322",
        ffmpegBin: mockFfmpeg,
        access: { serial: SERIAL, code: CODE },
      },
      timeoutMs: 3000,
    });
    expect(rtsp.ok).toBe(true);
    if (rtsp.ok) {
      expect(rtsp.transport).toBe("rtsps-322");
      expect(rtsp.jpeg.equals(LIVE_JPEG)).toBe(true);
    }

    const missing = await captureBambuCamera({
      transport: {
        host: "127.0.0.1",
        port: camPort,
        protocol: "rtsps-322",
        ffmpegBin: join(DIR, "does-not-exist-ffmpeg"),
        access: { serial: SERIAL, code: CODE },
      },
      timeoutMs: 2000,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/ffmpeg/i);
  });
});

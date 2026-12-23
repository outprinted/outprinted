import { spawn, type ChildProcess } from "node:child_process";
import { connect, type TLSSocket } from "node:tls";
import { perProcess } from "@platform/shared/process.ts";
import type { CameraTransport } from "../../../shared/printJob";
import { bambuModelSpecFromSerial } from "./models";
import { type BambuAccess, bambuAccess, bambuNameOf, resolveBambuHost } from "./printer";

/**
 * Bambu Lab chamber camera snapshot and shared idle-expiring live stream
 * client: speaks native TLS on port 6000 for A1 / A1 mini / P1P / P1S / A2L
 * (skipping the initial stale buffered frame per OpenBambuAPI) and RTSPS on
 * port 322 via `ffmpeg` for X1 / P2S / H2 / X2D / H3C.
 */

const TCP_CAMERA_PORT = 6000;
const RTSP_CAMERA_PORT = 322;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_MS = 30_000;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_BUFFER = 8 * 1024 * 1024;

interface CameraFrameResult {
  ok: true;
  jpeg: Buffer;
  transport: CameraTransport;
  seq: number;
  capturedAt: number;
  /** True when serving the cached first frame on a cold TLS-6000 stream before frame 2 arrives. */
  stale?: boolean;
}

export type CameraCaptureResult = CameraFrameResult | { ok: false; error: string };

export interface CameraCaptureOptions {
  /** Target printer id, name, or serial when multiple printers are configured. */
  printer?: string;
  /** Reuse or open a shared idle-expiring camera stream instead of a one-shot connection. */
  stream?: boolean;
  /** Allow returning the first cached frame immediately on a cold stream (tagged `stale: true`) while frame 2 loads. */
  allowInitialStale?: boolean;
  /** Maximum time to wait for a live frame (ms). */
  timeoutMs?: number;
  /** Idle close timeout when `stream: true` (ms, default 30 s). */
  idleTimeoutMs?: number;
  /** Skip the initial buffered frame on TCP-6000 cameras (default true). */
  skipStale?: boolean;
  /** Optional transport overrides for loopback unit tests. */
  transport?: {
    host?: string;
    port?: number;
    access?: BambuAccess;
    protocol?: CameraTransport;
    ffmpegBin?: string;
    rtspUrl?: string;
  };
}

/** Build the 80-byte little-endian OpenBambuAPI camera authentication packet for port 6000. */
function buildTcpCameraAuthPacket(accessCode: string, username = "bblp"): Buffer {
  const pkt = Buffer.alloc(80);
  pkt.writeUInt32LE(0x40, 0);
  pkt.writeUInt32LE(0x3000, 4);
  pkt.writeUInt32LE(0, 8);
  pkt.writeUInt32LE(0, 12);
  pkt.write(username.slice(0, 31), 16, "ascii");
  pkt.write(accessCode.slice(0, 31), 48, "ascii");
  return pkt;
}

function isValidJpeg(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
}

/** Redact raw and URL-encoded printer access codes from any subprocess stderr before surfacing errors. */
function scrubCode(text: string, code: string): string {
  if (!code) return text;
  const encoded = encodeURIComponent(code);
  const redacted = text.replaceAll(code, "[redacted]");
  return encoded !== code ? redacted.replaceAll(encoded, "[redacted]") : redacted;
}

const formatRtspHost = (host: string) => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

/** Verify the RTSPS peer's TLS certificate CN matches the printer's serial before spawning ffmpeg with the LAN access code. */
function verifyBambuCameraCert(host: string, port: number, serial: string, timeoutMs: number): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((done) => {
    let settled = false;
    const finish = (res: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      done(res);
    };
    const wait = Math.min(timeoutMs, 5_000);
    const timer = setTimeout(() => finish({ ok: false, error: "Camera TLS verification timed out." }), wait);
    const socket = connect({ host, port, rejectUnauthorized: false, timeout: wait }, () => {
      socket.setTimeout(0);
      const cn = bambuNameOf(socket);
      if (!cn || cn !== serial) {
        return finish({ ok: false, error: "Camera TLS certificate did not match the printer's serial." });
      }
      socket.end();
      finish({ ok: true });
    });
    socket.once("timeout", () => finish({ ok: false, error: "Camera TLS verification timed out." }));
    socket.once("error", (err) => finish({ ok: false, error: `Camera TLS verification failed: ${err.message}` }));
  });
}

/** Capture one live JPEG frame over native TLS-6000 (A1 / P1 series), skipping the initial stale buffered frame by default. */
function captureTcpCameraSnapshot(
  host: string,
  access: BambuAccess,
  opts: { port?: number; timeoutMs?: number; skipStale?: boolean } = {},
): Promise<CameraCaptureResult> {
  const port = opts.port ?? TCP_CAMERA_PORT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const skipStale = opts.skipStale !== false;

  return new Promise((done) => {
    let settled = false;
    let buffered = Buffer.alloc(0);
    let framesSeen = 0;
    let firstFrame: Buffer | undefined;

    const finish = (res: CameraCaptureResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      done(res);
    };

    const timer = setTimeout(() => {
      if (firstFrame && !skipStale) {
        return finish({ ok: true, jpeg: firstFrame, transport: "tcp-6000", seq: 1, capturedAt: Date.now() });
      }
      finish({ ok: false, error: "Timed out waiting for a live camera frame on port 6000." });
    }, timeoutMs);

    const socket: TLSSocket = connect({ host, port, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      socket.setTimeout(0);
      const cn = bambuNameOf(socket);
      if (!cn || cn !== access.serial) {
        return finish({ ok: false, error: "Camera TLS certificate did not match the printer's serial." });
      }
      socket.write(buildTcpCameraAuthPacket(access.code));
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (buffered.length + chunk.length > MAX_STREAM_BUFFER) {
        return finish({ ok: false, error: "Camera stream exceeded frame buffer limit." });
      }
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 16) {
        const size = buffered.readUInt32LE(0);
        if (size === 0 || size > MAX_FRAME_BYTES) {
          return finish({ ok: false, error: `Invalid camera frame size (${size} bytes).` });
        }
        if (buffered.length < 16 + size) return;
        const frame = Buffer.from(buffered.subarray(16, 16 + size));
        buffered = buffered.subarray(16 + size);
        if (!isValidJpeg(frame)) continue;
        framesSeen++;
        if (framesSeen === 1) firstFrame = frame;
        if (!skipStale || framesSeen >= 2) {
          return finish({ ok: true, jpeg: frame, transport: "tcp-6000", seq: framesSeen, capturedAt: Date.now() });
        }
      }
    });

    socket.once("timeout", () => finish({ ok: false, error: "Camera TLS connection timed out." }));
    socket.once("error", (err) => finish({ ok: false, error: `Camera connection failed: ${err.message}` }));
    socket.once("close", () => {
      if (!settled) finish({ ok: false, error: "Camera connection closed before delivering a live frame." });
    });
  });
}

/** Extract complete JPEG frames delimited by SOI (`FF D8`) and EOI (`FF D9`) from an MJPEG pipe. */
function extractJpegFrames(buffer: Buffer): { frames: Buffer[]; rest: Buffer } {
  const frames: Buffer[] = [];
  let cursor = 0;
  for (;;) {
    const start = buffer.indexOf(Buffer.from([0xff, 0xd8]), cursor);
    if (start < 0) return { frames, rest: Buffer.alloc(0) };
    const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (end < 0) return { frames, rest: buffer.subarray(start) };
    frames.push(Buffer.from(buffer.subarray(start, end + 2)));
    cursor = end + 2;
  }
}

/** Capture one JPEG frame from an RTSPS camera (`rtsps://bblp:<code>@<host>:322/streaming/live/1`) using `ffmpeg`. */
function captureRtspCameraSnapshot(
  host: string,
  access: BambuAccess,
  opts: { port?: number; timeoutMs?: number; ffmpegBin?: string; rtspUrl?: string } = {},
): Promise<CameraCaptureResult> {
  const port = opts.port ?? RTSP_CAMERA_PORT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bin = opts.ffmpegBin ?? "ffmpeg";
  const url = opts.rtspUrl ?? `rtsps://bblp:${encodeURIComponent(access.code)}@${formatRtspHost(host)}:${port}/streaming/live/1`;

  return new Promise((done) => {
    let settled = false;
    let out = Buffer.alloc(0);
    let stderr = "";
    const finish = (res: CameraCaptureResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!child.killed) child.kill("SIGTERM");
      done(res);
    };

    const child = spawn(bin, ["-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp", "-i", url, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      finish({ ok: false, error: "Timed out capturing RTSPS camera frame (verify LAN Liveview is enabled on the printer)." });
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (out.length + chunk.length > MAX_FRAME_BYTES) {
        return finish({ ok: false, error: "Camera frame exceeded size limit." });
      }
      out = Buffer.concat([out, chunk]);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });
    child.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        return finish({ ok: false, error: "ffmpeg is required for X1/P2S/H2 RTSPS cameras — install ffmpeg and ensure it is on PATH." });
      }
      finish({ ok: false, error: `Could not start ffmpeg: ${scrubCode(err.message, access.code)}` });
    });
    child.once("close", (code) => {
      if (settled) return;
      const { frames } = extractJpegFrames(out);
      const jpeg = frames[0];
      if (jpeg && isValidJpeg(jpeg)) {
        return finish({ ok: true, jpeg, transport: "rtsps-322", seq: 1, capturedAt: Date.now() });
      }
      const detail = scrubCode(stderr.trim(), access.code);
      finish({
        ok: false,
        error: detail
          ? `RTSPS camera capture failed: ${detail}`
          : `RTSPS camera capture exited (${code ?? "signal"}) without a JPEG frame — on H2/X1 printers, enable LAN Only Liveview on the touchscreen.`,
      });
    });
  });
}

interface StreamWaiter {
  allowStale: boolean;
  resolve: (frame: CameraCaptureResult) => void;
}

interface SharedStream {
  key: string;
  transport: CameraTransport;
  latest?: { jpeg: Buffer; seq: number; capturedAt: number; stale?: boolean };
  seq: number;
  waiters: StreamWaiter[];
  idleTimer?: ReturnType<typeof setTimeout>;
  close: () => void;
}

const activeStreams = perProcess("bambu-camera-streams", () => new Map<string, SharedStream>());

function startSharedTcpStream(
  key: string,
  host: string,
  access: BambuAccess,
  port: number,
  skipStale: boolean,
  idleMs: number,
): SharedStream {
  let buffered = Buffer.alloc(0);
  let framesSeen = 0;
  let closed = false;

  const stream: SharedStream = {
    key,
    transport: "tcp-6000",
    seq: 0,
    waiters: [],
    close: () => {
      if (closed) return;
      closed = true;
      if (stream.idleTimer) clearTimeout(stream.idleTimer);
      activeStreams.delete(key);
      socket.destroy();
      const pending = stream.waiters.splice(0);
      for (const w of pending) w.resolve({ ok: false, error: "Camera stream stopped." });
    },
  };

  const resetIdle = () => {
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    stream.idleTimer = setTimeout(() => stream.close(), idleMs);
  };
  resetIdle();

  const socket = connect({ host, port, rejectUnauthorized: false, timeout: DEFAULT_TIMEOUT_MS }, () => {
    socket.setTimeout(0);
    const cn = bambuNameOf(socket);
    if (!cn || cn !== access.serial) {
      const pending = stream.waiters.splice(0);
      for (const w of pending) w.resolve({ ok: false, error: "Camera TLS certificate did not match the printer's serial." });
      stream.close();
      return;
    }
    socket.write(buildTcpCameraAuthPacket(access.code));
  });

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    if (buffered.length + chunk.length > MAX_STREAM_BUFFER) {
      stream.close();
      return;
    }
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 16) {
      const size = buffered.readUInt32LE(0);
      if (size === 0 || size > MAX_FRAME_BYTES) {
        stream.close();
        return;
      }
      if (buffered.length < 16 + size) return;
      const frame = Buffer.from(buffered.subarray(16, 16 + size));
      buffered = buffered.subarray(16 + size);
      if (!isValidJpeg(frame)) continue;
      framesSeen++;
      if (skipStale && framesSeen === 1) {
        const initial = { jpeg: frame, seq: 0, capturedAt: Date.now(), stale: true };
        stream.latest = initial;
        const remaining: StreamWaiter[] = [];
        for (const w of stream.waiters.splice(0)) {
          if (w.allowStale) w.resolve({ ok: true, ...initial, transport: "tcp-6000" });
          else remaining.push(w);
        }
        stream.waiters.push(...remaining);
        continue;
      }
      stream.seq++;
      const entry = { jpeg: frame, seq: stream.seq, capturedAt: Date.now(), stale: false };
      stream.latest = entry;
      const pending = stream.waiters.splice(0);
      for (const w of pending) w.resolve({ ok: true, ...entry, transport: "tcp-6000" });
    }
  });

  socket.once("timeout", () => {
    const pending = stream.waiters.splice(0);
    for (const w of pending) w.resolve({ ok: false, error: "Camera TLS connection timed out." });
    stream.close();
  });
  socket.once("error", (err) => {
    const pending = stream.waiters.splice(0);
    for (const w of pending) w.resolve({ ok: false, error: `Camera stream error: ${err.message}` });
    stream.close();
  });
  socket.once("close", () => stream.close());

  activeStreams.set(key, stream);
  return stream;
}

function startSharedRtspStream(
  key: string,
  host: string,
  access: BambuAccess,
  port: number,
  idleMs: number,
  ffmpegBin = "ffmpeg",
  rtspUrl?: string,
): SharedStream {
  let buffered: Buffer = Buffer.alloc(0);
  let stderr = "";
  let closed = false;
  const url = rtspUrl ?? `rtsps://bblp:${encodeURIComponent(access.code)}@${formatRtspHost(host)}:${port}/streaming/live/1`;

  const child: ChildProcess = spawn(
    ffmpegBin,
    ["-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp", "-i", url, "-vf", "fps=1", "-f", "mjpeg", "pipe:1"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const stream: SharedStream = {
    key,
    transport: "rtsps-322",
    seq: 0,
    waiters: [],
    close: () => {
      if (closed) return;
      closed = true;
      if (stream.idleTimer) clearTimeout(stream.idleTimer);
      activeStreams.delete(key);
      if (!child.killed) child.kill("SIGTERM");
      const pending = stream.waiters.splice(0);
      for (const w of pending) w.resolve({ ok: false, error: "Camera stream stopped." });
    },
  };

  stream.idleTimer = setTimeout(() => stream.close(), idleMs);

  child.stdout?.on("data", (chunk: Buffer) => {
    if (closed) return;
    if (buffered.length + chunk.length > MAX_STREAM_BUFFER) {
      buffered = Buffer.alloc(0);
      return;
    }
    buffered = Buffer.concat([buffered, chunk]);
    const { frames, rest } = extractJpegFrames(buffered);
    buffered = rest;
    for (const jpeg of frames) {
      if (!isValidJpeg(jpeg)) continue;
      stream.seq++;
      const entry = { jpeg, seq: stream.seq, capturedAt: Date.now(), stale: false };
      stream.latest = entry;
      const pending = stream.waiters.splice(0);
      for (const w of pending) w.resolve({ ok: true, ...entry, transport: "rtsps-322" });
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 2048) stderr += chunk.toString("utf8");
  });
  child.once("error", (err: NodeJS.ErrnoException) => {
    const msg =
      err.code === "ENOENT"
        ? "ffmpeg is required for X1/P2S/H2 RTSPS cameras — install ffmpeg and ensure it is on PATH."
        : `Could not start ffmpeg: ${scrubCode(err.message, access.code)}`;
    const pending = stream.waiters.splice(0);
    for (const w of pending) w.resolve({ ok: false, error: msg });
    stream.close();
  });
  child.once("close", () => {
    const detail = scrubCode(stderr.trim(), access.code);
    const pending = stream.waiters.splice(0);
    for (const w of pending) {
      w.resolve({ ok: false, error: detail ? `RTSPS camera stream closed: ${detail}` : "RTSPS camera stream ended." });
    }
    stream.close();
  });

  activeStreams.set(key, stream);
  return stream;
}

/** Stop an active shared camera stream (for one printer key or all printers). */
export function stopBambuCameraStream(serial?: string): void {
  for (const [key, stream] of [...activeStreams.entries()]) {
    if (!serial || key.endsWith(`:${serial}`)) stream.close();
  }
}

/** Capture a live JPEG frame from the configured Bambu printer's chamber camera. */
export async function captureBambuCamera(opts: CameraCaptureOptions = {}): Promise<CameraCaptureResult> {
  const access = opts.transport?.access ?? bambuAccess(opts.printer);
  if ("unavailable" in access) return { ok: false, error: access.unavailable };

  const host = opts.transport?.host ?? (await resolveBambuHost(access));
  if (!host) {
    return { ok: false, error: "The printer did not answer on the network: cannot open its chamber camera." };
  }

  const protocol: CameraTransport =
    opts.transport?.protocol ?? bambuModelSpecFromSerial(access.serial)?.cameraTransport ?? "tcp-6000";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_MS;

  if (opts.stream) {
    const key = `${host}:${access.serial}`;
    let stream = activeStreams.get(key);
    if (!stream) {
      if (protocol === "rtsps-322") {
        const verified = await verifyBambuCameraCert(host, opts.transport?.port ?? RTSP_CAMERA_PORT, access.serial, timeoutMs);
        if (!verified.ok) return verified;
      }
      stream =
        protocol === "tcp-6000"
          ? startSharedTcpStream(key, host, access, opts.transport?.port ?? TCP_CAMERA_PORT, opts.skipStale !== false, idleMs)
          : startSharedRtspStream(key, host, access, opts.transport?.port ?? RTSP_CAMERA_PORT, idleMs, opts.transport?.ffmpegBin, opts.transport?.rtspUrl);
    } else {
      if (stream.idleTimer) clearTimeout(stream.idleTimer);
      stream.idleTimer = setTimeout(() => stream!.close(), idleMs);
    }

    const allowStale = opts.allowInitialStale === true;
    if (
      stream.latest &&
      Date.now() - stream.latest.capturedAt <= 5_000 &&
      (!stream.latest.stale || allowStale)
    ) {
      return { ok: true, ...stream.latest, transport: stream.transport };
    }

    return new Promise((done) => {
      let settled = false;
      const waiter: StreamWaiter = {
        allowStale,
        resolve: (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          done(res);
        },
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = stream!.waiters.indexOf(waiter);
        if (idx >= 0) stream!.waiters.splice(idx, 1);
        done(
          stream!.latest && (!stream!.latest.stale || allowStale)
            ? { ok: true, ...stream!.latest, transport: stream!.transport }
            : { ok: false, error: "Timed out waiting for a live camera frame." },
        );
      }, timeoutMs);
      stream!.waiters.push(waiter);
    });
  }

  // Reuse a fresh non-stale cached frame if a shared viewer stream is already open.
  const existing = activeStreams.get(`${host}:${access.serial}`);
  if (existing?.latest && !existing.latest.stale && Date.now() - existing.latest.capturedAt <= 3_000) {
    return { ok: true, ...existing.latest, transport: existing.transport };
  }

  if (protocol === "rtsps-322") {
    const verified = await verifyBambuCameraCert(host, opts.transport?.port ?? RTSP_CAMERA_PORT, access.serial, timeoutMs);
    if (!verified.ok) return verified;
    return captureRtspCameraSnapshot(host, access, {
      port: opts.transport?.port,
      timeoutMs,
      ffmpegBin: opts.transport?.ffmpegBin,
      rtspUrl: opts.transport?.rtspUrl,
    });
  }
  return captureTcpCameraSnapshot(host, access, {
    port: opts.transport?.port,
    timeoutMs,
    skipStale: opts.skipStale,
  });
}

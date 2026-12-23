import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { printerLanEnabled, setPrinterLan } from "../inventory/store";
import { BAMBU_PRINTER, detectedStudioConfig, discoverBambuPrinters } from "./printer";

/**
 * The printer as the module meets it: a broker on a loopback address of its
 * own at the printer's port, behind a certificate that names the serial as
 * a Bambu printer's does, answering as the person's A1 did — a change first,
 * then its whole status, recorded from it (fixtures/printer-status.json) —
 * and keeping every packet the client sends, so what the app sends a
 * printer is checked, not assumed.
 */

const SERIAL = "01P00TEST000001";
const CODE = "12345678";
const DIR = mkdtempSync(join(tmpdir(), "cad-printer-"));
// Loopback addresses of this run's own, so two checkouts testing at once do not share the port: the printer's, and one where nothing listens. macOS answers on 127.0.0.1 alone (another address of 127/8 is an alias only root adds): the printer there, and nothing at one unassigned.
const NET = `127.${1 + Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
const LINUX = process.platform === "linux";
const HOST = LINUX ? `${NET}.10` : "127.0.0.1";
const OFF = LINUX ? `${NET}.11` : "127.0.0.2";
/** Whether this machine has openssl, which makes the printer's certificate: Windows has none. */
const OPENSSL = spawnSync("openssl", ["version"]).status === 0;
const STATUS = readFileSync(join(import.meta.dirname, "fixtures", "printer-status.json"), "utf8");

interface Sent {
  type: number;
  user?: string;
  password?: string;
  topic?: string;
  payload?: string;
}

type BrokerMode = "normal" | "refuse" | "garble" | "short-connack" | "short-suback" | "refuse-suback" | "short-publish" | "oob-publish" | "oversized-header" | "oversized-stream";

const broker = { sent: [] as Sent[], mode: "normal" as BrokerMode };
let server: Server;
const savedEnv = {
  BAMBU_STUDIO: process.env.BAMBU_STUDIO,
  BAMBU_LAN: process.env.BAMBU_LAN,
  HOME: process.env.HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  APPDATA: process.env.APPDATA,
  WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
  WSL_INTEROP: process.env.WSL_INTEROP,
};
const EMPTY_HOME = join(DIR, "empty-home");

/** An MQTT string, as the client writes one. */
const mqttString = (s: string) => Buffer.concat([Buffer.from([0, Buffer.byteLength(s)]), Buffer.from(s)]);
const packet = (head: number, body: Buffer) => Buffer.concat([Buffer.from([head, ...(body.length < 128 ? [body.length] : [(body.length % 128) | 128, Math.floor(body.length / 128)])]), body]);
const publish = (topic: string, payload: string) => packet(0x30, Buffer.concat([mqttString(topic), Buffer.from(payload)]));

function serve(socket: TLSSocket) {
  let buffered = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      let length = 0;
      let at = 1;
      for (let shift = 1; ; shift *= 128) {
        if (at >= buffered.length) return;
        const b = buffered[at++];
        length += (b & 127) * shift;
        if (!(b & 128)) break;
      }
      if (buffered.length < at + length) return;
      const type = buffered[0] >> 4;
      const body = buffered.subarray(at, at + length);
      buffered = buffered.subarray(at + length);
      const str = (from: number) => body.subarray(from + 2, from + 2 + body.readUInt16BE(from)).toString();
      if (type === 1) {
        // CONNECT: protocol name, level, flags, keep-alive, then the client id, user and password.
        const id = 10;
        const user = id + 2 + body.readUInt16BE(id);
        const password = user + 2 + body.readUInt16BE(user);
        broker.sent.push({ type, user: str(user), password: str(password) });
        if (broker.mode === "garble") socket.write(Buffer.from([0x20, 0xff, 0xff, 0xff, 0xff, 0x01]));
        else if (broker.mode === "short-connack") socket.write(Buffer.from([0x20, 1, 0]));
        else if (broker.mode === "oversized-header") socket.write(Buffer.from([0x30, 0x80, 0x80, 0x80, 0x01]));
        else if (broker.mode === "oversized-stream") {
          // Advertise 1.5 MiB remaining length in a chunked flood that exceeds MAX_BUFFER.
          socket.write(Buffer.from([0x30, 0x80, 0x80, 0x60]));
          const chunk = Buffer.alloc(64 * 1024, 0x41);
          for (let i = 0; i < 20 && !socket.destroyed; i++) socket.write(chunk);
        } else socket.write(Buffer.from([0x20, 2, 0, broker.mode === "refuse" ? 5 : 0]));
      } else if (type === 8) {
        broker.sent.push({ type, topic: str(2) });
        if (broker.mode === "short-suback") socket.write(Buffer.from([0x90, 2, body[0], body[1]]));
        else if (broker.mode === "refuse-suback") socket.write(Buffer.from([0x90, 3, body[0], body[1], 0x80]));
        else socket.write(Buffer.from([0x90, 3, body[0], body[1], 0]));
      } else if (type === 3) {
        broker.sent.push({ type, topic: str(0), payload: body.subarray(2 + body.readUInt16BE(0)).toString() });
        if (broker.mode === "short-publish") {
          socket.write(Buffer.from([0x30, 1, 0x00]));
        } else if (broker.mode === "oob-publish") {
          // Topic length 0xffff exceeds the 4-byte PUBLISH body.
          socket.write(Buffer.from([0x30, 4, 0xff, 0xff, 0x61, 0x62]));
        } else {
          socket.write(publish(`device/${SERIAL}/report`, JSON.stringify({ print: { command: "push_status", msg: 1, sequence_id: "1", wifi_signal: "-50dBm" } })));
          socket.write(publish(`device/${SERIAL}/report`, STATUS));
        }
      } else broker.sent.push({ type });
    }
  });
  socket.on("error", () => {});
}

beforeAll(async () => {
  mkdirSync(EMPTY_HOME, { recursive: true });
  // Isolate OS auto-discovery from the host user's real Bambu Studio config.
  process.env.HOME = EMPTY_HOME;
  process.env.XDG_CONFIG_HOME = join(EMPTY_HOME, ".config");
  process.env.APPDATA = join(EMPTY_HOME, "AppData");
  delete process.env.WSL_DISTRO_NAME;
  delete process.env.WSL_INTEROP;
  if (!OPENSSL) return;
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${SERIAL}`, "-keyout", join(DIR, "key.pem"), "-out", join(DIR, "cert.pem")], { stdio: "ignore" });
  server = createServer({ key: readFileSync(join(DIR, "key.pem")), cert: readFileSync(join(DIR, "cert.pem")) }, serve);
  await new Promise<void>((up) => server.listen(8883, HOST, up));
});

afterAll(() => {
  BAMBU_PRINTER.invalidate();
  server?.close();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(DIR, { recursive: true, force: true });
});

/** Bambu Studio's settings naming `serial` as the printer last used, as it writes them: JSON, then its checksum line. */
function settings(name: string, serial: string): string {
  const path = join(DIR, `${name}.conf`);
  writeFileSync(path, `${JSON.stringify({ app: { user_last_selected_machine: serial }, access_code: { [serial]: CODE } }, null, 4)}\n# MD5 checksum 0123456789ABCDEF\n`);
  return path;
}

/** What is loaded, read with these settings on this network; each case its own settings, so none is answered from another's read. */
function read(path: string | undefined, lan = `${HOST}/32`) {
  if (path) process.env.BAMBU_STUDIO = path;
  else delete process.env.BAMBU_STUDIO;
  process.env.BAMBU_LAN = lan;
  return BAMBU_PRINTER.loaded();
}

describe.runIf(OPENSSL)("what is loaded in the printer", () => {
  it("is each slot of the filament changer and the spool on the holder, from the printer's whole status, which is all it is asked for", async () => {
    broker.sent = [];
    expect(await read(settings("loaded", SERIAL))).toMatchObject({
      spools: [
        { slot: "1", material: "PLA", color: "#ff6910", trayIndex: 0, amsId: 0, localTrayId: 0, unitType: "ams_2_pro" },
        { slot: "2", material: "PLA", name: "PLA", preset: "Generic PLA", color: "#000000", trayIndex: 1, amsId: 0, localTrayId: 1, unitType: "ams_2_pro" },
        { slot: "3", material: "PLA", color: "#ff6910", trayIndex: 2, amsId: 0, localTrayId: 2, unitType: "ams_2_pro" },
        { slot: "4", material: "PLA", name: "PLA", preset: "Generic PLA", color: "#ffffff", trayIndex: 3, amsId: 0, localTrayId: 3, unitType: "ams_2_pro" },
        { slot: "external", material: "PETG", name: "PETG", preset: "Generic PETG", color: "#000000", trayIndex: 254, amsId: 254, localTrayId: 0 },
      ],
      state: {
        code: "FINISH",
        ready: true,
        needsPlateClear: true,
        job: "Planetary gear fidget v21 bambu",
        layer: 60,
        totalLayers: 60,
        speedLevel: 2,
        nozzleDiameter: 0.4,
        nozzleType: "stainless_steel",
        cameraTransport: "tcp-6000",
        temps: { nozzle: 24.7, nozzleTarget: 0, bed: 25.5, bedTarget: 0 },
      },
      model: "Bambu Lab P1S",
      serial: SERIAL,
    });
    // Connected as the printer's LAN user, subscribed to its reports, and asked once for full status;
    // subsequent reads reuse the persistent live session without re-handshaking until invalidated.
    expect(broker.sent).toEqual([
      { type: 1, user: "bblp", password: CODE },
      { type: 8, topic: `device/${SERIAL}/report` },
      { type: 3, topic: `device/${SERIAL}/request`, payload: JSON.stringify({ pushing: { sequence_id: "0", command: "pushall" } }) },
    ]);
    expect(await BAMBU_PRINTER.loaded()).toHaveProperty("spools");
    expect(broker.sent).toHaveLength(3);
    BAMBU_PRINTER.invalidate();
    await expect.poll(() => broker.sent.at(-1)).toEqual({ type: 14 });
  });

  it("is not known, in one plain sentence, when it cannot be read; the access code goes nowhere but to the printer", async () => {
    broker.sent = [];
    const answers = [
      await read(undefined),
      // Nothing listens where it is looked for: the printer is off.
      await read(settings("off", "01P00TEST000003"), `${OFF}/32`),
      // A host whose certificate names another printer is not sent the code.
      await read(settings("another", "01P00TEST000002")),
    ];
    expect(broker.sent).toEqual([]);
    broker.mode = "refuse";
    answers.push(await read(settings("refused", SERIAL)));
    broker.mode = "normal";
    expect(answers).toEqual([
      { unavailable: expect.stringMatching(/^No printer is set up here/) },
      { unavailable: expect.stringMatching(/^The printer did not answer on the network/) },
      { unavailable: expect.stringMatching(/^The printer did not answer on the network/) },
      { unavailable: expect.stringMatching(/^The printer refused the access code/) },
    ]);
    expect(JSON.stringify(answers)).not.toContain(CODE);
  });

  it("auto-discovers BambuStudio.conf at the standard OS path when LAN opt-in is on, skips it when off, and honors BAMBU_STUDIO as override", async () => {
    const autoHome = join(DIR, "auto-home");
    const confPath =
      process.platform === "win32"
        ? join(autoHome, "AppData", "BambuStudio", "BambuStudio.conf")
        : process.platform === "darwin"
          ? join(autoHome, "Library", "Application Support", "BambuStudio", "BambuStudio.conf")
          : join(autoHome, ".config", "BambuStudio", "BambuStudio.conf");
    mkdirSync(join(confPath, ".."), { recursive: true });
    writeFileSync(confPath, `${JSON.stringify({ app: { user_last_selected_machine: SERIAL }, access_code: { [SERIAL]: CODE } })}\n# MD5 checksum 0123456789ABCDEF\n`);
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevAppData = process.env.APPDATA;
    const prevLan = printerLanEnabled();
    try {
      process.env.HOME = autoHome;
      process.env.XDG_CONFIG_HOME = join(autoHome, ".config");
      process.env.APPDATA = join(autoHome, "AppData");
      setPrinterLan(false);
      BAMBU_PRINTER.invalidate();
      const gated = await read(undefined);
      expect(gated).toEqual({ unavailable: expect.stringMatching(/^No printer is set up here/) });

      setPrinterLan(true);
      BAMBU_PRINTER.invalidate();
      const discovered = await read(undefined);
      expect("spools" in discovered && discovered.spools.length).toBe(5);

      // Explicit BAMBU_STUDIO override takes precedence over auto-discovered config.
      const override = await read(settings("override-other", "01P00TEST000099"));
      expect(override).toEqual({ unavailable: expect.stringMatching(/^The printer did not answer on the network/) });
    } finally {
      setPrinterLan(prevLan);
      BAMBU_PRINTER.invalidate();
      process.env.HOME = prevHome;
      process.env.XDG_CONFIG_HOME = prevXdg;
      process.env.APPDATA = prevAppData;
    }
  });

  it("handles garbled, truncated, out-of-bounds, and oversized MQTT frames cleanly without crashing", async () => {
    const cases: Array<[BrokerMode, RegExp]> = [
      ["garble", /^The printer answered, but sent no status\.$/],
      ["short-connack", /^The printer answered, but sent no status\.$/],
      ["short-suback", /^The printer answered, but sent no status\.$/],
      ["refuse-suback", /^The printer refused the access code/],
      ["short-publish", /^The printer answered, but sent no status\.$/],
      ["oob-publish", /^The printer answered, but sent no status\.$/],
      ["oversized-header", /^The printer answered, but sent no status\.$/],
      ["oversized-stream", /^The printer answered, but sent no status\.$/],
    ];
    for (const [mode, expected] of cases) {
      broker.sent = [];
      broker.mode = mode;
      const asked = Date.now();
      const answer = await read(settings(`malformed-${mode}`, SERIAL));
      broker.mode = "normal";
      expect(answer, mode).toEqual({ unavailable: expect.stringMatching(expected) });
      expect(Date.now() - asked, mode).toBeLessThan(5_000);
      if (mode === "short-suback") expect(broker.sent.some((s) => s.type === 3)).toBe(false);
    }
  });

  it.runIf(LINUX)("destroys extra TLS sockets once a printer answers during multi-host discovery", async () => {
    // Second TLS listener on a distinct loopback IP with a fresh serial so reach() scans both IPs.
    const dupSerial = "01P00TEST000009";
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${dupSerial}`, "-keyout", join(DIR, "dup-key.pem"), "-out", join(DIR, "dup-cert.pem")], { stdio: "ignore" });
    const dupHostA = `${NET}.20`;
    const dupHostB = `${NET}.21`;
    const tlsOpts = { key: readFileSync(join(DIR, "dup-key.pem")), cert: readFileSync(join(DIR, "dup-cert.pem")) };
    const openSockets = new Set<TLSSocket>();
    const track = (s: TLSSocket) => {
      openSockets.add(s);
      s.once("close", () => openSockets.delete(s));
      serve(s);
    };
    const serverA = createServer(tlsOpts, track);
    const serverB = createServer(tlsOpts, track);
    await Promise.all([
      new Promise<void>((up) => serverA.listen(8883, dupHostA, up)),
      new Promise<void>((up) => serverB.listen(8883, dupHostB, up)),
    ]);
    try {
      const answer = await read(settings("multi-host", dupSerial), `${dupHostA}/32,${dupHostB}/32`);
      expect("spools" in answer && answer.spools.length).toBe(5);
      // The extra discovery socket must close promptly, leaving only the single persistent MQTT session open until invalidated.
      await expect.poll(() => openSockets.size, { timeout: 3_000 }).toBe(1);
      BAMBU_PRINTER.invalidate();
      await expect.poll(() => openSockets.size, { timeout: 3_000 }).toBe(0);
    } finally {
      serverA.close();
      serverB.close();
    }
  });

  it("says when it asks the printer again: a minute after it answered, seconds after it did not, as it may just be switching on", async () => {
    expect(await read(settings("until-loaded", SERIAL))).toHaveProperty("spools");
    expect(BAMBU_PRINTER.until() - Date.now()).toBeGreaterThan(50_000);
    expect(await read(settings("until-off", "01P00TEST000004"), `${OFF}/32`)).toEqual({ unavailable: expect.stringMatching(/^The printer did not answer/) });
    expect(BAMBU_PRINTER.until() - Date.now()).toBeLessThanOrEqual(10_000);
  });

  it("discovers Bambu printers on LAN hosts from TLS certificate CN", async () => {
    const foundPrinters = await discoverBambuPrinters({ hosts: [HOST, OFF] });
    expect(foundPrinters).toEqual([{ host: HOST, serial: SERIAL, model: "Bambu Lab P1S" }]);
  });
});

describe("Bambu Studio config discovery", () => {
  it("detects standard config path when present and returns undefined when missing or overridden to a nonexistent file", () => {
    const prevStudio = process.env.BAMBU_STUDIO;
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevAppData = process.env.APPDATA;
    try {
      delete process.env.BAMBU_STUDIO;
      process.env.HOME = EMPTY_HOME;
      process.env.XDG_CONFIG_HOME = join(EMPTY_HOME, ".config");
      process.env.APPDATA = join(EMPTY_HOME, "AppData");
      expect(detectedStudioConfig()).toBeUndefined();

      const existing = settings("detect-exists", SERIAL);
      process.env.BAMBU_STUDIO = existing;
      expect(detectedStudioConfig()).toBe(existing);

      process.env.BAMBU_STUDIO = join(DIR, "does-not-exist.conf");
      expect(detectedStudioConfig()).toBeUndefined();
    } finally {
      if (prevStudio === undefined) delete process.env.BAMBU_STUDIO;
      else process.env.BAMBU_STUDIO = prevStudio;
      process.env.HOME = prevHome;
      process.env.XDG_CONFIG_HOME = prevXdg;
      process.env.APPDATA = prevAppData;
    }
  });

  it.runIf(LINUX)("scopes WSL /mnt/c/Users lookup strictly to the current Windows user and never probes other user profiles", async () => {
    const fakeUsers = join(DIR, "fake-mnt-c-users");
    const aliceConf = join(fakeUsers, "Alice", "AppData", "Roaming", "BambuStudio", "BambuStudio.conf");
    const bobConf = join(fakeUsers, "Bob", "AppData", "Roaming", "BambuStudio", "BambuStudio.conf");
    const otherConf = join(fakeUsers, "OtherUser", "AppData", "Roaming", "BambuStudio", "BambuStudio.conf");
    for (const file of [aliceConf, bobConf, otherConf]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, JSON.stringify({ access_code: { [SERIAL]: CODE } }));
    }

    const probed: string[] = [];
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const remap = (p: unknown) => {
      if (typeof p === "string" && (p === "/mnt/c/Users" || p.startsWith("/mnt/c/Users/"))) {
        probed.push(p);
        return p.replace("/mnt/c/Users", fakeUsers);
      }
      return p;
    };

    const prev = {
      BAMBU_STUDIO: process.env.BAMBU_STUDIO,
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME,
      USER: process.env.USER,
      WINDOWS_USER: process.env.WINDOWS_USER,
    };

    vi.resetModules();
    vi.doMock("node:fs", () => ({
      ...realFs,
      readdirSync: ((p: unknown, ...rest: unknown[]) => (realFs.readdirSync as (...a: unknown[]) => unknown)(remap(p), ...rest)) as typeof realFs.readdirSync,
      statSync: ((p: unknown, ...rest: unknown[]) => (realFs.statSync as (...a: unknown[]) => unknown)(remap(p), ...rest)) as typeof realFs.statSync,
      readFileSync: ((p: unknown, ...rest: unknown[]) => (realFs.readFileSync as (...a: unknown[]) => unknown)(remap(p), ...rest)) as typeof realFs.readFileSync,
    }));

    try {
      const mod = await import("./printer");
      delete process.env.BAMBU_STUDIO;
      process.env.HOME = EMPTY_HOME;
      process.env.XDG_CONFIG_HOME = join(EMPTY_HOME, ".config");
      process.env.WSL_DISTRO_NAME = "Ubuntu";

      // Case-insensitive match on $USER ("alice" -> "Alice") without probing OtherUser or Bob.
      delete process.env.WINDOWS_USER;
      process.env.USER = "alice";
      probed.length = 0;
      expect(mod.detectedStudioConfig()).toBe("/mnt/c/Users/Alice/AppData/Roaming/BambuStudio/BambuStudio.conf");
      expect(probed.some((p) => p.includes("OtherUser") || p.includes("Bob"))).toBe(false);

      // Unmatched user must return undefined and never fall back to or probe another user's profile.
      process.env.USER = "nobody";
      probed.length = 0;
      expect(mod.detectedStudioConfig()).toBeUndefined();
      expect(probed.some((p) => p.includes("Alice") || p.includes("Bob") || p.includes("OtherUser"))).toBe(false);

      // Explicit WINDOWS_USER overrides $USER and probes only that profile.
      process.env.USER = "alice";
      process.env.WINDOWS_USER = "Bob";
      probed.length = 0;
      expect(mod.detectedStudioConfig()).toBe("/mnt/c/Users/Bob/AppData/Roaming/BambuStudio/BambuStudio.conf");
      expect(probed.some((p) => p.includes("Alice") || p.includes("OtherUser"))).toBe(false);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { brand } from "@platform/shared/built.ts";

/**
 * The names the desktop app goes by on a machine, derived from its brand (built.ts):
 *
 * - App id: `com.<id>.app` (macOS LaunchAgent / bundle id, Linux desktop entry).
 * - Home: `~/.<id>`, or `<ID>_HOME` (tests and trials):
 *   `documents/` (what the person keeps), `runtime/` (the engine's cache, state, logs),
 *   `store/` (content-addressed layers: node, app, engine, deps, assembled native root),
 *   `userdata/` (tray choices, update preference).
 * - Updates feed: `https://downloads.<domain>/app/`, or `<ID>_UPDATES`.
 * - Pack override: `<ID>_RUNTIME_PACK` (runs a local pack folder directly, bypassing the store).
 * - Port: 47123, or `<ID>_PORT` (0 in tests).
 * - WSL executable: Windows's `wsl.exe`, or `<ID>_WSL` (tests).
 * - Reports' receiver: a released build's `https://<domain>/api/reports`, or `<ID>_REPORTS` (tests); the usage counts' is beside it.
 * - Usage counts: off where `<ID>_TELEMETRY` is 0, whatever the person chose (telemetry.ts).
 */

const ID = (id = brand().id) => id.toUpperCase();

/** The app's id on a system, of the brand's id: a built app's own, or the one a script read from brand.json. */
export const appId = (id = brand().id) => `com.${id}.app`;

export const productName = () => brand().name;

/** The app's own variable of the environment for `suffix`, by its name. */
export const envName = (suffix: string, id?: string): string => `${ID(id)}_${suffix}`;

export function envValue(env: Readonly<Record<string, string | undefined>>, suffix: string, id?: string): string | undefined {
  return env[envName(suffix, id)]?.trim() || undefined;
}

export function homeFolder(env: Readonly<Record<string, string | undefined>> = process.env, elsewhere?: "posix"): string {
  return envValue(env, "HOME") || (elsewhere ? NodePath.posix.join(env.HOME ?? "/", `.${brand().id}`) : NodePath.join(NodeOS.homedir(), `.${brand().id}`));
}

/** The port the app's address is asked for at: its own, the same on every machine, or the one `<ID>_PORT` names. */
export function appPort(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const named = Number(envValue(env, "PORT") ?? Number.NaN);
  return Number.isInteger(named) && named >= 0 && named < 65536 ? named : 47123;
}

/** Where the app's releases and installers are downloaded from, on the brand's domain. */
export function downloads(domain = brand().domain): string {
  if (!domain) throw new Error("the brand names no domain to download its updates from");
  return `https://downloads.${domain}`;
}

/** A log kept to 5 MB and the one before it (`.1`). */
export function rotateLog(file: string): void {
  if ((NodeFS.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 5_000_000) NodeFS.renameSync(file, `${file}.1`);
}

export function runtimePaths(home: string) {
  const dir = NodePath.join(home, "runtime");
  return {
    dir,
    state: NodePath.join(dir, "state.json"),
    pid: NodePath.join(dir, "runtime.pid"),
    log: NodePath.join(dir, "runtime.log"),
    appLog: NodePath.join(dir, "desktop.log"),
    front: NodePath.join(dir, "front.json"),
    documents: NodePath.join(home, "documents"),
    engine: NodePath.join(dir, "engine"),
    store: NodePath.join(home, "store"),
    userData: NodePath.join(home, "userdata"),
  };
}

/** A small JSON file the app keeps (its choices, its window, its runtime's record), as an object: none where it is missing, unreadable, or no object. */
export function readJson(file: string): Record<string, unknown> {
  try {
    const kept: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    return typeof kept === "object" && kept !== null && !Array.isArray(kept) ? (kept as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The same written whole or not at all: beside it first, then renamed over it, as a crash or a full disk mid-write
 * would leave half a file, which reads as none and loses every choice it held. Throws where it cannot be written.
 */
export function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        NodeFS.chmodSync(tmp, 0o600);
      } catch {
        // Ignore on filesystems without POSIX modes.
      }
    }
    NodeFS.renameSync(tmp, file);
  } catch (error) {
    NodeFS.rmSync(tmp, { force: true });
    throw error;
  }
}

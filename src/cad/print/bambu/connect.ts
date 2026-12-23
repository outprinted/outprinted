import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { brand } from "../../../shared/built";
import { DOCS } from "../../../store/store";
import { wslWindowsUserDir } from "./printer";

/**
 * Bambu Connect handoff for Bambu Lab printers running Authorization Control
 * firmware without LAN-Only Developer Mode: detects local installation across
 * Windows, macOS, and WSL2, stages sliced `.gcode.3mf` files in a host-readable
 * temp folder, and builds official `bambu-connect://import-file` URIs.
 */

const STALE_FILE_MS = 24 * 60 * 60 * 1000;
const stagedDirName = () => `${brand().id}-print-jobs`;

export interface BambuConnectStatus {
  supported: boolean;
  installed: boolean;
  reason?: string;
}

/** Official Bambu Connect custom protocol URI for importing a sliced `.gcode.3mf` file. */
function bambuConnectUrl(filePath: string, name: string): string {
  return `bambu-connect://import-file?path=${encodeURIComponent(filePath)}&name=${encodeURIComponent(name)}&version=1.0.0`;
}

/** Detect whether Bambu Connect is supported on this host OS and installed locally. */
export function bambuConnectStatus(opts?: {
  platform?: NodeJS.Platform;
  wslUserDir?: { dir: string; winDir: string } | null;
  candidates?: readonly string[];
}): BambuConnectStatus {
  const platform = opts?.platform ?? process.platform;
  if (opts?.candidates) {
    return { supported: true, installed: opts.candidates.some((p) => existsSync(p)) };
  }
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const candidates = [
      join(localAppData, "Programs", "bambu-connect", "Bambu Connect.exe"),
      join(programFiles, "Bambu Connect", "Bambu Connect.exe"),
    ];
    return { supported: true, installed: candidates.some((p) => existsSync(p)) };
  }
  if (platform === "darwin") {
    const home = process.env.HOME || homedir();
    const candidates = ["/Applications/Bambu Connect.app", join(home, "Applications", "Bambu Connect.app")];
    return { supported: true, installed: candidates.some((p) => existsSync(p)) };
  }
  const wslUser = opts?.wslUserDir === undefined ? wslWindowsUserDir() : opts.wslUserDir ?? undefined;
  if (wslUser) {
    const candidates = [
      join(wslUser.dir, "AppData", "Local", "Programs", "bambu-connect", "Bambu Connect.exe"),
      "/mnt/c/Program Files/Bambu Connect/Bambu Connect.exe",
    ];
    return { supported: true, installed: candidates.some((p) => existsSync(p)) };
  }
  return {
    supported: false,
    installed: false,
    reason: "Bambu Connect is only available on Windows and macOS — enable LAN Only Mode + Developer Mode on the printer for direct printing on Linux.",
  };
}

/** Safe ASCII filename with a short content hash so repeated sends never overwrite a file open in Bambu Connect. */
function stagedFileName(name: string, plate: number, bytes: Uint8Array): string {
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
  const suffix = `_p${plate}_${hash}.gcode.3mf`;
  const stem = name
    .replace(/\.gcode\.3mf$/i, "")
    .replace(/\.3mf$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, Math.max(8, 72 - suffix.length));
  return `${stem || brand().id}${suffix}`;
}

function pruneStaleFiles(dir: string) {
  const cutoff = Date.now() - STALE_FILE_MS;
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".gcode.3mf")) continue;
      const full = join(dir, entry);
      try {
        if (statSync(full).mtimeMs < cutoff) rmSync(full, { force: true });
      } catch {
        // Ignore files currently held open by Bambu Connect.
      }
    }
  } catch {
    // Ignore unreadable temp directories.
  }
}

/**
 * Write a sliced `.gcode.3mf` to a host-readable temp directory (translating
 * to the Windows `%LOCALAPPDATA%\Temp` path under WSL2) and return its
 * `bambu-connect://import-file` URI.
 */
export function stageBambuConnectFile(
  bytes: Uint8Array,
  name: string,
  plate: number,
  opts?: { dir?: string; externalDir?: string; wslUserDir?: { dir: string; winDir: string } | null },
): { localPath: string; externalPath: string; url: string } {
  const fileName = stagedFileName(name, plate, bytes);
  const displayName = name.trim().slice(0, 80) || fileName.replace(/\.gcode\.3mf$/i, "");

  let dir: string;
  let externalPath: string;
  if (opts?.dir) {
    dir = opts.dir;
    const extBase = opts.externalDir ?? opts.dir;
    const sep = extBase.includes("\\") ? "\\" : "/";
    externalPath = extBase.endsWith(sep) ? `${extBase}${fileName}` : `${extBase}${sep}${fileName}`;
  } else {
    const wslUser = opts?.wslUserDir === undefined ? wslWindowsUserDir() : opts.wslUserDir ?? undefined;
    if (wslUser) {
      const folder = stagedDirName();
      dir = join(wslUser.dir, "AppData", "Local", "Temp", folder);
      externalPath = `${wslUser.winDir}\\AppData\\Local\\Temp\\${folder}\\${fileName}`;
    } else {
      dir = join(DOCS, "print-jobs");
      externalPath = join(dir, fileName);
    }
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore on filesystems that do not support POSIX modes (e.g. DrvFs).
    }
  }
  if (lstatSync(dir).isSymbolicLink()) throw new Error("refused symlinked print staging directory");
  pruneStaleFiles(dir);
  const localPath = join(dir, fileName);
  if (lstatSync(localPath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("refused symlinked staged print file");
  writeFileSync(localPath, bytes, { mode: 0o600 });
  return { localPath, externalPath, url: bambuConnectUrl(externalPath, displayName) };
}

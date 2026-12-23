import { readFileSync } from "node:fs";

/**
 * A pin file: the version of a download a release is made with, and per
 * system the file it is and that file's SHA-256 (`<system> <file> <sha256>`),
 * as electron.pin pins Electron and an app's own pins pin what its layers
 * carry.
 */

/** The version a pin file pins (`version <v>`). */
export function pinnedVersion(file: string): string {
  const version = /^version (\S+)$/m.exec(readFileSync(file, "utf8"))?.[1];
  if (!version) throw new Error(`${file} pins no version`);
  return version;
}

/** What a pin file pins for `system`: its version, and its line `<system> <file> <sha256>`, as written. */
export function readPin(file: string, system: string): { readonly version: string; readonly line: string; readonly file: string; readonly sha256: string } {
  const line = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${system} `));
  const [, name, sha256] = line?.split(/\s+/) ?? [];
  if (!line || !name || !sha256 || !/^[0-9a-f]{64}$/i.test(sha256)) throw new Error(`${file} pins nothing for ${system}${line ? `: ${line}` : ""}`);
  return { version: pinnedVersion(file), line, file: name, sha256: sha256.toLowerCase() };
}

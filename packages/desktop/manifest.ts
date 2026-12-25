import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { compareVersions } from "./version.ts";

/**
 * The single Ed25519-signed release manifest (`manifest.json` + `manifest.json.sig`)
 * describing all content-addressed artifacts for a desktop release:
 *
 * - `app`: the platform-independent server and its pages (pure JS/HTML/CSS)
 * - `systems[sys].shell`: Electron desktop shell + `resources/app/main.cjs` + `launcher.cjs` + notices + icons
 * - `systems[sys].node`: pinned Node.js binary + LICENSE
 * - `systems[sys].engine`: the app's own native program and its libraries, which change with its code
 * - `systems[sys].deps`: what the native program runs with that changes with pins alone (toolchains, interpreters, fonts, programs) + notices
 * - `systems[sys].fea` (optional): isolated Netgen/NGSolve Python runtime installed on demand for structural load checks
 *
 * Every artifact is immutable and named by what it holds (layers.ts `packTarGz`),
 * so CI skips building and uploading unchanged layers and clients download only the
 * layers whose hash changed.
 */

export type System = "linux-x64" | "win32-x64" | "darwin-arm64";

export const SYSTEMS: readonly System[] = ["linux-x64", "win32-x64", "darwin-arm64"];

export interface Artifact {
  /** Immutable relative path under the feed root (e.g. `blobs/app-<hash>-<bytes>.tar.gz`). */
  readonly file: string;
  /** Short content hash identifying this artifact build. */
  readonly hash: string;
  /** Lowercase hex SHA-256 of the archive bytes. */
  readonly sha256: string;
  /** Exact byte length of the archive. */
  readonly size: number;
}

export interface SystemArtifacts {
  readonly shell: Artifact;
  readonly node: Artifact;
  readonly engine: Artifact;
  readonly deps: Artifact;
  /** Optional isolated FEA runtime layer (Netgen + NGSolve), installed on demand. */
  readonly fea?: Artifact;
}

/** Required core layers present for every published platform in a desktop release. */
export type RequiredSystemLayer = "shell" | "node" | "engine" | "deps";

export interface ReleaseManifest {
  readonly schema: 1;
  readonly version: string;
  readonly publishedAt: string;
  readonly app: Artifact;
  readonly systems: Partial<Record<System, SystemArtifacts>>;
}

/** Snapshot of the currently active release installed in `<home>/store/current.json`. */
export interface InstalledState {
  readonly schema: 1;
  readonly version: string;
  readonly system: System;
  readonly app: string;
  readonly shell: string;
  readonly node: string;
  readonly engine: string;
  readonly deps: string;
  readonly fea?: string;
}

/** Metadata embedded beside `launcher.cjs` in `resources/shell.json` by `build.ts`. */
export interface ShellMeta {
  readonly version: string;
  readonly system: System;
  readonly hash: string;
}

/** An artifact's `sha256` of its file on disk, read in pieces, as an archive or Electron's download can be hundreds of MB. */
export function sha256File(file: string): string {
  const hash = NodeCrypto.createHash("sha256");
  const fd = NodeFS.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let n = 0;
    while ((n = NodeFS.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(n === buf.length ? buf : buf.subarray(0, n));
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("hex");
}

const SAFE_PATH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const SHORT_HASH = /^[0-9a-f]{8,64}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The C library the Linux builds need at least, which their programs are linked against. */
export const GLIBC = "2.38";

/** This computer's C library, by its version; undefined where it is another than glibc. */
function glibcHere(): string | undefined {
  // Its network addresses are looked up by name otherwise, which can take seconds.
  Object.assign(process.report, { excludeNetwork: true });
  return (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
}

/** Why the app does not run on a computer, in words; undefined where it does. */
export function unsupported(platform: string = process.platform, arch: string = process.arch, glibc: () => string | undefined = glibcHere): string | undefined {
  if (!SYSTEMS.some((system) => system === `${platform}-${arch}`)) return `it runs on Windows and Linux on x86-64 and on Macs with Apple silicon, and this computer is ${platform}-${arch}`;
  if (platform !== "linux") return undefined;
  const has = glibc();
  return has !== undefined && compareVersions(has, GLIBC) >= 0 ? undefined : `on Linux it needs glibc ${GLIBC} or newer (Ubuntu 24.04, Debian 13, Fedora 39 and later), and this computer has ${has === undefined ? "another C library" : `glibc ${has}`}`;
}

export function currentSystem(platform: string = process.platform, arch: string = process.arch): System {
  const key = `${platform}-${arch}`;
  if (key === "linux-x64" || key === "win32-x64" || key === "darwin-arm64") return key;
  throw new Error(`unsupported desktop system: ${key}`);
}

function parseArtifact(value: unknown, label: string): Artifact {
  if (!isRecord(value)) throw new Error(`manifest: ${label} must be an object`);
  const { file, hash, sha256, size } = value;
  if (typeof file !== "string" || !SAFE_PATH.test(file) || file.includes("..") || file.startsWith("/")) {
    throw new Error(`manifest: ${label}.file is invalid`);
  }
  if (typeof hash !== "string" || !SHORT_HASH.test(hash)) {
    throw new Error(`manifest: ${label}.hash is invalid`);
  }
  if (typeof sha256 !== "string" || !HEX_SHA256.test(sha256.toLowerCase())) {
    throw new Error(`manifest: ${label}.sha256 is invalid`);
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) {
    throw new Error(`manifest: ${label}.size must be a positive integer`);
  }
  return { file, hash, sha256: sha256.toLowerCase(), size };
}

function parseSystemArtifacts(value: unknown, system: System): SystemArtifacts {
  if (!isRecord(value)) throw new Error(`manifest: systems.${system} must be an object`);
  return {
    shell: parseArtifact(value.shell, `systems.${system}.shell`),
    node: parseArtifact(value.node, `systems.${system}.node`),
    engine: parseArtifact(value.engine, `systems.${system}.engine`),
    deps: parseArtifact(value.deps, `systems.${system}.deps`),
    ...(value.fea !== undefined ? { fea: parseArtifact(value.fea, `systems.${system}.fea`) } : {}),
  };
}

export function parseManifest(value: unknown): ReleaseManifest {
  if (!isRecord(value)) throw new Error("manifest must be a JSON object");
  if (value.schema !== 1) throw new Error(`manifest: unsupported schema ${String(value.schema)}`);
  if (typeof value.version !== "string" || !value.version.trim()) throw new Error("manifest: version is missing");
  if (typeof value.publishedAt !== "string" || !value.publishedAt.trim()) throw new Error("manifest: publishedAt is missing");
  const app = parseArtifact(value.app, "app");
  if (!isRecord(value.systems)) throw new Error("manifest: systems is missing");
  const systems: Partial<Record<System, SystemArtifacts>> = {};
  for (const sys of SYSTEMS) {
    if (value.systems[sys] !== undefined) systems[sys] = parseSystemArtifacts(value.systems[sys], sys);
  }
  if (Object.keys(systems).length === 0) throw new Error("manifest: systems lists no platforms");
  return { schema: 1, version: value.version, publishedAt: value.publishedAt, app, systems };
}

export function signManifestBytes(bytes: Buffer, privateKeyPem: string): string {
  return NodeCrypto.sign(null, bytes, NodeCrypto.createPrivateKey(privateKeyPem)).toString("base64");
}

export function verifyManifestBytes(bytes: Buffer, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    const signature = Buffer.from(signatureBase64.trim(), "base64");
    return NodeCrypto.verify(null, bytes, NodeCrypto.createPublicKey(publicKeyPem), signature);
  } catch {
    return false;
  }
}

/** Collect every artifact referenced by a manifest (deduplicated by `file`). */
export function allArtifacts(manifest: ReleaseManifest): Artifact[] {
  const seen = new Set<string>();
  const out: Artifact[] = [];
  const add = (a: Artifact) => {
    if (seen.has(a.file)) return;
    seen.add(a.file);
    out.push(a);
  };
  add(manifest.app);
  for (const sys of SYSTEMS) {
    const entry = manifest.systems[sys];
    if (!entry) continue;
    add(entry.shell);
    add(entry.node);
    add(entry.engine);
    add(entry.deps);
    if (entry.fea) add(entry.fea);
  }
  return out;
}

export interface ManifestDiff {
  readonly needsUpdate: boolean;
  readonly appChanged: boolean;
  readonly shellChanged: boolean;
  readonly nodeChanged: boolean;
  readonly engineChanged: boolean;
  readonly depsChanged: boolean;
  /** True when updating requires replacing or restarting the tray/Node shell rather than hot-swapping the server sidecar. */
  readonly requiresRestart: boolean;
}

/** What nothing to update is: no layer changed. */
export const NO_UPDATE: ManifestDiff = { needsUpdate: false, appChanged: false, shellChanged: false, nodeChanged: false, engineChanged: false, depsChanged: false, requiresRestart: false };

/** Which layers differ between an installed state and a target release for `system`. */
export function diffManifest(
  installed: InstalledState | undefined,
  manifest: ReleaseManifest,
  system: System,
  options?: { readonly allowDowngrade?: boolean },
): ManifestDiff {
  const sys = manifest.systems[system];
  if (!sys) throw new Error(`manifest has no entry for ${system}`);
  if (!installed) {
    return { needsUpdate: true, appChanged: true, shellChanged: true, nodeChanged: true, engineChanged: true, depsChanged: true, requiresRestart: true };
  }
  const cmp = compareVersions(manifest.version, installed.version);
  if (cmp < 0 && !options?.allowDowngrade) return NO_UPDATE;
  const appChanged = installed.app !== manifest.app.hash;
  const shellChanged = installed.shell !== sys.shell.hash;
  const nodeChanged = installed.node !== sys.node.hash;
  const engineChanged = installed.engine !== sys.engine.hash;
  const depsChanged = installed.deps !== sys.deps.hash;
  const versionChanged = cmp !== 0;
  const anyHashChanged = appChanged || shellChanged || nodeChanged || engineChanged || depsChanged;
  return {
    needsUpdate: versionChanged || anyHashChanged,
    appChanged,
    shellChanged,
    nodeChanged,
    engineChanged,
    depsChanged,
    requiresRestart: shellChanged || nodeChanged,
  };
}

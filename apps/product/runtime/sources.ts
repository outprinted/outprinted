import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { sha256File } from "@platform/desktop/manifest.ts";
import { desktopVersion, ROOT } from "./pins.ts";

/**
 * Deterministic AGPL/LGPL source archive staging for GitHub Releases on
 * `brand.json`'s `repo`: writes versioned
 * `print-agpl-<version>.tar.gz` containing `agpl/`,
 * `scripts/orcaslicer/orca-slicer-cli.c`, and `scripts/orcaslicer/stubs/`
 * (when present); mirrors the pinned OrcaSlicer (`scripts/orcaslicer/source.pin`),
 * Open CASCADE Technology (`build123d/occt.pin`, shared by both `build123d`
 * and `netgen-occt`), and optional FEA (`build123d/fea/sources.pin`: Netgen,
 * NGSolve, SuiteSparse/METIS) source archives; and writes `SHA256SUMS` under
 * `<outDir>/source/`.
 */

export interface SourceArchive {
  /** Relative path under `<outDir>`, e.g. `source/print-agpl-<ver>.tar.gz`. */
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
}

export interface StageSourcesOptions {
  /** Repository root (defaults to the checkout containing this script). */
  readonly root?: string;
  /** Release version label for `print-agpl-<version>.tar.gz` (defaults to the checkout's, pins.ts `desktopVersion`). */
  readonly version?: string;
  /** Extra directories to inspect for cached source archives before fetching. */
  readonly cacheDirs?: readonly string[];
  /** Override OrcaSlicer source archive URL (and optional SHA-256), mainly for tests. */
  readonly orcaslicerSource?: { readonly url: string; readonly sha256?: string };
}

const EXCLUDED_DIRS = new Set(["build", "out", "dist", "CMakeFiles", ".cache", ".git"]);
const EXCLUDED_FILES = new Set([".DS_Store", "CMakeCache.txt", "print-agpl"]);
const EXCLUDED_EXT = /\.(?:o|obj|a|so(?:\.\d+)*|dylib|dll|exe|pdb|ilk|exp|lib)$/i;

function descriptorOf(outDir: string, relFile: string): SourceArchive {
  const abs = join(outDir, relFile);
  return { file: relFile, sha256: sha256File(abs), size: statSync(abs).size };
}

/** Walk `dir` for tracked source files, skipping CMake/compiler build outputs. */
function walkAgplSources(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (EXCLUDED_DIRS.has(name) || name.startsWith("cmake-build-")) continue;
      out.push(...walkAgplSources(abs, prefix ? `${prefix}/${name}` : name));
    } else if (st.isFile()) {
      if (EXCLUDED_FILES.has(name) || EXCLUDED_EXT.test(name)) continue;
      out.push(prefix ? `${prefix}/${name}` : name);
    }
  }
  return out;
}

/** Split a POSIX tar entry path into ustar `prefix` (<= 155 bytes) and `name` (<= 100 bytes). */
function splitTarPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new Error(`tar entry path exceeds POSIX ustar limit: ${path}`);
}

/** Build a deterministic 512-byte POSIX ustar file header (epoch 0, uid/gid 0). */
function tarHeader(entryPath: string, size: number): Buffer {
  const { name, prefix } = splitTarPath(entryPath);
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");
  h.fill(0x20, 148, 156);
  h.write("0", 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write("0000000\0", 329, 8, "ascii");
  h.write("0000000\0", 337, 8, "ascii");
  if (prefix) h.write(prefix, 345, 155, "utf8");

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return h;
}

/** Pack sorted `{ path, data }` entries into a bit-for-bit deterministic `.tar.gz` buffer. */
function deterministicTarGz(entries: ReadonlyArray<{ readonly path: string; readonly data: Buffer }>): Buffer {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const chunks: Buffer[] = [];
  for (const { path, data } of sorted) {
    chunks.push(tarHeader(path, data.length));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  // Normalize the gzip OS header byte to Unix (0x03) so archives match across platforms.
  gz[9] = 0x03;
  return gz;
}

/** An upstream source archive mirrored as it is, by its pinned URL and optional SHA-256. */
interface MirroredArchive {
  readonly label: string;
  /** Its name under `source/`. */
  readonly fileName: string;
  readonly url: string;
  readonly sha256?: string;
  /** Where a setup may have kept it already. */
  readonly cached: readonly string[];
}

const isSha256 = (s: string | undefined): s is string => !!s && /^[0-9a-f]{64}$/i.test(s);

/** OrcaSlicer's source archive for the release pinned in `scripts/orcaslicer/.orcaslicer-version`. */
function orcaslicerArchive(
  root: string,
  cacheDirs: readonly string[],
  override?: StageSourcesOptions["orcaslicerSource"],
): MirroredArchive {
  const versionFile = join(root, "scripts", "orcaslicer", ".orcaslicer-version");
  if (!existsSync(versionFile)) throw new Error(`missing OrcaSlicer version file: ${versionFile}`);
  const version = readFileSync(versionFile, "utf8").trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${versionFile}: invalid version (${version})`);
  const pinFile = join(root, "scripts", "orcaslicer", "source.pin");
  let url = override?.url ?? `https://github.com/OrcaSlicer/OrcaSlicer/archive/refs/tags/v${version}.tar.gz`;
  let sha256 = override?.sha256;
  if (!override && existsSync(pinFile)) {
    const [pinUrl, pinSha] = /^source (\S+) (\S+)$/m.exec(readFileSync(pinFile, "utf8"))?.slice(1) ?? [];
    if (!pinUrl || !isSha256(pinSha)) throw new Error(`${pinFile}: no "source <url> <sha256>" line`);
    if (!pinUrl.includes(`v${version}.`)) {
      throw new Error(`${pinFile} names ${pinUrl}, but ${versionFile} pins OrcaSlicer ${version}: pin that version's source archive`);
    }
    url = pinUrl;
    sha256 = pinSha;
  }
  const fileName = `orcaslicer-${version}.tar.gz`;
  const urlBase = basename(new URL(url).pathname);
  const dirs = [...cacheDirs, join(root, ".cache", "orcaslicer", ".downloads"), join(root, ".cache", "runtime", "downloads")];
  return {
    label: "OrcaSlicer",
    fileName,
    url,
    ...(sha256 ? { sha256: sha256.toLowerCase() } : {}),
    cached: dirs.flatMap((d) => [join(d, fileName), join(d, urlBase)]),
  };
}

/** OCCT's source by `build123d/occt.pin`, which must be the version `requirements.lock`'s cadquery-ocp-novtk carries. */
function occtArchive(root: string, cacheDirs: readonly string[]): MirroredArchive {
  const lockFile = join(root, "build123d", "requirements.lock");
  const pinFile = join(root, "build123d", "occt.pin");
  const version = /^cadquery-ocp-novtk==(\d+\.\d+\.\d+)/m.exec(readFileSync(lockFile, "utf8"))?.[1];
  if (!version) throw new Error(`${lockFile} pins no cadquery-ocp-novtk`);
  const [url, sha256] = /^source (\S+) (\S+)$/m.exec(readFileSync(pinFile, "utf8"))?.slice(1) ?? [];
  if (!url || !isSha256(sha256)) throw new Error(`${pinFile}: no "source <url> <sha256>" line`);
  if (!url.includes(`V${version.replaceAll(".", "_")}.`)) {
    throw new Error(`${pinFile} names ${url}, but cadquery-ocp-novtk in ${lockFile} carries OCCT ${version}: pin that version's source archive`);
  }
  const fileName = `occt-${version}.tar.gz`;
  const urlBase = basename(new URL(url).pathname);
  return {
    label: "OCCT",
    fileName,
    url,
    sha256: sha256.toLowerCase(),
    cached: cacheDirs.flatMap((d) => [join(d, fileName), join(d, urlBase)]),
  };
}

/** FEA GPL/LGPL source archives by `build123d/fea/sources.pin`, checked against `build123d/fea/requirements.lock` and sharing OCCT with `build123d/occt.pin`. */
function feaArchives(root: string, cacheDirs: readonly string[]): MirroredArchive[] {
  const coreLock = readFileSync(join(root, "build123d", "requirements.lock"), "utf8");
  const lockFile = join(root, "build123d", "fea", "requirements.lock");
  const pinFile = join(root, "build123d", "fea", "sources.pin");
  const lock = readFileSync(lockFile, "utf8");
  const pinText = readFileSync(pinFile, "utf8");
  const coreOcct = /^cadquery-ocp-novtk==(\d+\.\d+\.\d+)/m.exec(coreLock)?.[1];
  const feaOcct = /^netgen-occt==(\d+\.\d+\.\d+)/m.exec(lock)?.[1];
  if (!feaOcct) throw new Error(`${lockFile} pins no netgen-occt`);
  if (coreOcct && feaOcct !== coreOcct) {
    throw new Error(`${lockFile} pins netgen-occt==${feaOcct}, but build123d/requirements.lock carries OCCT ${coreOcct}: keep both on the same OCCT version`);
  }
  const specs = [
    { key: "netgen", label: "Netgen", pkg: "netgen-mesher" },
    { key: "ngsolve", label: "NGSolve", pkg: "ngsolve" },
  ] as const;
  const versioned = specs.map(({ key, label, pkg }) => {
    const version = new RegExp(`^${pkg}==([^\\s\\\\]+)`, "m").exec(lock)?.[1];
    if (!version) throw new Error(`${lockFile} pins no ${pkg}`);
    const [url, sha256] = new RegExp(`^${key} (\\S+) (\\S+)$`, "m").exec(pinText)?.slice(1) ?? [];
    if (!url || !isSha256(sha256)) throw new Error(`${pinFile}: no "${key} <url> <sha256>" line`);
    const isStable = /^\d+\.\d+\.\d+$/.test(version);
    const hasCommit = /\/[0-9a-f]{40}\.tar\.gz$/i.test(url);
    if (isStable ? !url.includes(`v${version}.`) && !hasCommit : !hasCommit) {
      throw new Error(`${pinFile} names ${url}, but ${pkg} in ${lockFile} pins ${version}: pin that version's source archive or 40-hex commit`);
    }
    const fileName = `${key}-${version}.tar.gz`;
    const urlBase = basename(new URL(url).pathname);
    return {
      label,
      fileName,
      url,
      sha256: sha256.toLowerCase(),
      cached: cacheDirs.flatMap((d) => [join(d, fileName), join(d, urlBase)]),
    };
  });
  // SuiteSparse + METIS source commit compiled into NGSolve/Netgen wheels (UMFPACK is GPL-2.0-or-later).
  const [ssUrl, ssSha] = /^suitesparse (\S+) (\S+)$/m.exec(pinText)?.slice(1) ?? [];
  if (!ssUrl || !isSha256(ssSha)) throw new Error(`${pinFile}: no "suitesparse <url> <sha256>" line`);
  const ssCommit = /\/([0-9a-f]{40})\.tar\.gz$/i.exec(ssUrl)?.[1];
  if (!ssCommit) throw new Error(`${pinFile}: suitesparse URL must pin a 40-hex commit archive, got ${ssUrl}`);
  const ssFile = `suitesparse-${ssCommit.slice(0, 12)}.tar.gz`;
  const ssBase = basename(new URL(ssUrl).pathname);
  return [
    ...versioned,
    {
      label: "SuiteSparse/METIS",
      fileName: ssFile,
      url: ssUrl,
      sha256: ssSha.toLowerCase(),
      cached: cacheDirs.flatMap((d) => [join(d, ssFile), join(d, ssBase)]),
    },
  ];
}

/** Stage a mirrored archive from where it was kept or by fetching (and SHA-256 verifying when pinned) its URL. */
async function stageMirrored(sourceDir: string, archive: MirroredArchive): Promise<string> {
  const target = join(sourceDir, archive.fileName);
  for (const candidate of [...archive.cached, target]) {
    if (!existsSync(candidate)) continue;
    if (archive.sha256 ? sha256File(candidate) !== archive.sha256 : statSync(candidate).size === 0) continue;
    if (resolve(candidate) !== resolve(target)) copyFileSync(candidate, target);
    return archive.fileName;
  }

  const response = await fetch(archive.url);
  if (!response.ok) {
    throw new Error(`failed to fetch ${archive.label} source ${archive.url}: HTTP ${response.status}`);
  }
  const part = `${target}.part`;
  writeFileSync(part, Buffer.from(await response.arrayBuffer()));
  if (archive.sha256) {
    const actual = sha256File(part);
    if (actual !== archive.sha256) {
      rmSync(part, { force: true });
      throw new Error(`${archive.label} source ${archive.url} SHA-256 mismatch: expected ${archive.sha256}, got ${actual}`);
    }
  } else if (statSync(part).size === 0) {
    rmSync(part, { force: true });
    throw new Error(`${archive.label} source ${archive.url} returned an empty archive`);
  }
  renameSync(part, target);
  return archive.fileName;
}

const ARCHIVE_README = [
  "Corresponding source archive for print-agpl and OrcaSlicer's CLI helpers.",
  "",
  "Contents:",
  "- agpl/",
  "  print-agpl (AGPL-3.0-only), ported from OrcaSlicer. See agpl/README.md for",
  "  attribution and build instructions, and agpl/LICENSE for the full license text.",
  "- orcaslicer/orca-slicer-cli.c",
  "  Windows CLI launcher that invokes orcaslicer_main in OrcaSlicer.dll directly",
  "  without creating a window or OpenGL context.",
  "- orcaslicer/stubs/",
  "  Linux stub shared-library sources (empty.c, gstreamer.c) standing in for",
  "  unused GUI/media libraries linked by OrcaSlicer's CLI binary (when present).",
  "- manifold/decompose.cmake",
  "  Apache-2.0 linear-time Decompose() patch applied to Manifold 3.5.4 (when present).",
  "",
].join("\n");

/**
 * Stage deterministic AGPL/LGPL source archives and `SHA256SUMS` under `<outDir>/source/`.
 * Returns descriptors (`{ file, sha256, size }`) for every staged file, with `source/SHA256SUMS` last.
 */
export async function stageSourceArchives(outDir: string, opts: StageSourcesOptions = {}): Promise<SourceArchive[]> {
  const root = opts.root ? resolve(opts.root) : ROOT;
  const version = opts.version ?? desktopVersion(root);
  const cacheDirs = opts.cacheDirs ?? [];
  const mirrored = [
    orcaslicerArchive(root, cacheDirs, opts.orcaslicerSource),
    occtArchive(root, cacheDirs),
    ...feaArchives(root, cacheDirs),
  ];
  const sourceDir = join(outDir, "source");
  mkdirSync(sourceDir, { recursive: true });

  const agplDir = join(root, "agpl");
  if (!existsSync(agplDir)) throw new Error(`missing agpl source directory: ${agplDir}`);
  const orcaCli = join(root, "scripts", "orcaslicer", "orca-slicer-cli.c");
  if (!existsSync(orcaCli)) throw new Error(`missing OrcaSlicer Windows CLI source: ${orcaCli}`);
  const manifoldPatch = join(root, "engine", "manifold", "decompose.cmake");
  const stubsDir = join(root, "scripts", "orcaslicer", "stubs");
  const stubEntries = existsSync(stubsDir)
    ? walkAgplSources(stubsDir).map((rel) => ({
        path: `print-agpl-${version}/orcaslicer/stubs/${rel}`,
        data: readFileSync(join(stubsDir, rel)),
      }))
    : [];

  const top = `print-agpl-${version}`;
  const entries: Array<{ path: string; data: Buffer }> = [
    { path: `${top}/README.txt`, data: Buffer.from(ARCHIVE_README, "utf8") },
    ...walkAgplSources(agplDir).map((rel) => ({
      path: `${top}/agpl/${rel}`,
      data: readFileSync(join(agplDir, rel)),
    })),
    { path: `${top}/orcaslicer/orca-slicer-cli.c`, data: readFileSync(orcaCli) },
    ...(existsSync(manifoldPatch) ? [{ path: `${top}/manifold/decompose.cmake`, data: readFileSync(manifoldPatch) }] : []),
    ...stubEntries,
  ];

  const agplTarGz = deterministicTarGz(entries);
  const versionedName = `print-agpl-${version}.tar.gz`;
  writeFileSync(join(sourceDir, versionedName), agplTarGz);
  const archiveNames = [versionedName];

  for (const archive of mirrored) archiveNames.push(await stageMirrored(sourceDir, archive));
  archiveNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const archives = archiveNames.map((name) => descriptorOf(outDir, `source/${name}`));
  const sums = `${archives.map((a) => `${a.sha256}  ${basename(a.file)}`).join("\n")}\n`;
  writeFileSync(join(sourceDir, "SHA256SUMS"), sums, "utf8");

  return [...archives, descriptorOf(outDir, "source/SHA256SUMS")];
}

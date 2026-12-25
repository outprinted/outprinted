import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { LICENSE_FILE, licenseFiles, type Notice, packageNotice, readText, withTexts } from "@platform/desktop/notices.ts";
import { pinnedVersion } from "@platform/desktop/pins.ts";
import { brandOf } from "@platform/shared/brand.ts";
import { desktopVersion } from "./pins.ts";

/**
 * The notices of what the runtime pack and the release's layers ship of
 * others beside the desktop shell: the packages of npm the page and the
 * server carry, the engine's toolchain, build123d's Python runtime, the
 * slicer, and the programs and fonts the pins name, each written by
 * @platform/desktop/notices.ts `writeNotices`, which refuses any without its
 * license's text.
 */

/** The folder of each package pnpm installed in the workspace (node_modules/.pnpm), by `<name>@<version>`. */
function installedPackages(root: string): Map<string, string> {
  const store = join(root, "node_modules", ".pnpm");
  const out = new Map<string, string>();
  for (const entry of readdirSync(store)) {
    const modules = join(store, entry, "node_modules");
    if (!existsSync(modules)) continue;
    for (const name of readdirSync(modules)) {
      for (const pkg of name.startsWith("@") ? readdirSync(join(modules, name)).map((n) => `${name}/${n}`) : [name]) {
        const file = join(modules, pkg, "package.json");
        if (!existsSync(file)) continue;
        try {
          const { name: n, version } = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
          if (n && version && !out.has(`${n}@${version}`)) out.set(`${n}@${version}`, join(modules, pkg));
        } catch {
          // Not a package's manifest.
        }
      }
    }
  }
  return out;
}

/** Every package's folder under a node_modules the server's tracer wrote, its own nested ones and pnpm's store of it (.nf3, .pnpm) included. */
function tracedPackages(modules: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const at = join(dir, name);
      if (name.startsWith(".")) {
        for (const inner of readdirSync(at)) visit(join(at, inner, "node_modules"));
        visit(join(at, "node_modules"));
        continue;
      }
      for (const pkg of name.startsWith("@") ? readdirSync(at).map((n) => join(at, n)) : [at]) {
        if (existsSync(join(pkg, "package.json"))) out.push(pkg);
        visit(join(pkg, "node_modules"));
      }
    }
  };
  visit(modules);
  return out;
}

/** The two environments' packages and what of the app each is (scripts/vite.ts `shippedPackages`, `serverBundle`). */
const BUNDLES: Record<string, string> = { client: "the page", server: "the server" };

/**
 * The packages of npm the built app at `app` ships: those its page's and
 * server's chunks inlined (its .output's records), and those in the
 * node_modules of its server as the pack holds it (`server`: its
 * .output's, the native modules of another system put in and those of no
 * use taken out, pack.ts), each once, with every part that carries it.
 * Their license files are read where pnpm installed them in the workspace
 * at `root`, as the tracer leaves some out, else where they are.
 */
export function npmNotices(app: string, root: string, server: string): Notice[] {
  const output = join(app, ".output");
  const installed = installedPackages(root);
  const found = new Map<string, { dir: string; parts: Set<string> }>();
  const add = (dir: string, part: string) => {
    const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string };
    // A folder of a package with a package.json of its own that names nothing (a dist/ marking its module type) is its package's.
    if (!name || !version) return;
    const key = `${name}@${version}`;
    const kept = found.get(key) ?? { dir: installed.get(key) ?? dir, parts: new Set<string>() };
    kept.parts.add(part);
    found.set(key, kept);
  };
  const records = join(output, "packages");
  if (!existsSync(records)) throw new Error(`${records} is not there: the app is built by its Vite config (scripts/vite.ts), which writes it`);
  for (const file of readdirSync(records)) {
    const part = BUNDLES[basename(file, ".json")];
    if (!part) continue;
    for (const dir of JSON.parse(readFileSync(join(records, file), "utf8")) as string[]) if (existsSync(join(dir, "package.json"))) add(dir, part);
  }
  for (const dir of tracedPackages(join(server, "node_modules"))) add(dir, "the server");
  const notices = [...found.values()].map(({ dir, parts }) => ({ ...packageNotice(dir, [...parts].sort().join(" and ")) }));
  return notices.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** Conda-forge GCC runtime packages that live in the combined `ctng-compilers-feedstock` repository rather than `<name>-feedstock`. */
const CTNG_FEEDSTOCK = new Set([
  "libstdcxx",
  "libstdcxx-ng",
  "libstdcxx-devel",
  "libgcc",
  "libgcc-ng",
  "libgcc-devel",
  "libgomp",
  "libquadmath",
  "libatomic",
  "libitm",
  "libasan",
  "liblsan",
  "libtsan",
  "libubsan",
  "libhwasan",
  "_openmp_mutex",
  "gcc",
  "gxx",
  "conda-gcc-specs",
  "binutils",
  "ld",
  "sysroot",
  "kernel-headers",
]);

/** Conda-forge sub-packages whose feedstock repository uses a different parent name. */
const FEEDSTOCK_PARENT: Record<string, string> = {
  libzlib: "zlib",
  "tbb-devel": "tbb",
  libcurl: "curl",
  libexpat: "expat",
  liblzma: "xz",
  "libcxx-devel": "libcxx",
  "libcxx-headers": "libcxx",
};

function condaFeedstockUrl(pkgName: string): string {
  const base = pkgName.replace(/_(impl_)?linux-64$|_osx-arm64$/, "");
  if (CTNG_FEEDSTOCK.has(base)) return "https://github.com/conda-forge/ctng-compilers-feedstock";
  return `https://github.com/conda-forge/${FEEDSTOCK_PARENT[base] ?? base}-feedstock`;
}

/**
 * The packages of conda's environment at `env` (the engine's toolchain, as
 * its lock installed it), by conda's record of each: its license, and the
 * license files the environment holds of it. When `shippedDir` is supplied
 * (the pruned runtime toolchain directory), only packages whose runtime
 * libraries or binaries actually survive pruning are included so notices
 * accurately reflect what ships.
 */
export function condaNotices(env: string, part: string, shippedDir?: string): Notice[] {
  const meta = join(env, "conda-meta");
  if (!existsSync(meta)) return [];
  const records = readdirSync(meta)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(meta, f), "utf8")) as { name: string; version: string; license?: string | null; url?: string; fn?: string; extracted_package_dir?: string; files?: string[] });
  const byName = new Map(records.map((r) => [r.name, r]));
  const shipped = shippedDir
    ? records.filter((r) =>
        (r.files ?? []).some((f) => /^(?:lib\/[^/]+\.(?:so(?:\.\d+)*|dylib)|bin\/.+)$/.test(f) && existsSync(join(shippedDir, f))),
      )
    : records;
  return shipped
    .map((r) => {
      const license = r.license || byName.get(r.name.replace(/-devel(_.*)?$/, ""))?.license || "";
      const installed = (r.files ?? [])
        .filter((f) => LICENSE_FILE.test(basename(f)) && /(^|\/)(share\/(licenses|doc)|licenses)\//.test(f) && existsSync(join(env, f)))
        .map((f) => ({ file: f, text: readText(join(env, f)) }));
      const base = r.name.replace(/_(impl_)?linux-64$|_osx-arm64$/, "");
      const gccAsks =
        base === "libgcc" || base === "libgcc-ng" || base === "libstdcxx" || base === "libstdcxx-ng"
          ? `GPL-3.0 with GCC Runtime Library Exception 3.1: upstream GCC ${r.version} source is published at https://ftp.gnu.org/gnu/gcc/gcc-${r.version}/gcc-${r.version}.tar.xz (conda-forge build recipe: https://github.com/conda-forge/ctng-compilers-feedstock).`
          : undefined;
      return {
        name: r.name,
        version: r.version,
        license,
        part,
        source: condaFeedstockUrl(r.name),
        ...(gccAsks ? { asks: gccAsks } : {}),
        texts: installed.length ? installed : condaLicenses(env, r),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The license files a conda package carries in its own `info/licenses`,
 * which an install leaves in the package cache and does not link into the
 * environment: where the record says it unpacked the package, or where
 * engine/setup.sh keeps its cache beside the environment (`.mamba/pkgs`,
 * the package's address under it), as a cache copied from another checkout
 * has it.
 */
function condaLicenses(env: string, r: { url?: string; fn?: string; extracted_package_dir?: string }): Notice["texts"] {
  const dist = r.fn?.replace(/\.(conda|tar\.bz2)$/, "");
  const fromUrl = r.url && dist ? join(dirname(env), ".mamba", "pkgs", ...r.url.replace(/^(\w+):\/\//, "$1/").split("/").slice(0, -1), dist) : undefined;
  const dir = [r.extracted_package_dir, fromUrl].find((d): d is string => !!d && existsSync(join(d, "info", "licenses")));
  if (!dir) return [];
  const root = join(dir, "info", "licenses");
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((f) => statSync(join(root, f)).isFile())
    .sort()
    .map((f) => ({ file: `info/licenses/${f.split(sep).join("/")}`, text: readText(join(root, f)) }));
}

/** The license files of a source archive (`.tar.gz`, `.tar.xz`), at its top or one folder down, read without unpacking the rest. */
function archiveLicenses(archive: string): Notice["texts"] {
  if (!existsSync(archive)) return [];
  const names = execFileSync("tar", ["-tf", archive], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\n")
    .filter((n) => {
      const parts = n.split("/").filter(Boolean);
      return parts.length >= 1 && parts.length <= 2 && LICENSE_FILE.test(parts.at(-1)!) && !n.endsWith("/");
    });
  return names.map((n) => ({ file: n.split("/").slice(1).join("/") || n, text: execFileSync("tar", ["-xOf", archive, n], { encoding: "utf8", maxBuffer: 1 << 26 }).replace(/\r\n/g, "\n").trim() }));
}

/** Where a pack's notices are made from: the checkout, what its setups installed, and the system the pack is for. */
export interface Sources {
  /** The checkout. */
  readonly root: string;
  /** What its setups installed for the pack's system: the checkout's .cache, or .cache/win-64. */
  readonly installs: string;
  readonly system: "linux-x64" | "darwin-arm64" | "win32-x64";
  /** The pack's folder as it is made, Node's license in it. */
  readonly pack: string;
  /** The pack's version or engine source hash, used to name `print-agpl-<version>.tar.gz`. */
  readonly version: string;
  /** Public Git repository URL hosting versioned copyleft source releases (defaults to `brand.json` `repo`). */
  readonly repo?: string;
}

const APP = join(import.meta.dirname, "..");

/** Public repository URL hosting versioned AGPL/GPL/LGPL source archives, read from `brand.json`. */
const defaultRepo = (): string | undefined => brandOf(APP).brand.repo;

/** Desktop release version for versioned GitHub release URLs (`v<version>`): an explicit semver, else the checkout's (pins.ts `desktopVersion`). */
const releaseVersionOf = (root: string, given?: string): string => (given && /^\d+\.\d+\.\d+$/.test(given) ? given : desktopVersion(root));

function releaseUrls(version: string, repo: string | undefined): { tag: string; download: string } | undefined {
  if (!repo) return undefined;
  const tag = `v${version.replace(/^v/, "")}`;
  return {
    tag: `${repo}/releases/tag/${tag}`,
    download: `${repo}/releases/download/${tag}`,
  };
}

const pin = (file: string, pattern: RegExp) => pattern.exec(readFileSync(file, "utf8"))?.[1] ?? "";
const texts = (...files: Array<string | [string, string]>): Notice["texts"] =>
  files.flatMap((f) => {
    const [path, file] = typeof f === "string" ? [f, basename(f)] : f;
    return existsSync(path) ? [{ file, text: readText(path) }] : [];
  });

/** The AGPL program's words for what it asks: the source of what is shipped, offered beside it. */
const AGPL_ASKS = (where: string) => `AGPL-3.0: whoever is given this program is offered its source, the exact version shipped (section 6), and where it is run for people over a network, so are they (section 13). ${where}`;

/** Non-npm third-party assets bundled directly into the `app` layer (fonts, agent icons, and model catalog). */
export function appAssetNotices(root: string): Notice[] {
  return [
    { name: "Space Grotesk", version: "", license: "OFL-1.1", part: "the page and published social cards (wordmark and card typeface)", source: "https://github.com/floriankarsten/space-grotesk", texts: texts(join(root, "src", "fonts", "space-grotesk-OFL.txt")) },
    { name: "Lobe Icons", version: "1.106.0", license: "MIT", part: "the page (the coding agents' marks, packages/agent/acp/marks.ts)", source: "https://github.com/lobehub/lobe-icons", texts: texts([join(root, "packages", "agent", "acp", "marks-LICENSE"), "LICENSE"]) },
    { name: "models.dev catalog", version: "", license: "MIT", part: "the server (model pricing and context metadata, packages/agent/models/catalog.json)", source: "https://github.com/anomalyco/models.dev", texts: [] },
  ];
}

/** The runtime pack's own things of others, beside the packages of npm, Python and the toolchain's: by the pins that name them. */
export function runtimeComponents(s: Sources): Notice[] {
  const { root, installs } = s;
  const nodeVersion = pinnedVersion(join(root, "apps", "product", "runtime", "node.pin"));
  const setup = join(root, "engine", "setup.sh");
  const manifold = pin(setup, /^MANIFOLD_VERSION=(\S+)$/m);
  const clipper = pin(setup, /^CLIPPER2_COMMIT=(\S+)$/m);
  // The libraries' sources, as the engine's setup kept them: Windows's cross-build takes the same ones as this machine's.
  const downloads = [join(installs, "engine", ".downloads"), join(root, ".cache", "engine", ".downloads")].find((dir) => existsSync(dir)) ?? "";
  const repo = s.repo ?? defaultRepo();
  const relVer = releaseVersionOf(root, s.version);
  const rel = releaseUrls(relVer, repo);
  const out: Notice[] = [
    { name: "Node.js", version: nodeVersion, license: "MIT", part: "the server's and the launcher's runtime", source: `https://github.com/nodejs/node/tree/v${nodeVersion}`, texts: texts([join(s.pack, "node", "LICENSE"), "LICENSE"]) },
    {
      name: "Manifold",
      version: manifold,
      license: "Apache-2.0",
      part: "the engine (with linear-time Decompose patch in engine/manifold/decompose.cmake)",
      source: `https://github.com/elalish/manifold/tree/v${manifold}`,
      texts: archiveLicenses(join(downloads, `manifold-${manifold}.tar.gz`)),
    },
    { name: "Clipper2", version: clipper.slice(0, 12), license: "BSL-1.0", part: "the engine", source: `https://github.com/AngusJohnson/Clipper2/tree/${clipper}`, texts: archiveLicenses(join(downloads, `clipper2-${clipper}.tar.gz`)) },
    ...appAssetNotices(root),
    {
      name: "print-agpl",
      version: relVer,
      license: "AGPL-3.0-only",
      part: "the engine (print's program, its code ported from OrcaSlicer)",
      source: rel ? `${rel.download}/print-agpl-${relVer}.tar.gz` : repo,
      asks: AGPL_ASKS(
        rel
          ? `Its corresponding source archive is published at ${rel.download}/print-agpl-${relVer}.tar.gz (release ${rel.tag}).`
          : repo
            ? `Its corresponding source archive is published at ${repo}/releases.`
            : "Its corresponding source archive is published with each release.",
      ),
      texts: texts(join(root, "agpl", "LICENSE")),
    },
  ];
  return out;
}

/** Non-empty license files carried inside a Python package's `.dist-info` folder (top-level or under `licenses/`). */
function distInfoLicenses(distInfo: string): Notice["texts"] {
  const out: Array<{ file: string; text: string }> = [];
  const visit = (dir: string, underLicenses: boolean) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (underLicenses || entry.name.toLowerCase() === "licenses") visit(path, true);
      } else if (entry.isFile() && (underLicenses || LICENSE_FILE.test(entry.name))) {
        const text = readText(path);
        if (!text) continue;
        const rel = path.slice(distInfo.length + 1).split(sep).join("/");
        out.push({ file: rel, text });
      }
    }
  };
  visit(distInfo, false);
  return out;
}

/** Parse RFC 822 headers at the top of a `.dist-info/METADATA` file, unfolding continuation lines. */
function readMetadata(file: string): Map<string, string[]> {
  const headers = new Map<string, string[]>();
  let lastKey: string | undefined;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line === "") break;
    if (/^\s/.test(line)) {
      if (lastKey) {
        const list = headers.get(lastKey);
        if (list?.length) list[list.length - 1] = `${list[list.length - 1]}\n${line.trim()}`;
      }
      continue;
    }
    const colon = line.indexOf(": ");
    if (colon < 0) continue;
    const key = line.slice(0, colon);
    const val = line.slice(colon + 2).trim();
    const list = headers.get(key) ?? [];
    list.push(val);
    headers.set(key, list);
    lastKey = key;
  }
  return headers;
}

/** Deduplicated bundled native shared libraries from `sboms/auditwheel.cdx.json` or a wheel's sibling `<pkg>.libs/` folder. */
function wheelNativeLibs(sitePackages: string, distInfo: string, selfName: string): string[] {
  const found = new Set<string>();
  const sbomPath = join(distInfo, "sboms", "auditwheel.cdx.json");
  if (existsSync(sbomPath)) {
    try {
      const sbom = JSON.parse(readFileSync(sbomPath, "utf8")) as { components?: Array<{ name?: string; version?: string }> };
      const norm = selfName.toLowerCase().replaceAll("-", "_");
      for (const c of sbom.components ?? []) {
        if (typeof c.name !== "string" || c.name.toLowerCase().replaceAll("-", "_") === norm) continue;
        found.add(c.version ? `${c.name} ${c.version}` : c.name);
      }
    } catch {
      // Ignore malformed SBOM.
    }
  }
  if (!found.size) {
    const libsDir = join(sitePackages, `${selfName.toLowerCase().replaceAll("-", "_")}.libs`);
    if (existsSync(libsDir)) {
      for (const f of readdirSync(libsDir)) {
        if (/\.(?:dll|so(?:\.\d+)*|dylib)$/i.test(f)) found.add(f);
      }
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

/** Explicit notices for copyleft native shared libraries vendored inside Python wheels (`<pkg>.libs/`). */
function bundledWheelCopyleft(sitePackages: string): Notice[] {
  const notices: Notice[] = [];
  const libsIn = (dirName: string) => {
    const dir = join(sitePackages, dirName);
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  const ocpLibs = libsIn("cadquery_ocp_novtk.libs");
  if (ocpLibs.some((f) => /^(?:lib)?raw/i.test(f))) {
    notices.push({
      name: "LibRaw",
      version: "",
      license: "LGPL-2.1-only",
      part: "build123d (bundled shared library in cadquery-ocp-novtk)",
      source: "https://github.com/LibRaw/LibRaw",
      asks: "LGPL-2.1: shipped as an unmodified dynamic shared library inside cadquery_ocp_novtk.libs/, replaceable by the user; upstream source at https://github.com/LibRaw/LibRaw.",
      texts: [],
    });
  }
  if (ocpLibs.some((f) => /^(?:lib)?freeimage/i.test(f))) {
    notices.push({
      name: "FreeImage",
      version: "",
      license: "GPL-3.0-only",
      part: "build123d (bundled shared library in cadquery-ocp-novtk)",
      source: "https://freeimage.sourceforge.io/",
      asks: "FreeImage is dual-licensed under GPL-2.0 / GPL-3.0 / FIPL-1.0; shipped as an unmodified shared library inside cadquery_ocp_novtk.libs/. Source at https://freeimage.sourceforge.io/.",
      texts: [],
    });
  }
  if (ocpLibs.some((f) => /^libgomp/i.test(f))) {
    notices.push({
      name: "libgomp (GCC OpenMP Runtime)",
      version: "",
      license: "GPL-3.0-only WITH GCC-exception-3.1",
      part: "build123d (bundled shared library in cadquery-ocp-novtk)",
      source: "https://gcc.gnu.org/",
      texts: [],
    });
  }
  const scipyLibs = libsIn("scipy.libs");
  if (scipyLibs.some((f) => /^libquadmath/i.test(f))) {
    notices.push({
      name: "libquadmath (GCC Quad-Precision Math Library)",
      version: "",
      license: "LGPL-2.1-or-later",
      part: "build123d (bundled shared library in scipy)",
      source: "https://gcc.gnu.org/",
      asks: "LGPL-2.1: shipped as an unmodified dynamic shared library inside scipy.libs/, replaceable by the user; upstream GCC source at https://gcc.gnu.org/.",
      texts: [],
    });
  }
  if (scipyLibs.some((f) => /^libgfortran/i.test(f))) {
    notices.push({
      name: "libgfortran (GCC Fortran Runtime)",
      version: "",
      license: "GPL-3.0-only WITH GCC-exception-3.1",
      part: "build123d (bundled shared library in scipy)",
      source: "https://gcc.gnu.org/",
      texts: [],
    });
  }
  return notices;
}

/** Installed Python wheels' `.dist-info` notices under `sitePackages`. */
function distInfoPackages(sitePackages: string, part: string): Notice[] {
  const packages: Notice[] = [];
  for (const entry of readdirSync(sitePackages, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
    const distInfo = join(sitePackages, entry.name);
    const metaFile = join(distInfo, "METADATA");
    if (!existsSync(metaFile)) continue;
    const headers = readMetadata(metaFile);
    const name = headers.get("Name")?.[0] ?? "";
    const version = headers.get("Version")?.[0] ?? "";
    if (!name) continue;
    const found = distInfoLicenses(distInfo);
    const expr = headers.get("License-Expression")?.[0] ?? "";
    const rawLic = headers.get("License")?.[0] ?? "";
    const shortLic = rawLic && rawLic !== "UNKNOWN" && !rawLic.includes("\n") && !/^copyright\b/i.test(rawLic) && rawLic.length <= 80 ? rawLic : "";
    const classifier = (headers.get("Classifier") ?? []).find((c) => c.startsWith("License :: "))?.split(" :: ").at(-1) ?? "";
    const license = expr || shortLic || classifier || spdxOf(found);
    const projectUrl = (headers.get("Project-URL") ?? [])
      .map((u) => u.split(/,\s*/))
      .find(([label, url]) => /^(source|repository|homepage|code|github)/i.test(label ?? "") && /^https?:\/\//i.test(url ?? ""))?.[1];
    const home = headers.get("Home-page")?.[0];
    const source = projectUrl ?? (home && /^https?:\/\//i.test(home) ? home : `https://pypi.org/project/${name}/${version}/`);
    const nativeLibs = wheelNativeLibs(sitePackages, distInfo, name);
    packages.push({
      name,
      version,
      license,
      part,
      source,
      ...(nativeLibs.length ? { asks: `Bundled native libraries: ${nativeLibs.join(", ")}.` } : {}),
      texts: found,
    });
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/**
 * The notices of the Python `build123d` runtime in `installs/build123d`:
 * CPython, Open CASCADE Technology (carried by `cadquery-ocp-novtk`),
 * Liberation Fonts, and every installed wheel's `.dist-info` metadata.
 */
export function pythonNotices(root: string, installs: string, system: "linux-x64" | "darwin-arm64" | "win32-x64", repo = defaultRepo()): Notice[] {
  const pyVersion = pinnedVersion(join(root, "build123d", "python.pin"));
  const pyMajorMinor = pyVersion.split(".").slice(0, 2).join(".");
  const occt = pin(join(root, "build123d", "requirements.lock"), /^cadquery-ocp-novtk==(\d+\.\d+\.\d+)/m);
  const fontsVersion = pin(join(root, "build123d", "fonts.pin"), /liberation-fonts-ttf-([\d.]+)\.tar/);
  const occtUpstream = `https://github.com/Open-Cascade-SAS/OCCT/tree/V${occt.replaceAll(".", "_")}`;
  const rel = releaseUrls(releaseVersionOf(root), repo);
  const cpythonLic =
    system === "win32-x64"
      ? join(installs, "build123d", "python", "Lib", "LICENSE.txt")
      : join(installs, "build123d", "python", "lib", `python${pyMajorMinor}`, "LICENSE.txt");
  const out: Notice[] = [
    {
      name: "CPython",
      version: pyVersion,
      license: "PSF-2.0",
      part: "build123d's Python runtime (via python-build-standalone)",
      source: `https://github.com/python/cpython/tree/v${pyVersion}`,
      asks: "Packaged from python-build-standalone (https://github.com/astral-sh/python-build-standalone), which includes standard CPython dependency libraries (OpenSSL, SQLite, libffi, zlib, bzip2, xz, expat, mpdecimal, Tcl/Tk, ncurses/libedit).",
      texts: texts([cpythonLic, "LICENSE.txt"]),
    },
    {
      name: "Open CASCADE Technology",
      version: occt,
      license: "LGPL-2.1-only WITH OCCT-exception-1.0",
      part: "build123d (carried by cadquery-ocp-novtk)",
      // Mirrored in the versioned release on brand.json's repo by sources.ts (build123d/occt.pin).
      source: rel ? `${rel.download}/occt-${occt}.tar.gz` : occtUpstream,
      asks: `LGPL-2.1: whoever is given its libraries is offered their source, the exact version shipped (section 4). They are shipped as shared libraries inside cadquery-ocp-novtk, which a person may replace with a version of theirs built from that source (section 6), and this license lets a person take the app apart as far as debugging such a change needs.${rel ? ` Release: ${rel.tag}.` : ""} Upstream: ${occtUpstream}.`,
      texts: [],
    },
    {
      name: "Liberation Fonts",
      version: fontsVersion,
      license: "OFL-1.1",
      part: "the fonts of a part's text",
      source: "https://github.com/liberationfonts/liberation-fonts",
      texts: texts(join(installs, "build123d", "fonts", "LICENSE"), join(installs, "build123d", "fonts", "AUTHORS")),
    },
  ];
  const sitePackages =
    system === "win32-x64"
      ? join(installs, "build123d", "python", "Lib", "site-packages")
      : join(installs, "build123d", "python", "lib", `python${pyMajorMinor}`, "site-packages");
  if (!existsSync(sitePackages)) return withTexts(out);
  return withTexts([...out, ...distInfoPackages(sitePackages, "build123d's Python packages"), ...bundledWheelCopyleft(sitePackages)]);
}

/**
 * The notices of the optional isolated FEA runtime in `installs/fea`:
 * CPython, Netgen, NGSolve, Open CASCADE Technology (carried by `netgen-occt`),
 * every installed wheel's `.dist-info` metadata, and bundled GCC Fortran runtime libraries.
 */
export function feaNotices(root: string, installs: string, system: "linux-x64" | "darwin-arm64" | "win32-x64", repo = defaultRepo()): Notice[] {
  const pyVersion = pinnedVersion(join(root, "build123d", "python.pin"));
  const pyMajorMinor = pyVersion.split(".").slice(0, 2).join(".");
  const lockFile = join(root, "build123d", "fea", "requirements.lock");
  const netgen = pin(lockFile, /^netgen-mesher==(\d+\.\d+\.\d+)/m);
  const ngsolve = pin(lockFile, /^ngsolve==(\d+\.\d+\.\d+)/m);
  const occt = pin(lockFile, /^netgen-occt==(\d+\.\d+\.\d+)/m);
  const rel = releaseUrls(releaseVersionOf(root), repo);
  const cpythonLic =
    system === "win32-x64"
      ? join(installs, "fea", "python", "Lib", "LICENSE.txt")
      : join(installs, "fea", "python", "lib", `python${pyMajorMinor}`, "LICENSE.txt");
  const lgplAsks = (pkg: string, upstream: string) =>
    `LGPL-2.1: whoever is given its libraries is offered their source, the exact version shipped (section 4). They are shipped as shared libraries inside ${pkg}, which a person may replace with a version of theirs built from that source (section 6), and this license lets a person take the app apart as far as debugging such a change needs.${rel ? ` Release: ${rel.tag}.` : ""} Upstream: ${upstream}.`;
  const netgenUpstream = `https://github.com/NGSolve/netgen/tree/v${netgen}`;
  const ngsolveUpstream = `https://github.com/NGSolve/ngsolve/tree/v${ngsolve}`;
  const occtUpstream = `https://github.com/Open-Cascade-SAS/OCCT/tree/V${occt.replaceAll(".", "_")}`;
  const out: Notice[] = [
    {
      name: "CPython",
      version: pyVersion,
      license: "PSF-2.0",
      part: "the optional FEA Python runtime (via python-build-standalone)",
      source: `https://github.com/python/cpython/tree/v${pyVersion}`,
      asks: "Packaged from python-build-standalone (https://github.com/astral-sh/python-build-standalone), which includes standard CPython dependency libraries (OpenSSL, SQLite, libffi, zlib, bzip2, xz, expat, mpdecimal, Tcl/Tk, ncurses/libedit).",
      texts: texts([cpythonLic, "LICENSE.txt"]),
    },
    {
      name: "Netgen",
      version: netgen,
      license: "LGPL-2.1-only",
      part: "the optional FEA runtime (carried by netgen-mesher)",
      source: rel ? `${rel.download}/netgen-${netgen}.tar.gz` : netgenUpstream,
      asks: lgplAsks("netgen-mesher", netgenUpstream),
      texts: [],
    },
    {
      name: "NGSolve",
      version: ngsolve,
      license: "LGPL-2.1-only",
      part: "the optional FEA runtime (carried by ngsolve)",
      source: rel ? `${rel.download}/ngsolve-${ngsolve}.tar.gz` : ngsolveUpstream,
      asks: lgplAsks("ngsolve", ngsolveUpstream),
      texts: [],
    },
    {
      name: "Open CASCADE Technology",
      version: occt,
      license: "LGPL-2.1-only WITH OCCT-exception-1.0",
      part: "the optional FEA runtime (carried by netgen-occt)",
      source: rel ? `${rel.download}/occt-${occt}.tar.gz` : occtUpstream,
      asks: lgplAsks("netgen-occt", occtUpstream),
      texts: [],
    },
  ];
  const sitePackages =
    system === "win32-x64"
      ? join(installs, "fea", "python", "Lib", "site-packages")
      : join(installs, "fea", "python", "lib", `python${pyMajorMinor}`, "site-packages");
  if (!existsSync(sitePackages)) return withTexts(out);
  const extra: Notice[] = [];
  const blasDir = join(sitePackages, "ngsolve_openblas");
  if (existsSync(blasDir) && readdirSync(blasDir).some((f) => /^libgfortran/i.test(f))) {
    extra.push({
      name: "libgfortran (GCC Fortran Runtime)",
      version: "",
      license: "GPL-3.0-only WITH GCC-exception-3.1",
      part: "the optional FEA runtime (bundled shared library in ngsolve-openblas)",
      source: "https://gcc.gnu.org/",
      texts: [],
    });
  }
  return withTexts([...out, ...distInfoPackages(sitePackages, "the optional FEA Python packages"), ...extra]);
}

/** The licenses of the libraries Windows's toolchain is built of (engine/win-64.lock), each from its source; conda's record says the others' on Linux and a Mac. */
const WINDOWS_LIBRARIES: Record<string, string> = {
  "llvm-mingw": "Apache-2.0 WITH LLVM-exception AND ZPL-2.1",
  zlib: "Zlib",
  libpng: "libpng-2.0",
  "libjpeg-turbo": "IJG AND BSD-3-Clause AND Zlib",
  onetbb: "Apache-2.0",
  rapidjson: "MIT",
};

/**
 * Windows's toolchain, by its lock: each library's version, license and
 * source, and its license files: those it installed, else those of its
 * source as the setup kept it (`<name>-<file>` in the engine's .downloads,
 * engine/setup.sh `pinned_source`), llvm-mingw's from where it is unpacked
 * beside the install (cross/) plus SPDX's ZPL-2.1 text for mingw-w64 winpthreads.
 */
export function windowsLibraries(root: string, installs: string): Notice[] {
  const zplText = join(root, "packages", "desktop", "licenses", "spdx", "ZPL-2.1.txt");
  return readFileSync(join(root, "engine", "win-64.lock"), "utf8")
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(" "))
    .map(([name, version, url]) => {
      const own =
        name === "llvm-mingw"
          ? texts([join(installs, "cross", "LICENSE.TXT"), "LICENSE.TXT"], [zplText, "ZPL-2.1 (mingw-w64 / winpthreads)"])
          : licenseFiles(join(installs, "engine", "toolchain", "share", "licenses", name!));
      const source = /\.tar\.(gz|xz)$/.test(url!) ? archiveLicenses(join(installs, "engine", ".downloads", `${name}-${basename(url!)}`)) : [];
      return { name: name!, version: version!, license: WINDOWS_LIBRARIES[name!] ?? "", part: "the engine's toolchain", source: url, texts: own.length ? own : source };
    });
}

/** OrcaSlicer notice (plus platform-bundled copyleft slicer dependencies) for the release installed by `scripts/orcaslicer/setup.sh`. */
export function printComponents(s: Sources): Notice[] {
  const version = readFileSync(join(s.root, "scripts", "orcaslicer", ".orcaslicer-version"), "utf8").trim();
  const upstream = `https://github.com/OrcaSlicer/OrcaSlicer/tree/v${version}`;
  const relVer = releaseVersionOf(s.root, s.version);
  const rel = releaseUrls(relVer, s.repo ?? defaultRepo());
  const helperSource = rel ? `, published in ${rel.download}/print-agpl-${relVer}.tar.gz` : "";
  const platformNotes =
    s.system === "win32-x64"
      ? `plus a small launcher program that starts its command line (orca-slicer-cli.c${helperSource}) and OrcaSlicer's bundled runtime DLLs including GMP (LGPL-3.0 / GPL-2.0, https://gmplib.org/) and MPFR (LGPL-3.0, https://www.mpfr.org/)`
      : s.system === "linux-x64"
        ? `with debug symbols stripped, plus empty stub libraries in place of unused GUI/media dependencies (orcaslicer/stubs/${helperSource})`
        : "with debug symbols stripped and macOS binaries thinned to arm64 and re-signed (scripts/slim-installs.sh)";
  const out: Notice[] = [
    {
      name: "OrcaSlicer",
      version,
      license: "AGPL-3.0-only",
      part: "the slicer",
      source: rel ? `${rel.download}/orcaslicer-${version}.tar.gz` : upstream,
      asks: AGPL_ASKS(`What is shipped is OrcaSlicer's own release v${version}, trimmed to its CLI binary, libraries, printer profiles (Bambu Lab, Prusa, Voron, Creality, Anycubic, and Elegoo), filament library, and measured purge volumes, ${platformNotes}:${rel ? ` mirrored at ${rel.tag};` : ""} upstream: ${upstream}.`),
      texts: texts([join(s.root, "agpl", "LICENSE"), "LICENSE.txt"]),
    },
  ];
  if (s.system === "linux-x64") {
    out.push({
      name: "libmspack",
      version: "",
      license: "LGPL-2.1-only",
      part: "the slicer (bundled shared library from OrcaSlicer's Linux AppImage)",
      source: "https://www.cabextract.org.uk/libmspack/",
      asks: "LGPL-2.1: shipped as an unmodified dynamic shared library inside orcaslicer/lib/orca-runtime/, replaceable by the user; upstream source at https://www.cabextract.org.uk/libmspack/.",
      texts: [],
    });
  }
  return out;
}

/** A license's SPDX id read from its text's first lines. */
function spdxOf(found: Notice["texts"]): string {
  const head = found.map((t) => t.text.slice(0, 600)).join("\n");
  if (/Apache License\s+Version 2\.0/i.test(head)) return "Apache-2.0";
  if (/Redistributions of source code/i.test(head)) return /Neither the name/i.test(found.map((t) => t.text).join("\n")) ? "BSD-3-Clause" : "BSD-2-Clause";
  if (/Permission is hereby granted, free of charge/i.test(head)) return "MIT";
  return found.length ? "see its text" : "";
}

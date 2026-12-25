import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NoticesMissing } from "@platform/desktop/notices.ts";
import { brandOf } from "@platform/shared/brand.ts";
import { feaNotices } from "./feaNotices.ts";
import { appAssetNotices, condaNotices, npmNotices, printComponents, pythonNotices, runtimeComponents, windowsLibraries } from "./notices.ts";

const REPO = brandOf(join(import.meta.dirname, "..")).brand.repo!;

/**
 * The notices of the packages of npm a pack ships (notices.ts `npmNotices`),
 * read from a built app as the build leaves it: the packages its chunks
 * inlined (`.output/packages/<environment>.json`, scripts/vite.ts) and those
 * in the server's node_modules, each one's license files read where pnpm
 * installed it in the workspace.
 */
const scratch = mkdtempSync(join(tmpdir(), "cad-notices-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A workspace with an app built: `page` inlined in the page's chunks, `traced` copied by the tracer (its package.json alone, as the tracer leaves some). */
function workspace(name: string, traced: { license?: string; file?: boolean }) {
  const root = join(scratch, name);
  const installed = (pkg: string, files: Record<string, string>) => {
    const dir = join(root, "node_modules", ".pnpm", `${pkg}@1.0.0`, "node_modules", pkg);
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    return dir;
  };
  const page = installed("page-lib", { "package.json": JSON.stringify({ name: "page-lib", version: "1.0.0", license: "MIT" }), LICENSE: "MIT License\n\nCopyright (c) the page-lib authors" });
  const manifest = JSON.stringify({ name: "server-lib", version: "1.0.0", ...(traced.license ? { license: traced.license } : {}) });
  installed("server-lib", { "package.json": manifest, ...(traced.file ? { "LICENSE.md": "ISC License" } : {}) });
  const app = join(root, "apps", "app");
  mkdirSync(join(app, ".output", "packages"), { recursive: true });
  writeFileSync(join(app, ".output", "packages", "client.json"), JSON.stringify([page]));
  writeFileSync(join(app, ".output", "packages", "server.json"), JSON.stringify([]));
  const copied = join(app, ".output", "server", "node_modules", "server-lib");
  mkdirSync(copied, { recursive: true });
  writeFileSync(join(copied, "package.json"), manifest);
  return { root, app };
}

describe("the notices of the packages a pack ships", () => {
  it("name each package the page or the server carries, once, with its license and its license file's words, read where pnpm installed it", () => {
    const { root, app } = workspace("whole", { license: "ISC", file: true });
    const notices = npmNotices(app, root, join(app, ".output", "server"));
    expect(notices.map((n) => [n.name, n.version, n.license, n.part])).toEqual([
      ["page-lib", "1.0.0", "MIT", "the page"],
      ["server-lib", "1.0.0", "ISC", "the server"],
    ]);
    expect(notices[0]!.texts).toEqual([{ file: "LICENSE", text: "MIT License\n\nCopyright (c) the page-lib authors" }]);
    expect(notices[1]!.texts).toEqual([{ file: "LICENSE.md", text: "ISC License" }]);
  });

  it("points print-agpl and OrcaSlicer notices at versioned GitHub Releases on repo without print-agpl-latest", () => {
    const root = join(scratch, "components-root");
    const pack = join(scratch, "components-pack");
    mkdirSync(join(root, "apps", "product", "runtime"), { recursive: true });
    mkdirSync(join(root, "engine"), { recursive: true });
    mkdirSync(join(root, "agpl"), { recursive: true });
    mkdirSync(join(root, "scripts", "orcaslicer"), { recursive: true });
    mkdirSync(join(root, "src", "fonts"), { recursive: true });
    mkdirSync(join(root, "packages", "agent", "acp"), { recursive: true });
    mkdirSync(join(pack, "node"), { recursive: true });
    writeFileSync(join(root, "apps", "product", "runtime", "node.pin"), "version 22.14.0\n");
    writeFileSync(join(root, "engine", "setup.sh"), "MANIFOLD_VERSION=3.5.4\nCLIPPER2_COMMIT=abcdef0123456789\n");
    writeFileSync(join(root, "scripts", "orcaslicer", ".orcaslicer-version"), "2.4.2\n");
    writeFileSync(join(root, "agpl", "LICENSE"), "AGPL-3.0\n");
    writeFileSync(join(root, "src", "fonts", "space-grotesk-OFL.txt"), "OFL\n");
    writeFileSync(join(root, "packages", "agent", "acp", "marks-LICENSE"), "MIT\n");
    writeFileSync(join(pack, "node", "LICENSE"), "MIT\n");

    const tag = `${REPO}/releases/tag/v0.0.16`;
    const dl = `${REPO}/releases/download/v0.0.16`;
    const win = runtimeComponents({ root, installs: join(root, ".cache"), system: "win32-x64", pack, version: "0.0.16" });
    const agpl = win.find((n) => n.name === "print-agpl")!;
    expect(agpl.source).toBe(`${dl}/print-agpl-0.0.16.tar.gz`);
    expect(agpl.asks).not.toMatch(/not yet published|print-agpl-latest/i);
    expect(agpl.asks).toContain(`${dl}/print-agpl-0.0.16.tar.gz`);
    expect(agpl.asks).toContain(tag);

    const winOrca = printComponents({ root, installs: join(root, ".cache"), system: "win32-x64", pack, version: "0.0.16" })[0]!;
    expect(winOrca.source).toBe(`${dl}/orcaslicer-2.4.2.tar.gz`);
    expect(winOrca.asks).toContain(`${dl}/print-agpl-0.0.16.tar.gz`);
    expect(winOrca.asks).toContain(tag);
    expect(winOrca.asks).not.toContain("print-agpl-latest");

    const linuxOrca = printComponents({ root, installs: join(root, ".cache"), system: "linux-x64", pack, version: "0.0.16" })[0]!;
    expect(linuxOrca.source).toBe(`${dl}/orcaslicer-2.4.2.tar.gz`);
    expect(linuxOrca.asks).toContain("orcaslicer/stubs/");
    expect(linuxOrca.asks).toContain(`${dl}/print-agpl-0.0.16.tar.gz`);

    const custom = runtimeComponents({ root, installs: join(root, ".cache"), system: "linux-x64", pack, version: "0.0.16", repo: "https://github.com/example/sources" });
    expect(custom.find((n) => n.name === "print-agpl")!.source).toBe("https://github.com/example/sources/releases/download/v0.0.16/print-agpl-0.0.16.tar.gz");

    const assets = appAssetNotices(root);
    expect(assets.map((n) => n.name)).toEqual(["Space Grotesk", "Lobe Icons", "models.dev catalog"]);
  });
});

describe("the notices of the engine's toolchain", () => {
  it("carry the license files of each conda package its install left in the setup's package cache, prune unshipped build tools, and carry Windows source licenses", () => {
    const cache = join(scratch, "conda", "engine");
    const pkgs = join(cache, ".mamba", "pkgs", "https", "conda.anaconda.org", "conda-forge", "linux-64");
    const addPkg = (dirName: string, record: Record<string, unknown>, licenses: Record<string, string>) => {
      const unpacked = join(pkgs, dirName);
      mkdirSync(join(unpacked, "info", "licenses"), { recursive: true });
      for (const [rel, text] of Object.entries(licenses)) writeFileSync(join(unpacked, "info", "licenses", rel), text);
      mkdirSync(join(cache, "toolchain", "conda-meta"), { recursive: true });
      writeFileSync(join(cache, "toolchain", "conda-meta", `${dirName}.json`), JSON.stringify({ ...record, extracted_package_dir: `/another/checkout/.cache/engine/.mamba/pkgs/https/conda.anaconda.org/conda-forge/linux-64/${dirName}` }));
    };
    addPkg(
      "zstd-1.5.7-h0_7",
      { name: "zstd", version: "1.5.7", license: "BSD-3-Clause", fn: "zstd-1.5.7-h0_7.conda", url: "https://conda.anaconda.org/conda-forge/linux-64/zstd-1.5.7-h0_7.conda", files: ["lib/libzstd.so"] },
      { LICENSE: "BSD License\r\n\r\nFor Zstandard software" },
    );
    addPkg(
      "cmake-3.30.0-h0_0",
      { name: "cmake", version: "3.30.0", license: "BSD-3-Clause", fn: "cmake-3.30.0-h0_0.conda", url: "https://conda.anaconda.org/conda-forge/linux-64/cmake-3.30.0-h0_0.conda", files: ["bin/cmake"] },
      { Copyright: "CMake BSD" },
    );
    addPkg(
      "libgcc-14.2.0-h0_0",
      { name: "libgcc", version: "14.2.0", license: "GPL-3.0-only WITH GCC-exception-3.1", fn: "libgcc-14.2.0-h0_0.conda", url: "https://conda.anaconda.org/conda-forge/linux-64/libgcc-14.2.0-h0_0.conda", files: ["lib/libgcc_s.so.1"] },
      { COPYING3: "GPL-3.0", "COPYING.RUNTIME": "GCC Runtime Library Exception" },
    );

    const shipped = join(scratch, "conda-shipped");
    mkdirSync(join(shipped, "lib"), { recursive: true });
    writeFileSync(join(shipped, "lib", "libzstd.so"), "");
    writeFileSync(join(shipped, "lib", "libgcc_s.so.1"), "");

    const pruned = condaNotices(join(cache, "toolchain"), "the engine's toolchain", shipped);
    expect(pruned.map((n) => n.name)).toEqual(["libgcc", "zstd"]);
    expect(pruned.find((n) => n.name === "zstd")!.texts).toEqual([{ file: "info/licenses/LICENSE", text: "BSD License\n\nFor Zstandard software" }]);
    const gcc = pruned.find((n) => n.name === "libgcc")!;
    expect(gcc.source).toBe("https://github.com/conda-forge/ctng-compilers-feedstock");
    expect(gcc.asks).toContain("GCC Runtime Library Exception");
    expect(gcc.texts.map((t) => t.file)).toContain("info/licenses/COPYING.RUNTIME");

    const root = join(scratch, "windows");
    const installs = join(root, ".cache", "win-64");
    mkdirSync(join(root, "engine"), { recursive: true });
    writeFileSync(join(root, "engine", "win-64.lock"), "# the lock\nzlib 1.3.2 https://example.org/zlib-1.3.2.tar.gz 00\n");
    const source = join(root, "source");
    mkdirSync(join(source, "zlib-1.3.2", "src"), { recursive: true });
    writeFileSync(join(source, "zlib-1.3.2", "LICENSE"), "zlib License");
    writeFileSync(join(source, "zlib-1.3.2", "src", "zlib.c"), "");
    mkdirSync(join(installs, "engine", ".downloads"), { recursive: true });
    execFileSync("tar", ["-czf", join(installs, "engine", ".downloads", "zlib-zlib-1.3.2.tar.gz"), "-C", source, "zlib-1.3.2"]);
    expect(windowsLibraries(root, installs).map((n) => [n.name, n.license, n.texts])).toEqual([["zlib", "Zlib", [{ file: "LICENSE", text: "zlib License" }]]]);
  });
});

describe("the notices of build123d's Python runtime", () => {
  it("read CPython, OCCT (mirrored on repo at the release's version), Liberation Fonts, and installed .dist-info metadata and license files, failing when a wheel has no license text", () => {
    const root = join(scratch, "py-root");
    const installs = join(root, ".cache");
    mkdirSync(join(root, "build123d"), { recursive: true });
    mkdirSync(join(root, "apps", "product", "desktop"), { recursive: true });
    writeFileSync(join(root, "apps", "product", "desktop", "package.json"), JSON.stringify({ version: "0.1.7" }));
    writeFileSync(join(root, "build123d", "python.pin"), "version 3.13.11\n");
    writeFileSync(join(root, "build123d", "requirements.lock"), "cadquery-ocp-novtk==8.0.1.1.0\n");
    writeFileSync(join(root, "build123d", "fonts.pin"), "https://example.org/liberation-fonts-ttf-2.1.5.tar.gz\n");
    mkdirSync(join(installs, "build123d", "fonts"), { recursive: true });
    writeFileSync(join(installs, "build123d", "fonts", "LICENSE"), "OFL-1.1 text");
    writeFileSync(join(installs, "build123d", "fonts", "AUTHORS"), "Liberation Authors");

    const site = join(installs, "build123d", "python", "lib", "python3.13", "site-packages");
    const wheel = (dirName: string, meta: string, files: Record<string, string> = {}) => {
      const d = join(site, dirName);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "METADATA"), meta);
      for (const [rel, text] of Object.entries(files)) {
        const at = join(d, rel);
        mkdirSync(join(at, ".."), { recursive: true });
        writeFileSync(at, text);
      }
    };
    wheel("alpha-1.2.0.dist-info", "Name: alpha\nVersion: 1.2.0\nLicense-Expression: Apache-2.0\nProject-URL: Source, https://example.org/alpha\n\nBody\n", { "licenses/LICENSE": "Apache 2.0 text", "licenses/empty.txt": "" });
    wheel("beta-0.4.0.dist-info", "Name: beta\nVersion: 0.4.0\nLicense: MIT\nHome-page: https://example.org/beta\n\n");
    wheel("gamma-2.0.0.dist-info", "Name: gamma\nVersion: 2.0.0\nClassifier: License :: OSI Approved :: BSD License\n\n", { "LICENSE.txt": "BSD text" });

    const notices = pythonNotices(root, installs, "linux-x64");
    expect(notices.map((n) => [n.name, n.version, n.license, n.source])).toEqual([
      ["CPython", "3.13.11", "PSF-2.0", "https://github.com/python/cpython/tree/v3.13.11"],
      ["Open CASCADE Technology", "8.0.1", "LGPL-2.1-only WITH OCCT-exception-1.0", `${REPO}/releases/download/v0.1.7/occt-8.0.1.tar.gz`],
      ["Liberation Fonts", "2.1.5", "OFL-1.1", "https://github.com/liberationfonts/liberation-fonts"],
      ["alpha", "1.2.0", "Apache-2.0", "https://example.org/alpha"],
      ["beta", "0.4.0", "MIT", "https://example.org/beta"],
      ["gamma", "2.0.0", "BSD License", "https://pypi.org/project/gamma/2.0.0/"],
    ]);
    expect(notices.find((n) => n.name === "alpha")!.texts).toEqual([{ file: "licenses/LICENSE", text: "Apache 2.0 text" }]);
    expect(notices.find((n) => n.name === "beta")!.texts.map((t) => t.file)).toEqual(["MIT, SPDX's text (it ships none of its own)"]);
    expect(notices.find((n) => n.name === "gamma")!.texts).toEqual([{ file: "LICENSE.txt", text: "BSD text" }]);

    const occt = notices.find((n) => n.name === "Open CASCADE Technology")!;
    expect(occt.asks).toContain(`${REPO}/releases/tag/v0.1.7`);
    expect(occt.asks).toContain("https://github.com/Open-Cascade-SAS/OCCT/tree/V8_0_1");

    wheel("unlicensed-1.0.0.dist-info", "Name: unlicensed\nVersion: 1.0.0\nLicense: LicenseRef-Unknown\n\n");
    expect(() => pythonNotices(root, installs, "linux-x64")).toThrow(NoticesMissing);
    expect(() => pythonNotices(root, installs, "linux-x64")).toThrow("unlicensed@1.0.0 (LicenseRef-Unknown)");
  });

  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const installed = existsSync(join(repoRoot, ".cache", "build123d", ".installed"));
  it.runIf(installed)("cover every wheel installed in .cache/build123d with license text", () => {
    const sys = process.platform === "win32" ? "win32-x64" : (`${process.platform}-${process.arch}` as "linux-x64" | "darwin-arm64");
    const notices = pythonNotices(repoRoot, join(repoRoot, ".cache"), sys);
    const names = new Set(notices.map((n) => n.name));
    for (const expected of ["CPython", "Open CASCADE Technology", "Liberation Fonts", "build123d", "bd_warehouse", "pypdfium2"]) expect(names).toContain(expected);
    expect(notices.every((n) => n.texts.length > 0 && n.texts.every((t) => t.text.length > 0))).toBe(true);
    expect(notices.find((n) => n.name === "Open CASCADE Technology")!.asks).toMatch(/LGPL-2\.1/);
  });
});

describe("the notices of the optional FEA packages", () => {
  it("cover Netgen, NGSolve, shared OCCT, SuiteSparse/METIS, installed FEA wheels, and bundled GCC runtimes", () => {
    const root = join(scratch, "fea-root");
    const installs = join(root, ".cache");
    mkdirSync(join(root, "build123d", "fea"), { recursive: true });
    mkdirSync(join(root, "apps", "product", "desktop"), { recursive: true });
    writeFileSync(join(root, "apps", "product", "desktop", "package.json"), JSON.stringify({ version: "2026.12.9" }));
    writeFileSync(
      join(root, "build123d", "fea", "requirements.lock"),
      "netgen-mesher==6.2.2608.post129.dev0\nnetgen-occt==8.0.1\nngsolve==6.2.2608.post471.dev0\n",
    );
    writeFileSync(
      join(root, "build123d", "fea", "sources.pin"),
      [
        "netgen https://github.com/NGSolve/netgen/archive/cf0b2238086bdfe37826b8d22279f1af03968dd0.tar.gz 34e63e9b000a2e6e5e5faa1ea53aed0f4232ed246d5f2a9ef39850f04349deb8",
        "ngsolve https://github.com/NGSolve/ngsolve/archive/4861194badb7fe49ccf0fca72544450462be5984.tar.gz 8690d9a0c14b3f5b2a318b115a22d9ac5745ced412e2f17ad7d4c02e49c47c66",
        "suitesparse https://github.com/jlblancoc/suitesparse-metis-for-windows/archive/1618fd16ea34be287c0fbc32789ca280012a9280.tar.gz 63b85f648c637587529335586eb3e1966c39717b52a20b180d1c4dac36b7ae0d",
      ].join("\n") + "\n",
    );
    const site = join(installs, "fea", "site-packages");
    mkdirSync(join(site, "ngsolve_openblas-0.3.33.dist-info"), { recursive: true });
    writeFileSync(
      join(site, "ngsolve_openblas-0.3.33.dist-info", "METADATA"),
      "Name: ngsolve_openblas\nVersion: 0.3.33\nLicense-Expression: BSD-3-Clause\n\n",
    );
    mkdirSync(join(site, "ngsolve_openblas"), { recursive: true });
    writeFileSync(join(site, "ngsolve_openblas", "libgfortran.so.5.0.0"), "");
    writeFileSync(join(site, "ngsolve_openblas", "libquadmath.so.0"), "");

    const notices = feaNotices(root, installs);
    expect(notices.map((n) => [n.name, n.version, n.license])).toEqual([
      ["Netgen", "6.2.2608.post129.dev0", "LGPL-2.1-only"],
      ["NGSolve", "6.2.2608.post471.dev0", "LGPL-2.1-only"],
      ["Open CASCADE Technology", "8.0.1", "LGPL-2.1-only WITH OCCT-exception-1.0"],
      ["UMFPACK (SuiteSparse)", "1618fd16ea34", "GPL-2.0-or-later"],
      ["CHOLMOD (SuiteSparse)", "1618fd16ea34", "LGPL-2.1-or-later AND GPL-2.0-or-later"],
      ["METIS", "1618fd16ea34", "Apache-2.0"],
      ["ngsolve_openblas", "0.3.33", "BSD-3-Clause"],
      ["libgfortran (GCC Fortran Runtime)", "", "GPL-3.0-only WITH GCC-exception-3.1"],
      ["libquadmath (GCC Quad-Precision Math Library)", "", "LGPL-2.1-or-later"],
    ]);
    expect(notices.find((n) => n.name === "Netgen")!.source).toBe(`${REPO}/releases/download/v2026.12.9/netgen-6.2.2608.post129.dev0.tar.gz`);
    expect(notices.find((n) => n.name === "NGSolve")!.source).toBe(`${REPO}/releases/download/v2026.12.9/ngsolve-6.2.2608.post471.dev0.tar.gz`);
    expect(notices.find((n) => n.name === "Open CASCADE Technology")!.source).toBe(`${REPO}/releases/download/v2026.12.9/occt-8.0.1.tar.gz`);
    expect(notices.find((n) => n.name === "UMFPACK (SuiteSparse)")!.source).toBe(`${REPO}/releases/download/v2026.12.9/suitesparse-1618fd16ea34.tar.gz`);
    expect(notices.every((n) => n.texts.length > 0)).toBe(true);
  });

  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const feaInstalled = existsSync(join(repoRoot, ".cache", "fea", ".installed")) && existsSync(join(repoRoot, ".cache", "fea", "site-packages"));
  it.runIf(feaInstalled)("cover every wheel installed in .cache/fea with license text", () => {
    const notices = feaNotices(repoRoot, join(repoRoot, ".cache"));
    const names = new Set(notices.map((n) => n.name));
    for (const expected of ["Netgen", "NGSolve", "Open CASCADE Technology", "UMFPACK (SuiteSparse)"]) expect(names).toContain(expected);
    expect(notices.every((n) => n.texts.length > 0 && n.texts.every((t) => t.text.length > 0))).toBe(true);
  });
});

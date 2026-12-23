import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { rewriteSearchPaths, searchPaths } from "@platform/desktop/elf.ts";
import { loadsOf } from "@platform/desktop/macho.ts";
import { sourcesOf } from "../../../src/engine/build/sources";
import { contentsOf, packed, packedMachO, stageEngine, toolchainKept, verifyEngine, whole } from "./pack";
import { ROOT } from "./pins";

/**
 * A runtime pack's checks (pack.ts), on packs made here of a few files: a
 * pack is whole as its contents list says it, and a file changed, missing
 * or linked elsewhere since is said; and a library's search path is written as the pack
 * holds it, the rest of the library as it was, as the toolchain's own GCC
 * writes one, the folder it was made in among its entries.
 */

const dir = mkdtempSync(join(tmpdir(), "cad-pack-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Whether this system makes a link as a pack holds one, relative: Windows makes none without an administrator's right, and its packs hold none, their junctions made where they run. */
const LINKS = process.platform !== "win32";

describe("a pack's contents", () => {
  it("is whole as listed, and a file changed, missing or linked elsewhere since is said, as is a file of no list, a junction made where a Windows pack runs among them", () => {
    const pack = join(dir, "listed");
    mkdirSync(join(pack, "lib", "deep"), { recursive: true });
    writeFileSync(join(pack, "runtime.json"), "{}\n");
    writeFileSync(join(pack, "lib", "one.bin"), Buffer.from([1, 2, 3]));
    writeFileSync(join(pack, "lib", "deep", "two.bin"), "two");
    if (LINKS) symlinkSync("lib/deep", join(pack, "here"));
    mkdirSync(join(pack, "contents"));
    writeFileSync(join(pack, "contents", "runtime.json"), JSON.stringify(contentsOf(pack)));
    expect(whole(pack)).toEqual({ wrong: [], extra: [] });

    writeFileSync(join(pack, "lib", "one.bin"), Buffer.from([1, 2, 4]));
    unlinkSync(join(pack, "lib", "deep", "two.bin"));
    if (LINKS) unlinkSync(join(pack, "here"));
    symlinkSync(LINKS ? "lib" : join(pack, "lib"), join(pack, "here"), "junction");
    writeFileSync(join(pack, "planted.so"), "");
    expect(whole(pack)).toEqual({ wrong: ["lib/deep/two.bin: missing", "lib/one.bin: changed", ...(LINKS ? ["here: links to lib, not lib/deep"] : [])], extra: ["planted.so", ...(LINKS ? [] : ["here"])] });
  });

  it.runIf(LINKS)("refuses a link that leaves the pack", () => {
    const pack = join(dir, "leaving");
    mkdirSync(pack);
    symlinkSync("../elsewhere", join(pack, "out"));
    expect(() => contentsOf(pack)).toThrow("out links to ../elsewhere, outside the pack");
  });
});

const toolchain = join(import.meta.dirname, "..", "..", "..", ".cache", "engine", "toolchain");

describe.runIf(process.platform === "linux")("a library's search path", () => {
  const readelf = (file: string, what: string) => execFileSync(join(toolchain, "bin", "x86_64-conda-linux-gnu-readelf"), [what, "-W", file], { encoding: "utf8" });

  it("names the pack's folders by where the library is, and drops the folders of the machine that made it; the library's other names stay as they were", () => {
    const made = join(dir, "made");
    mkdirSync(made);
    writeFileSync(join(made, "x.c"), "int answer(void) { return 42; }\nint asked(void) { return answer(); }\n");
    // The toolchain's GCC adds the folder it is installed in to every search path it writes, as the setups' builds have it.
    execFileSync(join(toolchain, "bin", "gcc"), ["-shared", "-fPIC", "-o", join(made, "libx.so"), join(made, "x.c"), "-Wl,-rpath,$ORIGIN:/far/away/.cache/engine/toolchain/lib:/home/runner/work/lib:"], { env: { PATH: `${join(toolchain, "bin")}:/usr/bin:/bin` } });
    const pack = join(dir, "pack");
    const lib = join(pack, ".cache", "engine", "libraries", "lib");
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(pack, ".cache", "engine", "toolchain", "lib"), { recursive: true });
    copyFileSync(join(made, "libx.so"), join(lib, "libx.so"));
    const before = { symbols: readelf(join(lib, "libx.so"), "--dyn-syms"), needed: readelf(join(lib, "libx.so"), "-d").match(/\(NEEDED\).*$/gm) };
    expect(searchPaths(join(lib, "libx.so")).map((p) => p.text)).toEqual([expect.stringMatching(/^\$ORIGIN:\/far\/away\/\.cache\/engine\/toolchain\/lib:\/home\/runner\/work\/lib::\/.+\/\.cache\/engine\/toolchain\/lib$/)]);

    expect(rewriteSearchPaths(join(lib, "libx.so"), packed(pack, join(lib, "libx.so")))).toBe(1);
    expect(searchPaths(join(lib, "libx.so")).map((p) => p.text)).toEqual(["$ORIGIN:$ORIGIN/../../toolchain/lib"]);
    expect({ symbols: readelf(join(lib, "libx.so"), "--dyn-syms"), needed: readelf(join(lib, "libx.so"), "-d").match(/\(NEEDED\).*$/gm) }).toEqual(before);
    expect(rewriteSearchPaths(join(lib, "libx.so"), packed(pack, join(lib, "libx.so")))).toBe(0);
  });
});

describe.runIf(process.platform === "darwin")("a Mach-O library's names", () => {
  const clang = join(toolchain, "llvm", "bin", "clang");
  const listed = (pack: string) => {
    rmSync(join(pack, "contents"), { recursive: true, force: true });
    const contents = contentsOf(pack);
    mkdirSync(join(pack, "contents"));
    writeFileSync(join(pack, "contents", "runtime.json"), JSON.stringify(contents));
  };

  it("names the pack's folders and libraries by where the library is, drops the machine's, and leaves it signed and loading", () => {
    const made = join(dir, "made-macho");
    const far = join(made, "far", ".cache", "engine", "toolchain", "lib");
    mkdirSync(far, { recursive: true });
    writeFileSync(join(made, "two.c"), "int answer(void) { return 42; }\n");
    writeFileSync(join(made, "one.c"), "int answer(void);\nint asked(void) { return answer(); }\n");
    writeFileSync(join(made, "main.c"), '#include <dlfcn.h>\n#include <stdio.h>\nint main(int c, char** v) { void* h = dlopen(v[1], RTLD_NOW); if (!h) { puts(dlerror()); return 1; } printf("%d\\n", ((int (*)(void))dlsym(h, "asked"))()); }\n');
    // A library named by its whole path, as conda's ncurses names its other half, and one that loads it so, with the search path a checkout's build writes and its own name the folder it was built in.
    execFileSync(clang, ["-shared", "-o", join(far, "libtwo.dylib"), join(made, "two.c"), `-Wl,-install_name,${join(far, "libtwo.dylib")}`]);
    execFileSync(clang, ["-shared", "-o", join(made, "libone.dylib"), join(made, "one.c"), join(far, "libtwo.dylib"), "-Wl,-rpath,@loader_path", `-Wl,-rpath,${far}`, "-Wl,-rpath,/Users/runner/work/lib"]);
    execFileSync(clang, ["-o", join(made, "main"), join(made, "main.c")]);
    const pack = join(dir, "pack-macho");
    const lib = join(pack, ".cache", "engine", "libraries", "lib");
    const tools = join(pack, ".cache", "engine", "toolchain", "lib");
    mkdirSync(lib, { recursive: true });
    mkdirSync(tools, { recursive: true });
    copyFileSync(join(made, "libone.dylib"), join(lib, "libone.dylib"));
    copyFileSync(join(far, "libtwo.dylib"), join(tools, "libtwo.dylib"));
    listed(pack);
    expect(whole(pack).wrong).toEqual([
      `.cache/engine/libraries/lib/libone.dylib: its rpath ${far} names a folder of this machine`,
      ".cache/engine/libraries/lib/libone.dylib: its rpath /Users/runner/work/lib names a folder of this machine",
      `.cache/engine/libraries/lib/libone.dylib: its library ${join(far, "libtwo.dylib")} names a folder of this machine`,
      `.cache/engine/libraries/lib/libone.dylib: its library ${join(made, "libone.dylib")} names a folder of this machine`,
      `.cache/engine/toolchain/lib/libtwo.dylib: its library ${join(far, "libtwo.dylib")} names a folder of this machine`,
    ]);

    expect(packedMachO(pack, join(lib, "libone.dylib"))).toBe(true);
    expect(packedMachO(pack, join(tools, "libtwo.dylib"))).toBe(true);
    expect(loadsOf(join(lib, "libone.dylib"))).toEqual({ rpaths: ["@loader_path", "@loader_path/../../toolchain/lib"], dylibs: ["@loader_path/../../toolchain/lib/libtwo.dylib", "/usr/lib/libSystem.B.dylib"], id: "@rpath/libone.dylib" });
    expect(loadsOf(join(tools, "libtwo.dylib"))?.id).toBe("@rpath/libtwo.dylib");
    execFileSync("/usr/bin/codesign", ["--verify", join(lib, "libone.dylib")]);
    expect(execFileSync(join(made, "main"), [join(lib, "libone.dylib")], { encoding: "utf8" })).toBe("42\n");
    expect(packedMachO(pack, join(lib, "libone.dylib"))).toBe(false);
    listed(pack);
    expect(whole(pack).wrong).toEqual([]);
  });

  it("makes a library built again unchanged, in another checkout, the same bytes once packed, its debug map beside it matched to it still", () => {
    // Its checkout's folder of the same length, as each release's is: a longer one moves what the linker lays out after the load commands.
    /** Each slice's UUID (LC_UUID) of a Mach-O file. */
    const uuidOf = (file: string) => {
      const bytes = readFileSync(file);
      let command = 32;
      for (let i = 0; i < bytes.readUInt32LE(16); i++, command += bytes.readUInt32LE(command + 4)) if (bytes.readUInt32LE(command) === 0x1b) return bytes.toString("hex", command + 8, command + 24);
      return null;
    };
    // One object, which its debug map names, linked in two checkouts: each names its toolchain's folder by its whole path, as engine/setup.sh's builds link.
    const object = join(dir, "made-again", "one.o");
    mkdirSync(join(dir, "made-again"), { recursive: true });
    writeFileSync(join(dir, "made-again", "one.c"), "int asked(void) { return 42; }\n");
    execFileSync(clang, ["-g", "-c", "-o", object, join(dir, "made-again", "one.c")]);
    const packs = ["release-1", "release-2"].map((checkout) => {
      const made = join(dir, "made-again", checkout);
      const far = join(made, ".cache", "engine", "toolchain", "lib");
      mkdirSync(far, { recursive: true });
      execFileSync(clang, ["-shared", "-o", join(made, "libone.dylib"), object, `-Wl,-rpath,${far}`]);
      execFileSync(join(toolchain, "llvm", "bin", "dsymutil"), [join(made, "libone.dylib")]);
      const pack = join(dir, "packed-again", checkout);
      mkdirSync(join(pack, ".cache", "engine", "toolchain", "lib"), { recursive: true });
      const lib = join(pack, ".cache", "engine", "prefix", "lib");
      mkdirSync(lib, { recursive: true });
      execFileSync("cp", ["-R", join(made, "libone.dylib"), join(made, "libone.dylib.dSYM"), lib]);
      expect(packedMachO(pack, join(lib, "libone.dylib"))).toBe(true);
      return join(lib, "libone.dylib");
    });
    const [a, b] = packs as [string, string];
    expect(readFileSync(a).equals(readFileSync(b))).toBe(true);
    for (const lib of packs) expect(uuidOf(join(`${lib}.dSYM`, "Contents", "Resources", "DWARF", "libone.dylib"))).toBe(uuidOf(lib));
    execFileSync("/usr/bin/codesign", ["--verify", a]);
  });
});

describe("the engine a pack carries", () => {
  it("is built from this checkout's sources: Linux's says so as it is run, and Windows's, which is not, holds their name", () => {
    const dir = mkdtempSync(join(tmpdir(), "pack-engine-"));
    const bin = join(dir, "engine", "prefix", "bin");
    mkdirSync(bin, { recursive: true });
    const rev = sourcesOf(ROOT);
    const another = /not built from this checkout's sources/;
    expect(() => verifyEngine("linux-x64", dir)).toThrow(another);
    writeFileSync(join(bin, "cad-engine"), "#!/bin/sh\necho cad-engine another\n", { mode: 0o755 });
    expect(() => verifyEngine("linux-x64", dir)).toThrow(another);
    writeFileSync(join(bin, "cad-engine"), `#!/bin/sh\necho cad-engine ${rev}\n`);
    expect(verifyEngine("linux-x64", dir)).toBe(rev);
    writeFileSync(join(bin, "cad-engine.exe"), "MZ\0cad-engine another\0");
    expect(() => verifyEngine("win32-x64", dir)).toThrow(another);
    writeFileSync(join(bin, "cad-engine.exe"), `MZ\0cad-engine \0${rev}\0`);
    expect(verifyEngine("win32-x64", dir)).toBe(rev);
    rmSync(dir, { recursive: true, force: true });
  });

  it("is the engine and print-agpl, with its libraries, and not the tests' standin", () => {
    const installs = mkdtempSync(join(tmpdir(), "pack-installs-"));
    const dest = mkdtempSync(join(tmpdir(), "pack-staged-"));
    for (const path of ["engine/libraries/lib/libmanifold.so", "engine/prefix/bin/cad-engine", "engine/prefix/bin/print-agpl", "engine/prefix/bin/standin", "engine/prefix/bin/standin.exe"]) {
      mkdirSync(join(installs, path, ".."), { recursive: true });
      writeFileSync(join(installs, path), "x");
    }
    stageEngine(dest, "linux-x64", installs, false);
    expect(Object.keys(contentsOf(join(dest, ".cache")).files).sort()).toEqual(["engine/libraries/lib/libmanifold.so", "engine/prefix/bin/cad-engine", "engine/prefix/bin/print-agpl"]);
    rmSync(installs, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  });
});

describe("what a pack carries of its toolchain", () => {
  it("is what its system's list names: the rest of the folders it names left out, a link left to nothing with it, a folder emptied, and a folder that links elsewhere untouched", () => {
    const cache = mkdtempSync(join(tmpdir(), "pack-toolchain-"));
    const file = (path: string, text = "x") => {
      mkdirSync(join(cache, path, ".."), { recursive: true });
      writeFileSync(join(cache, path), text);
    };
    for (const path of ["engine/toolchain/bin/mold", "engine/toolchain/bin/gcc", "engine/toolchain/lib/libz.so.1", "engine/toolchain/lib/libz.a", "engine/toolchain/lib/gcc/t/15/include/c++/vector", "engine/toolchain/lib/gcc/t/15/libstdc++.a", "engine/toolchain/share/doc/gcc/README", "engine/toolchain/share/licenses/zlib/LICENSE", "engine/libraries/lib/libmanifold.so", "build123d/python/bin/python3"]) file(path);
    symlinkSync("libz.so.1", join(cache, "engine/toolchain/lib/libz.so"));
    symlinkSync("../bin/gcc", join(cache, "engine/toolchain/lib/libgcc-tool.so"));
    mkdirSync(join(cache, "engine/toolchain/libexec/mold"), { recursive: true });
    symlinkSync("../../bin/mold", join(cache, "engine/toolchain/libexec/mold/ld"));
    mkdirSync(join(cache, "other"));
    symlinkSync("../engine/toolchain", join(cache, "other/toolchain"));
    const list = "# a list\nengine/toolchain/bin/mold\nengine/toolchain/libexec/mold/ld\nengine/toolchain/lib/*.so\nengine/toolchain/lib/*.so.*\nengine/toolchain/lib/gcc/t/*/include/**\nengine/toolchain/share/licenses/**\n";
    expect(toolchainKept(cache, list)).toEqual({ files: 4, bytes: 4 });
    const { files, links } = contentsOf(cache);
    expect(Object.keys(files).sort()).toEqual(["build123d/python/bin/python3", "engine/libraries/lib/libmanifold.so", "engine/toolchain/bin/mold", "engine/toolchain/lib/gcc/t/15/include/c++/vector", "engine/toolchain/lib/libz.so.1", "engine/toolchain/share/licenses/zlib/LICENSE"]);
    expect(links).toEqual({ "engine/toolchain/lib/libz.so": "libz.so.1", "engine/toolchain/libexec/mold/ld": "../../bin/mold", "other/toolchain": "../engine/toolchain" });
    rmSync(cache, { recursive: true, force: true });
  });
});

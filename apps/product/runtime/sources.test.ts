import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stageSourceArchives } from "./sources.ts";

/**
 * Tests deterministic AGPL/LGPL source archive staging (`sources.ts`): excludes build
 * outputs from `agpl/`, includes `orca-slicer-cli.c` and optional `orcaslicer/stubs/`,
 * mirrors OrcaSlicer and OCCT from cache or HTTP, and writes `source/SHA256SUMS`
 * without an unversioned `print-agpl-latest.tar.gz`.
 */

const scratch = mkdtempSync(join(tmpdir(), "cad-sources-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const ROOT = join(import.meta.dirname, "..", "..", "..");

function makeFakeRepo(
  name: string,
  occtUrl: string,
  occtBytes: Buffer,
  { occtVersion = "8.0.1", withStubs = true }: { occtVersion?: string; withStubs?: boolean } = {},
) {
  const root = join(scratch, name);
  mkdirSync(join(root, "agpl", "build"), { recursive: true });
  mkdirSync(join(root, "agpl", "cmake-build-release"), { recursive: true });
  mkdirSync(join(root, "scripts", "orcaslicer"), { recursive: true });
  mkdirSync(join(root, "build123d"), { recursive: true });
  writeFileSync(join(root, "build123d", "requirements.lock"), `cadquery-ocp-novtk==${occtVersion}.1.0 \\\n    --hash=sha256:00\n`);
  writeFileSync(join(root, "build123d", "occt.pin"), `# the pin\nsource ${occtUrl} ${sha256(occtBytes)}\n`);

  writeFileSync(join(root, "agpl", "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.29)\n");
  writeFileSync(join(root, "agpl", "LICENSE"), "GNU AFFERO GENERAL PUBLIC LICENSE\n");
  writeFileSync(join(root, "agpl", "README.md"), "# print-agpl\n");
  writeFileSync(join(root, "agpl", "main.cpp"), "int main() { return 0; }\n");
  // Build artifacts that must never enter the source tarball.
  writeFileSync(join(root, "agpl", "build", "print-agpl"), "binary");
  writeFileSync(join(root, "agpl", "cmake-build-release", "cache.txt"), "junk");
  writeFileSync(join(root, "agpl", "main.o"), "object");
  writeFileSync(join(root, "agpl", "print-agpl"), "binary");
  writeFileSync(join(root, "scripts", "orcaslicer", ".orcaslicer-version"), "2.4.2\n");
  writeFileSync(join(root, "scripts", "orcaslicer", "orca-slicer-cli.c"), "int wmain(void) { return 0; }\n");
  if (withStubs) {
    mkdirSync(join(root, "scripts", "orcaslicer", "stubs"), { recursive: true });
    writeFileSync(join(root, "scripts", "orcaslicer", "stubs", "empty.c"), "\n");
    writeFileSync(join(root, "scripts", "orcaslicer", "stubs", "gstreamer.c"), "int _gst_debug_min = 0;\n");
    mkdirSync(join(root, "engine", "manifold"), { recursive: true });
    writeFileSync(join(root, "engine", "manifold", "decompose.cmake"), "# patch\n");
  }
  return root;
}

describe("source archive staging", () => {
  it("packs deterministic print-agpl + orcaslicer helpers (including stubs), copies cached OrcaSlicer/OCCT, and omits print-agpl-latest", async () => {
    const orcaBytes = Buffer.from("fake-orcaslicer-tar-gz-bytes");
    const occtBytes = Buffer.from("fake-occt-tar-gz-bytes");
    const root = makeFakeRepo("cached", "https://occt.example/archive/refs/tags/V8_0_1.tar.gz", occtBytes);
    const kept = join(scratch, "kept");
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, "V8_0_1.tar.gz"), occtBytes);
    writeFileSync(join(kept, "orcaslicer-2.4.2.tar.gz"), orcaBytes);

    const outA = join(scratch, "out-a");
    const outB = join(scratch, "out-b");
    const first = await stageSourceArchives(outA, { root, version: "0.0.16", cacheDirs: [kept] });
    const second = await stageSourceArchives(outB, { root, version: "0.0.16", cacheDirs: [kept] });

    expect(first).toEqual(second);
    expect(first.map((d) => d.file)).toEqual([
      "source/occt-8.0.1.tar.gz",
      "source/orcaslicer-2.4.2.tar.gz",
      "source/print-agpl-0.0.16.tar.gz",
      "source/SHA256SUMS",
    ]);
    expect(existsSync(join(outA, "source", "print-agpl-latest.tar.gz"))).toBe(false);

    const versioned = readFileSync(join(outA, "source", "print-agpl-0.0.16.tar.gz"));
    expect(versioned.equals(readFileSync(join(outB, "source", "print-agpl-0.0.16.tar.gz")))).toBe(true);

    const listing = execFileSync("tar", ["-tzf", join(outA, "source", "print-agpl-0.0.16.tar.gz")], { encoding: "utf8" })
      .trim()
      .split("\n")
      .sort();
    expect(listing).toEqual([
      "print-agpl-0.0.16/README.txt",
      "print-agpl-0.0.16/agpl/CMakeLists.txt",
      "print-agpl-0.0.16/agpl/LICENSE",
      "print-agpl-0.0.16/agpl/README.md",
      "print-agpl-0.0.16/agpl/main.cpp",
      "print-agpl-0.0.16/manifold/decompose.cmake",
      "print-agpl-0.0.16/orcaslicer/orca-slicer-cli.c",
      "print-agpl-0.0.16/orcaslicer/stubs/empty.c",
      "print-agpl-0.0.16/orcaslicer/stubs/gstreamer.c",
    ]);

    const extracted = join(scratch, "extracted");
    mkdirSync(extracted, { recursive: true });
    execFileSync("tar", ["-xzf", join(outA, "source", "print-agpl-0.0.16.tar.gz"), "-C", extracted]);
    expect(readFileSync(join(extracted, "print-agpl-0.0.16", "orcaslicer", "orca-slicer-cli.c"), "utf8")).toBe("int wmain(void) { return 0; }\n");
    expect(readFileSync(join(extracted, "print-agpl-0.0.16", "orcaslicer", "stubs", "gstreamer.c"), "utf8")).toBe("int _gst_debug_min = 0;\n");
    expect(readFileSync(join(outA, "source", "orcaslicer-2.4.2.tar.gz")).equals(orcaBytes)).toBe(true);
    expect(readFileSync(join(outA, "source", "occt-8.0.1.tar.gz")).equals(occtBytes)).toBe(true);

    const sums = readFileSync(join(outA, "source", "SHA256SUMS"), "utf8");
    for (const d of first.slice(0, 3)) {
      expect(sums).toContain(`${d.sha256}  ${d.file.replace("source/", "")}\n`);
    }
  });

  it("stages gracefully when scripts/orcaslicer/stubs/ is absent", async () => {
    const orcaBytes = Buffer.from("orca-no-stubs");
    const occtBytes = Buffer.from("occt-no-stubs");
    const root = makeFakeRepo("no-stubs", "https://occt.example/archive/refs/tags/V8_0_1.tar.gz", occtBytes, { withStubs: false });
    const kept = join(scratch, "kept-no-stubs");
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, "V8_0_1.tar.gz"), occtBytes);
    writeFileSync(join(kept, "orcaslicer-2.4.2.tar.gz"), orcaBytes);

    const out = join(scratch, "out-no-stubs");
    await stageSourceArchives(out, { root, version: "0.1.7", cacheDirs: [kept] });
    const listing = execFileSync("tar", ["-tzf", join(out, "source", "print-agpl-0.1.7.tar.gz")], { encoding: "utf8" })
      .trim()
      .split("\n")
      .sort();
    expect(listing).toEqual([
      "print-agpl-0.1.7/README.txt",
      "print-agpl-0.1.7/agpl/CMakeLists.txt",
      "print-agpl-0.1.7/agpl/LICENSE",
      "print-agpl-0.1.7/agpl/README.md",
      "print-agpl-0.1.7/agpl/main.cpp",
      "print-agpl-0.1.7/orcaslicer/orca-slicer-cli.c",
    ]);
  });

  it("fetches OrcaSlicer and OCCT when uncached and rejects a SHA-256 mismatch", async () => {
    const goodOrca = Buffer.from("verified-orcaslicer-archive");
    const goodOcct = Buffer.from("verified-occt-archive");
    let served: Record<string, Buffer> = {
      "/v2.4.2.tar.gz": goodOrca,
      "/V8_0_1.tar.gz": goodOcct,
    };
    const server = createServer((req, res) => {
      res.writeHead(200);
      res.end(served[req.url ?? ""]);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const root = makeFakeRepo("fetched", `${base}/V8_0_1.tar.gz`, goodOcct);
      const outOk = join(scratch, "out-fetched-ok");
      const staged = await stageSourceArchives(outOk, { root, version: "0.1.7", orcaslicerSource: { url: `${base}/v2.4.2.tar.gz` } });
      expect(staged.find((d) => d.file === "source/orcaslicer-2.4.2.tar.gz")?.sha256).toBe(sha256(goodOrca));
      expect(staged.find((d) => d.file === "source/occt-8.0.1.tar.gz")?.sha256).toBe(sha256(goodOcct));

      served = { ...served, "/V8_0_1.tar.gz": Buffer.from("corrupted-occt-archive") };
      const outBad = join(scratch, "out-fetched-bad");
      await expect(stageSourceArchives(outBad, { root, version: "0.1.7", orcaslicerSource: { url: `${base}/v2.4.2.tar.gz` } })).rejects.toThrow(/OCCT source .* SHA-256 mismatch/);
      expect(existsSync(join(outBad, "source", "occt-8.0.1.tar.gz"))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("refuses an OCCT pin of another version than cadquery-ocp-novtk carries, before staging anything", async () => {
    const root = makeFakeRepo("drifted", "https://occt.example/V8_0_1.tar.gz", Buffer.from("o"), { occtVersion: "8.0.2" });
    const out = join(scratch, "out-drifted");
    await expect(stageSourceArchives(out, { root, version: "0.0.16" })).rejects.toThrow(/carries OCCT 8\.0\.2: pin that version's source archive/);
    expect(existsSync(join(out, "source", "print-agpl-0.0.16.tar.gz"))).toBe(false);
  });

  it("pins OCCT's source at the version this checkout's cadquery-ocp-novtk carries", () => {
    const version = /^cadquery-ocp-novtk==(\d+\.\d+\.\d+)/m.exec(readFileSync(join(ROOT, "build123d", "requirements.lock"), "utf8"))?.[1];
    expect(version).toBeDefined();
    expect(readFileSync(join(ROOT, "build123d", "occt.pin"), "utf8")).toMatch(new RegExp(`^source \\S+/V${version!.replaceAll(".", "_")}\\.tar\\.gz [0-9a-f]{64}$`, "m"));
  });

  it("pins OrcaSlicer's source at the version in scripts/orcaslicer/.orcaslicer-version", () => {
    const version = readFileSync(join(ROOT, "scripts", "orcaslicer", ".orcaslicer-version"), "utf8").trim();
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(readFileSync(join(ROOT, "scripts", "orcaslicer", "source.pin"), "utf8")).toMatch(new RegExp(`^source \\S+/v${version.replaceAll(".", "\\.")}\\.tar\\.gz [0-9a-f]{64}$`, "m"));
  });
});

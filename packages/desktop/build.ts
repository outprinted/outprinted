import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { build } from "rolldown";
import * as ResEdit from "resedit";
import sharp from "sharp";

import { brandOf } from "@platform/shared/brand.ts";
import { packageFolder } from "@platform/shared/bundled.ts";
import { electronShellHashFor, fetchPinnedElectron, readElectronPin, renderLinuxWrapper } from "./electronPin.ts";
import { appId } from "./home.ts";
import { packTarGz, writeDescriptor } from "./layers.ts";
import { looksMachO } from "./macho.ts";
import type { ShellMeta, System } from "./manifest.ts";
import { type Notice, packageNotice, writeNotices } from "./notices.ts";
import { appRelease, programs } from "./release.ts";

/**
 * Builds an app's thin Electron desktop shell (pinned Electron runtime + Rolldown-bundled
 * `resources/app/main.cjs` + `resources/launcher.cjs` + icons + notices + `shell.json`)
 * into `out/<system>/`, and with `shell --out <dir>` packs it as a content-addressed
 * `.tar.gz` blob (layers.ts) plus a macOS `.dmg` when on macOS.
 * The app is its release module's (release.ts `AppRelease`):
 *
 *   node build.ts <release-module> --linux|--win|--mac [--dmg]
 *   node build.ts <release-module> shell --linux|--win|--mac --out <out-dir> [--dmg]
 */

const HERE = import.meta.dirname;
const [release, ...args] = process.argv.slice(2);
const { SOURCE: source, VERSION: version } = await appRelease(release);

const { brand, icon } = brandOf(join(source.root, source.app));
const logo = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${brand.logo.viewBox}" color="#000">${brand.logo.body}</svg>`);
const packShell = args[0] === "shell";
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(process.env.INIT_CWD ?? process.cwd(), args[outIdx + 1]!) : undefined;
const system = args.includes("--win") ? "win" : args.includes("--mac") ? "mac" : "linux";
const makeDmg = system === "mac" && (packShell || args.includes("--dmg"));
const packSystem: System = { linux: "linux-x64", win: "win32-x64", mac: "darwin-arm64" }[system] as System;
const shellHash = await electronShellHashFor(packSystem, source);

const OUT = join(HERE, "out", system);
const WORK = join(HERE, "out", `${system}.work`);

const product = brand.name;
const bundleId = appId(brand.id);

const run = (command: string, cmdArgs: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  execFileSync(command, cmdArgs, { stdio: "inherit", ...options });

if (system === "mac" && process.platform !== "darwin") {
  throw new Error("the macOS Electron shell is assembled and signed on macOS: run this there");
}
if (packShell && !outDir) {
  throw new Error("usage: node build.ts <release-module> shell --linux|--win|--mac --out <out-dir>");
}

const pin = readElectronPin(packSystem);
const zipPath = fetchPinnedElectron(pin, source.root);

rmSync(OUT, { recursive: true, force: true });
rmSync(WORK, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
mkdirSync(WORK, { recursive: true });

// Extract pinned Electron runtime using system `unzip` so macOS framework symlinks and modes stay intact.
run("unzip", ["-q", "-o", zipPath, "-d", OUT]);

const contents = system === "mac" ? join(OUT, `${product}.app`, "Contents") : OUT;
const resources = system === "mac" ? join(contents, "Resources") : join(OUT, "resources");

const png = (svg: Buffer, size: number) => sharp(svg, { density: Math.max(72, (72 * size) / 24) }).resize(size, size).png().toBuffer();

async function icoDib(size: number): Promise<Buffer> {
  const { data } = await sharp(icon, { density: Math.max(72, (72 * size) / 24) })
    .resize(size, size)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const header = Buffer.alloc(40);
  const xorSize = size * size * 4;
  const andStride = Math.ceil(size / 32) * 4;
  const andSize = andStride * size;
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(xorSize + andSize, 20);
  const xor = Buffer.alloc(xorSize);
  const and = Buffer.alloc(andSize);
  for (let y = 0; y < size; y++) {
    const srcRow = (size - 1 - y) * size * 4;
    const dstRow = y * size * 4;
    const maskRow = y * andStride;
    for (let x = 0; x < size; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      const a = data[s + 3]!;
      xor[d] = data[s + 2]!;
      xor[d + 1] = data[s + 1]!;
      xor[d + 2] = data[s]!;
      xor[d + 3] = a;
      if (a === 0) and[maskRow + (x >> 3)] = and[maskRow + (x >> 3)]! | (0x80 >> (x & 7));
    }
  }
  return Buffer.concat([header, xor, and]);
}

// Use standard 32-bit BGRA DIB frames below 256 px and PNG at 256 px so both Win32 and GDI+/.NET loaders decode every size cleanly.
async function ico(sizes: number[]): Promise<Buffer> {
  const images = await Promise.all(sizes.map((size) => (size >= 256 ? png(icon, size) : icoDib(size))));
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach((image, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(sizes[i]! >= 256 ? 0 : sizes[i]!, at);
    head.writeUInt8(sizes[i]! >= 256 ? 0 : sizes[i]!, at + 1);
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(image.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += image.length;
  });
  return Buffer.concat([head, ...images]);
}

// A Mac app's icon leaves a margin round its body (Apple's grid: 824 of 1024 px); drawn to the edges, the Dock showed ours a size larger than its neighbors.
async function macPng(size: number): Promise<Buffer> {
  const body = Math.round((size * 824) / 1024);
  const before = Math.floor((size - body) / 2);
  const after = size - body - before;
  return sharp(await png(icon, body))
    .extend({ top: before, left: before, bottom: after, right: after, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
}

async function icns(): Promise<Buffer> {
  const entries = await Promise.all(
    (
      [
        ["ic07", 128],
        ["ic08", 256],
        ["ic09", 512],
        ["ic10", 1024],
      ] as const
    ).map(async ([type, size]) => {
      const image = await macPng(size);
      const head = Buffer.alloc(8);
      head.write(type, 0, "ascii");
      head.writeUInt32BE(image.length + 8, 4);
      return Buffer.concat([head, image]);
    }),
  );
  const head = Buffer.alloc(8);
  head.write("icns", 0, "ascii");
  head.writeUInt32BE(8 + entries.reduce((n, e) => n + e.length, 0), 4);
  return Buffer.concat([head, ...entries]);
}

function setPlistKey(plistPath: string, key: string, value: string | boolean) {
  const type = typeof value === "boolean" ? "bool" : "string";
  const str = String(value);
  const set = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${str}`, plistPath], { stdio: "ignore" });
  if (set.status !== 0) {
    run("/usr/libexec/PlistBuddy", ["-c", `Add :${key} ${type} ${str}`, plistPath]);
  }
}

function deletePlistKey(plistPath: string, key: string) {
  spawnSync("/usr/libexec/PlistBuddy", ["-c", `Delete :${key}`, plistPath], { stdio: "ignore" });
}

/**
 * Electron's exe with the app's icon and details in place of Electron's: the
 * taskbar, Explorer and Task Manager show the exe's icon, and Task Manager and
 * Windows' firewall prompt its name, which were Electron's atom and "Electron"
 * from "GitHub, Inc.".
 */
function brandExe(exe: string, appIcon: Buffer) {
  const executable = ResEdit.NtExecutable.from(readFileSync(exe), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(executable);
  const [group] = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const [info] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (!group || !info) throw new Error(`${exe}: no icon or version details to replace`);
  const icons = ResEdit.Data.IconFile.from(appIcon).icons.map((item) => item.data);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icons);
  for (const language of info.getAllLanguagesForStringValues()) {
    info.setStringValues(language, {
      FileDescription: product,
      ProductName: product,
      InternalName: brand.id,
      OriginalFilename: `${product}.exe`,
      CompanyName: brand.company ?? product,
      LegalCopyright: source.copyright,
      Comments: `https://${brand.domain ?? `${brand.id}.app`}`,
    });
  }
  const [major = 0, minor = 0, micro = 0] = version.split(".").map(Number);
  info.setFileVersion(major, minor, micro, 0);
  info.setProductVersion(major, minor, micro, 0);
  info.outputToResourceEntries(res.entries);
  res.outputResource(executable);
  writeFileSync(exe, Buffer.from(executable.generate()));
}

const appIco = await ico([16, 20, 24, 32, 40, 48, 64, 256]);

if (system === "linux") {
  // Keep the real Electron binary at `<id>-bin` behind a POSIX `sh` wrapper at `<id>` so AppArmor `--no-sandbox` runs before Chromium initializes.
  renameSync(join(OUT, "electron"), join(OUT, `${brand.id}-bin`));
  chmodSync(join(OUT, `${brand.id}-bin`), 0o755);
  writeFileSync(join(OUT, brand.id), renderLinuxWrapper(brand.id), { mode: 0o755 });
  chmodSync(join(OUT, brand.id), 0o755);
  writeFileSync(join(resources, "icon.png"), await png(icon, 512));
} else if (system === "win") {
  renameSync(join(OUT, "electron.exe"), join(OUT, `${product}.exe`));
  brandExe(join(OUT, `${product}.exe`), appIco);
} else {
  renameSync(join(OUT, "Electron.app"), join(OUT, `${product}.app`));
  renameSync(join(contents, "MacOS", "Electron"), join(contents, "MacOS", product));
  rmSync(join(resources, "electron.icns"), { force: true });
  writeFileSync(join(resources, "icon.icns"), await icns());

  const mainPlist = join(contents, "Info.plist");
  setPlistKey(mainPlist, "CFBundleName", product);
  setPlistKey(mainPlist, "CFBundleDisplayName", product);
  setPlistKey(mainPlist, "CFBundleIdentifier", bundleId);
  setPlistKey(mainPlist, "CFBundleVersion", version);
  setPlistKey(mainPlist, "CFBundleShortVersionString", version);
  setPlistKey(mainPlist, "CFBundleExecutable", product);
  setPlistKey(mainPlist, "CFBundleIconFile", "icon");
  setPlistKey(mainPlist, "LSMinimumSystemVersion", "12.0");
  setPlistKey(mainPlist, "LSApplicationCategoryType", source.mac.category);
  setPlistKey(mainPlist, "NSHighResolutionCapable", true);
  // Asked of the person the first time the app listens; the hardened runtime also needs the audio-input entitlement (entitlements.mac.plist).
  if (source.mac.microphone) setPlistKey(mainPlist, "NSMicrophoneUsageDescription", source.mac.microphone);
  // The app's links (core.ts `appLinkOf`), which macOS hands it as `open-url` once the bundle names their scheme.
  deletePlistKey(mainPlist, "CFBundleURLTypes");
  for (const add of [
    "CFBundleURLTypes array",
    "CFBundleURLTypes:0 dict",
    `CFBundleURLTypes:0:CFBundleURLName string ${bundleId}`,
    "CFBundleURLTypes:0:CFBundleURLSchemes array",
    `CFBundleURLTypes:0:CFBundleURLSchemes:0 string ${brand.id}`,
  ])
    run("/usr/libexec/PlistBuddy", ["-c", `Add :${add}`, mainPlist]);
  // Show a normal Dock icon on macOS.
  deletePlistKey(mainPlist, "LSUIElement");

  // Rename Electron Helper bundles so Chromium resolves them under the branded CFBundleExecutable.
  const frameworksDir = join(contents, "Frameworks");
  if (existsSync(frameworksDir)) {
    for (const entry of readdirSync(frameworksDir)) {
      const match = /^Electron Helper(.*)\.app$/.exec(entry);
      if (!match) continue;
      const suffix = match[1]!;
      const helperName = `${product} Helper${suffix}`;
      const oldApp = join(frameworksDir, entry);
      const newApp = join(frameworksDir, `${helperName}.app`);
      renameSync(oldApp, newApp);
      const oldBin = join(newApp, "Contents", "MacOS", `Electron Helper${suffix}`);
      const newBin = join(newApp, "Contents", "MacOS", helperName);
      if (existsSync(oldBin)) renameSync(oldBin, newBin);
      const helperPlist = join(newApp, "Contents", "Info.plist");
      const idSuffix = suffix.replace(/[^A-Za-z0-9]+/g, "");
      setPlistKey(helperPlist, "CFBundleExecutable", helperName);
      setPlistKey(helperPlist, "CFBundleName", helperName);
      setPlistKey(helperPlist, "CFBundleDisplayName", helperName);
      setPlistKey(helperPlist, "CFBundleIdentifier", idSuffix ? `${bundleId}.helper.${idSuffix}` : `${bundleId}.helper`);
    }
  }

  // Carry Electron's license files inside the .app bundle so .dmg and auto-updates keep them, leaving OUT with only <product>.app.
  for (const extra of ["LICENSE", "LICENSES.chromium.html"]) {
    const src = join(OUT, extra);
    if (existsSync(src)) {
      copyFileSync(src, join(resources, extra));
      rmSync(src, { force: true });
    }
  }
  rmSync(join(OUT, "version"), { force: true });
}

// Remove Electron's default welcome app so our resources/app/ always boots.
rmSync(join(resources, "default_app.asar"), { force: true });

const appDir = join(resources, "app");
const iconsDir = join(appDir, "icons");
mkdirSync(iconsDir, { recursive: true });

const define = {
  __APP_BRAND__: JSON.stringify(brand),
  __APP_VERSION__: JSON.stringify(version),
  __APP_ICON__: JSON.stringify(icon.toString("utf8")),
};

const { electron, launcher } = programs(source);

const electronBundle = await build({
  cwd: source.root,
  input: electron.input,
  plugins: [electron.plugin],
  platform: "node",
  external: ["electron"],
  transform: { target: "node24", define },
  logLevel: "warn",
  output: {
    file: join(appDir, "main.cjs"),
    format: "cjs",
    codeSplitting: false,
    minify: true,
    comments: false,
  },
});

writeFileSync(join(appDir, "package.json"), `${JSON.stringify({ name: brand.id, version, main: "main.cjs" }, null, 2)}\n`, "utf8");
copyFileSync(join(source.root, source.license), join(appDir, "LICENSE"));

writeFileSync(join(iconsDir, "icon.png"), await png(icon, 64));
writeFileSync(join(iconsDir, "icon.ico"), appIco);
writeFileSync(join(iconsDir, "template.png"), await png(logo, 18));
writeFileSync(join(iconsDir, "template@2x.png"), await png(logo, 36));

const launcherBundle = await build({
  cwd: source.root,
  input: launcher.input,
  plugins: [launcher.plugin],
  platform: "node",
  transform: { target: "node24", define },
  logLevel: "warn",
  output: {
    file: join(resources, "launcher.cjs"),
    format: "cjs",
    codeSplitting: false,
    minify: true,
    comments: false,
  },
});

const shellMeta: ShellMeta = { version, system: packSystem, hash: shellHash };
writeFileSync(join(resources, "shell.json"), `${JSON.stringify(shellMeta, null, 2)}\n`, "utf8");

// Write plain-text THIRD_PARTY_NOTICES.txt into resources/ beside Electron's own LICENSE and LICENSES.chromium.html.
{
  const bundledDirs = new Set<string>();
  for (const chunk of [...electronBundle.output, ...launcherBundle.output]) {
    if (chunk.type !== "chunk") continue;
    for (const id of chunk.moduleIds) {
      const folder = packageFolder(id.replaceAll("\\", "/"));
      if (folder) bundledDirs.add(resolve(source.root, folder));
    }
  }
  const electronLicensePath = existsSync(join(resources, "LICENSE")) ? join(resources, "LICENSE") : join(OUT, "LICENSE");
  const electronNotice: Notice = {
    name: "Electron",
    version: pin.version,
    license: "MIT",
    part: "the desktop shell (Chromium and bundled libraries are listed in LICENSES.chromium.html)",
    source: `https://github.com/electron/electron/tree/v${pin.version}`,
    texts: existsSync(electronLicensePath) ? [{ file: "LICENSE", text: readFileSync(electronLicensePath, "utf8").replace(/\r\n/g, "\n").trim() }] : [],
  };
  const header = `What ${brand.name} ${version} carries of others in its desktop shell, and their licenses`;
  writeNotices(resources, "THIRD_PARTY_NOTICES", header, [electronNotice, ...[...bundledDirs].map((dir) => packageNotice(dir, "the desktop shell"))]);
}

function signMacBundle(bundle: string) {
  const identity = process.env.APPLE_SIGN_IDENTITY?.trim();
  const entitlements = join(HERE, "entitlements.mac.plist");
  if (!identity) {
    run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", bundle]);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
    return;
  }

  const sign = (target: string, withEntitlements: boolean) =>
    run("/usr/bin/codesign", [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      ...(withEntitlements ? ["--entitlements", entitlements] : []),
      "--sign",
      identity,
      target,
    ]);

  // Inside-out signing required by Apple hardened runtime and notarization (avoids --deep).
  const frameworksDir = join(bundle, "Contents", "Frameworks");
  if (existsSync(frameworksDir)) {
    const signNestedMachO = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (!entry.endsWith(".app") && !entry.endsWith(".framework")) signNestedMachO(full);
          continue;
        }
        if ((entry.endsWith(".dylib") || (st.mode & 0o111) !== 0) && looksMachO(full)) {
          sign(full, false);
        }
      }
    };
    for (const entry of readdirSync(frameworksDir)) {
      const full = join(frameworksDir, entry);
      if (entry.endsWith(".framework")) {
        const versionsA = join(full, "Versions", "A");
        if (existsSync(versionsA)) signNestedMachO(versionsA);
        sign(full, false);
      }
    }
    for (const entry of readdirSync(frameworksDir)) {
      if (entry.endsWith(".app")) sign(join(frameworksDir, entry), true);
    }
  }
  sign(bundle, true);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", bundle]);
}

function buildMacDmg(bundle: string, destDmg: string) {
  mkdirSync(dirname(destDmg), { recursive: true });
  rmSync(destDmg, { force: true });
  const dmgStage = join(WORK, "dmg");
  rmSync(dmgStage, { recursive: true, force: true });
  mkdirSync(dmgStage, { recursive: true });
  run("cp", ["-a", bundle, join(dmgStage, `${product}.app`)]);
  symlinkSync("/Applications", join(dmgStage, "Applications"));
  // Retry hdiutil create on transient "Resource busy" failures seen on hosted macOS runners.
  for (let attempt = 1; ; attempt++) {
    try {
      run("/usr/bin/hdiutil", ["create", "-volname", product, "-srcfolder", dmgStage, "-ov", "-format", "UDZO", destDmg]);
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
      rmSync(destDmg, { force: true });
      run("sleep", [String(attempt * 3)]);
    }
  }

  const identity = process.env.APPLE_SIGN_IDENTITY?.trim();
  if (identity) {
    run("/usr/bin/codesign", ["--force", "--timestamp", "--sign", identity, destDmg]);
  }
  const notaryProfile = process.env.APPLE_NOTARY_PROFILE?.trim();
  const apiKeyPath = process.env.APPLE_API_KEY_PATH?.trim();
  const apiKeyId = process.env.APPLE_API_KEY_ID?.trim();
  const apiIssuer = process.env.APPLE_API_ISSUER?.trim();
  if (notaryProfile) {
    run("/usr/bin/xcrun", ["notarytool", "submit", destDmg, "--keychain-profile", notaryProfile, "--wait"]);
    run("/usr/bin/xcrun", ["stapler", "staple", destDmg]);
    run("/usr/bin/xcrun", ["stapler", "staple", bundle]);
  } else if (apiKeyPath && apiKeyId && apiIssuer) {
    run("/usr/bin/xcrun", ["notarytool", "submit", destDmg, "--key", apiKeyPath, "--key-id", apiKeyId, "--issuer", apiIssuer, "--wait"]);
    run("/usr/bin/xcrun", ["stapler", "staple", destDmg]);
    run("/usr/bin/xcrun", ["stapler", "staple", bundle]);
  }
  console.log(`build: created ${destDmg}`);
}

if (system === "mac") {
  const bundle = join(OUT, `${product}.app`);
  signMacBundle(bundle);
  if (makeDmg) {
    const dmgName = `${product}-${version}-arm64.dmg`;
    const dmgDest = packShell && outDir ? join(outDir, "dmg", dmgName) : join(HERE, "out", dmgName);
    buildMacDmg(bundle, dmgDest);
  }
}

if (packShell && outDir) {
  const artifact = packTarGz(OUT, outDir, `shell-${packSystem}`, shellHash);
  writeDescriptor(outDir, { kind: "shell", system: packSystem, artifact });
  console.log(`build: packed ${artifact.file} (${(artifact.size / 1e6).toFixed(2)} MB)`);
}

rmSync(WORK, { recursive: true, force: true });

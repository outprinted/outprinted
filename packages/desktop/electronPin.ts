/**
 * Pinned Electron release lookup, verified cache download into `.cache/electron/`,
 * what an app's shell is built from, and the deterministic hash of it that
 * names its blob (`build.ts`, and the app's release plan).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { brandOf } from "@platform/shared/brand.ts";
import { sha256File, type System } from "./manifest.ts";
import { readPin } from "./pins.ts";
import { programs } from "./release.ts";

export interface ElectronPin {
  readonly version: string;
  readonly system: System;
  readonly file: string;
  readonly sha256: string;
  readonly url: string;
}

const HERE = import.meta.dirname;

/** Parse `electron.pin` for a target system and return its pinned archive metadata. */
export function readElectronPin(system: System): ElectronPin {
  const { version, file, sha256 } = readPin(join(HERE, "electron.pin"), system);
  return { version, system, file, sha256, url: `https://github.com/electron/electron/releases/download/v${version}/${file}` };
}

/** Download and verify the pinned Electron zip into `<root>/.cache/electron/`, returning its path. */
export function fetchPinnedElectron(pin: ElectronPin, rootDir: string): string {
  const zipPath = join(rootDir, ".cache", "electron", pin.file);
  if (existsSync(zipPath) && sha256File(zipPath) === pin.sha256) {
    return zipPath;
  }
  mkdirSync(dirname(zipPath), { recursive: true });
  const part = `${zipPath}.${process.pid}.part`;
  rmSync(part, { force: true });
  console.log(`build: fetching Electron ${pin.version} (${pin.file})`);
  try {
    execFileSync("curl", ["-fsSL", pin.url, "-o", part], { stdio: "inherit" });
    const actual = sha256File(part);
    if (actual !== pin.sha256) {
      throw new Error(`SHA-256 mismatch for ${pin.file} (expected ${pin.sha256}, got ${actual})`);
    }
    renameSync(part, zipPath);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
  return zipPath;
}

/**
 * What an app's shell is built from, which its hash is of, every path from
 * the checkout: the app's folder, whose brand.json and drawings brand it,
 * the app's two programs, which build.ts bundles with every import, and what
 * the systems are told of it beside its brand.
 */
export interface ShellSource {
  /** The checkout. */
  readonly root: string;
  /** The app's folder, whose brand.json names the app and its drawings. */
  readonly app: string;
  /** The app's module whose `SHELL` tells the shell of the app (app.ts), which its two programs start with (release.ts `programs`). */
  readonly shell: string;
  /** The app's license file, copied into resources/app/LICENSE. */
  readonly license: string;
  /** The app's copyright notice, written into Windows' details of the exe. */
  readonly copyright: string;
  /** The Mac bundle's App Store category (`public.app-category.…`), and why the app asks for the microphone, where it does. */
  readonly mac: { readonly category: string; readonly microphone?: string };
  /** Files beside its imports the shell's code must be built again with, where they change: one whose paths it mirrors. */
  readonly madeWith?: readonly string[];
}

/** What every shell is made with beside the code it bundles, by their paths in this package: its build, release helper, notices, this file (the Linux wrapper), Electron's pin and the Mac's entitlements. */
const OWN_MADE_WITH = ["build.ts", "electron.pin", "electronPin.ts", "entitlements.mac.plist", "notices.ts", "release.ts"];

/** Every file of the checkout the shell's programs import, as Rolldown bundles them, by its path from there. */
async function shellImports(source: ShellSource): Promise<string[]> {
  // Imported lazily so `publish.ts finalize` runs without installing npm packages beside the signing key.
  const { build } = await import("rolldown");
  const bundles = await Promise.all(
    Object.values(programs(source)).map(({ input, plugin }) =>
      build({
        cwd: source.root,
        input,
        plugins: [plugin],
        platform: "node",
        external: ["electron"],
        logLevel: "silent",
        write: false,
        output: { format: "cjs", codeSplitting: false },
      }),
    ),
  );
  return bundles.flatMap((bundle) =>
    bundle.output.flatMap((item) =>
      item.type === "chunk" ? item.moduleIds.filter((id) => !id.startsWith("\0")).map((id) => relative(source.root, id).split("\\").join("/")) : [],
    ),
  );
}

/** Deterministic 12-hex shell hash from what it bundles and is made with, the app's brand and drawing, what the Mac is told, and the tools that build it. */
export async function electronShellHashFor(system: System, source: ShellSource): Promise<string> {
  const own = OWN_MADE_WITH.map((file) => relative(source.root, join(HERE, file)).split("\\").join("/"));
  const tracked = [...new Set([...(await shellImports(source)), source.license, ...(source.madeWith ?? []), ...own])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const filesHash = createHash("sha256");
  for (const rel of tracked) filesHash.update(rel).update("\0").update(readFileSync(resolve(source.root, rel))).update("\0");
  const { brand, icon } = brandOf(join(source.root, source.app));
  const tools = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")) as { dependencies?: unknown; devDependencies?: unknown };
  return createHash("sha256")
    .update(`shell-v4\0${system}\0`)
    .update(filesHash.digest("hex"))
    .update(JSON.stringify({ brand, copyright: source.copyright, mac: source.mac, dependencies: tools.dependencies ?? {}, devDependencies: tools.devDependencies ?? {} }))
    .update(icon)
    .digest("hex")
    .slice(0, 12);
}

/**
 * POSIX `sh` launcher wrapper placed at `<installDir>/<id>` on Linux beside
 * the Electron binary `<id>-bin`. Resolves symlinks (including
 * `~/.local/bin/<id>`) and passes `--no-sandbox` before Chromium initializes
 * when AppArmor restricts unprivileged user namespaces and `chrome-sandbox`
 * is not root-owned SUID.
 */
export function renderLinuxWrapper(id: string): string {
  return `#!/bin/sh
set -eu

SELF="$0"
RESOLVED=""
if command -v readlink >/dev/null 2>&1; then
  RESOLVED="$(readlink -f "$SELF" 2>/dev/null || true)"
fi
if [ -n "$RESOLVED" ]; then
  SELF="$RESOLVED"
else
  i=0
  while [ -L "$SELF" ] && [ "$i" -lt 40 ]; do
    D="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"
    L="$(readlink "$SELF" 2>/dev/null || ls -ld -- "$SELF" 2>/dev/null | sed 's/.* -> //')"
    [ -n "$L" ] || break
    case "$L" in
      /*) SELF="$L" ;;
      *) SELF="$D/$L" ;;
    esac
    i=$((i + 1))
  done
fi
DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"
BIN="$DIR/${id}-bin"

if [ -z "\${ELECTRON_RUN_AS_NODE:-}" ]; then
  APPARMOR="/proc/sys/kernel/apparmor_restrict_unprivileged_userns"
  RESTRICTED=""
  if [ -r "$APPARMOR" ]; then
    read -r RESTRICTED < "$APPARMOR" || true
  fi
  if [ "$RESTRICTED" = "1" ]; then
    SANDBOX="$DIR/chrome-sandbox"
    ROOT_SUID=0
    if [ -u "$SANDBOX" ]; then
      OWNER=""
      if command -v stat >/dev/null 2>&1; then
        OWNER="$(stat -c '%u' "$SANDBOX" 2>/dev/null || true)"
      fi
      if [ -z "$OWNER" ]; then
        OWNER="$(ls -ln -- "$SANDBOX" 2>/dev/null | awk '{ print $3 }' || true)"
      fi
      if [ "$OWNER" = "0" ]; then
        ROOT_SUID=1
      fi
    fi
    if [ "$ROOT_SUID" -eq 0 ]; then
      exec "$BIN" --no-sandbox \${1+"$@"}
    fi
  fi
fi

exec "$BIN" \${1+"$@"}
`;
}

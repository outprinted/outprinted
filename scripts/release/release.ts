import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Whether a commit of the app is to be released, and as which version, and
 * that version written into its files (.github/workflows/release.yml):
 *
 *   node scripts/release/release.ts decide [--force] [--date YYYY-MM-DD] [--root <dir>]
 *   node scripts/release/release.ts set-version <version> [--root <dir>]
 */

const DEFAULT_ROOT = resolve(import.meta.dirname, "..", "..");
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

type Semver = readonly [number, number, number];

function parseSemver(version: string): Semver {
  const m = SEMVER.exec(version.trim());
  if (!m) throw new Error(`expected X.Y.Z semver version, got "${version}"`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

/** The lines git prints; a git that fails throws, so a broken checkout is never read as "nothing changed". */
function git(root: string, args: readonly string[]): string[] {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
}

/** Paths that never change the shipped desktop app, so a push touching only these skips an automatic release. */
function affectsDesktopRelease(path: string): boolean {
  // An agent takes the plugin's new files with a new version alone, its skill and its README too.
  if (path.startsWith("plugin/")) return true;
  if (/\.md$/i.test(path) && !path.startsWith("agpl/") && !path.startsWith("engine/")) return false;
  if (/^(?:docs|\.claude-plugin|\.github|\.githooks|\.vscode|e2e|scripts\/release)\//.test(path)) return false;
  if (/^(?:\.env\.example|\.gitignore|\.mcp\.json|knip\.jsonc|playwright\.config\.ts|vitest\.config\.ts)$/.test(path)) return false;
  if (/(?:^|\/)[^/]+\.(?:test|spec|testing)\.tsx?$/.test(path)) return false;
  return true;
}

/**
 * Next calendar version (`YYYY.M.N`: year, unpadded UTC month, sequential
 * monthly release counter starting at 1 — strictly valid SemVer so npm,
 * Windows PE versions, and the desktop updater order releases cleanly even
 * with multiple releases per day). A deliberate untagged manual bump in
 * `package.json` at or above the current month is kept as-is.
 */
function nextVersion(pkgVersion: string, tags: readonly string[], now: Date): string {
  const pkg = parseSemver(pkgVersion);
  const monthStart: Semver = [now.getUTCFullYear(), now.getUTCMonth() + 1, 1];
  const existing = new Set<string>();
  let highest: Semver | undefined;
  for (const tag of tags) {
    if (!tag.startsWith("v")) continue;
    const raw = tag.slice(1);
    if (!SEMVER.test(raw)) continue;
    existing.add(raw);
    const parsed = parseSemver(raw);
    if (!highest || compareSemver(parsed, highest) > 0) highest = parsed;
  }
  if (!existing.has(pkgVersion) && compareSemver(pkg, monthStart) >= 0 && (!highest || compareSemver(pkg, highest) > 0)) {
    return pkgVersion;
  }
  const base = highest && compareSemver(highest, pkg) > 0 ? highest : pkg;
  if (compareSemver(base, monthStart) < 0) {
    return `${monthStart[0]}.${monthStart[1]}.1`;
  }
  return `${base[0]}.${base[1]}.${base[2] + 1}`;
}

function parseDate(raw: string | undefined): Date {
  if (!raw) return new Date();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error(`expected YYYY-MM-DD date, got "${raw}"`);
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) throw new Error(`invalid date "${raw}"`);
  return parsed;
}

function decide(root: string, force: boolean, now: Date): void {
  const pkgPath = join(root, "apps", "product", "desktop", "package.json");
  const packageVersion = (JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string }).version;
  const allTags = git(root, ["tag", "--list", "v*"]);
  const headTags = git(root, ["tag", "--points-at", "HEAD", "v*"]);
  // git describe fails when no tag is reachable from HEAD, so it is asked only when one is.
  const reachable = git(root, ["tag", "--list", "--merged", "HEAD", "v*"]).length > 0;
  const lastTag = reachable ? git(root, ["describe", "--tags", "--abbrev=0", "--match", "v*"])[0] : undefined;
  const version = nextVersion(packageVersion, allTags, now);

  let shouldRelease = true;
  let reason = force ? "forced via workflow_dispatch" : "shippable files changed";

  if (!force) {
    if (headTags.length > 0) {
      shouldRelease = false;
      reason = `HEAD is already tagged ${headTags[0]}`;
    } else {
      const changed = lastTag ? git(root, ["diff", "--name-only", `${lastTag}..HEAD`]) : git(root, ["ls-files"]);
      const shippable = changed.filter(affectsDesktopRelease);
      if (shippable.length === 0) {
        shouldRelease = false;
        reason = lastTag ? `no desktop, runtime, or app files changed since ${lastTag}` : "no shippable files found";
      } else {
        reason = `${shippable.length} shippable file(s) changed${lastTag ? ` since ${lastTag}` : ""}`;
      }
    }
  }

  console.log(JSON.stringify({ shouldRelease, version, packageVersion, reason }));
}

function setVersion(root: string, version: string): void {
  parseSemver(version);
  const pkgPath = join(root, "apps", "product", "desktop", "package.json");
  const raw = readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(raw) as { version: string };
  if (pkg.version === version) {
    console.log(`release: apps/product/desktop/package.json is already ${version}`);
    return;
  }
  const updated = raw.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${version}"`);
  if (updated === raw) throw new Error(`could not update "version" in ${pkgPath}`);
  writeFileSync(pkgPath, updated, "utf8");
  // The plugin's files, whose command is the one of their version (apps/product/command/plugin.ts).
  for (const path of git(root, ["ls-files", "plugin/*.json", "gemini-extension.json"])) {
    const at = join(root, path);
    writeFileSync(at, readFileSync(at, "utf8").replaceAll(`${pkg.version}"`, `${version}"`), "utf8");
  }
  console.log(`release: set apps/product/desktop/package.json version ${pkg.version} -> ${version}`);
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const rootArg = flagValue(args, "--root");
  const root = rootArg ? resolve(process.env.INIT_CWD ?? process.cwd(), rootArg) : DEFAULT_ROOT;
  try {
    if (command === "decide") {
      decide(root, args.includes("--force"), parseDate(flagValue(args, "--date")));
    } else if (command === "set-version") {
      const version = args[0];
      if (!version || version.startsWith("--")) throw new Error("usage: release.ts set-version <version> [--root <dir>]");
      setVersion(root, version);
    } else {
      throw new Error("usage: release.ts <decide | set-version> ...");
    }
  } catch (error) {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

/**
 * Antigravity's folder of files (`--gemini-dir`, the person's ~/.gemini) as
 * theirs but for their entry for the app (`server`) among its MCP servers, kept in the
 * app's folder `at`: a session's own server is then the app's only one.
 * Antigravity takes no server to leave out over ACP, and names one of the
 * same name a session brings apart from it (1.5.28). Each of their files and
 * folders is linked, its own data (`--app-data-dir`, sign-in and
 * conversations among it) reached by a path to theirs, so what it writes is
 * theirs; its list of servers is written whole, read again at each launch.
 * None where theirs has no such entry or cannot be read, where a path
 * from the one to theirs cannot be relative (another drive), or where the
 * folder cannot be made: Antigravity then has theirs as it is.
 */
export function geminiDir(at: string, home: string, server: string): { dir: string; appData: string } | undefined {
  const theirs = resolve(home, ".gemini");
  let config: unknown;
  try {
    const errors: ParseError[] = [];
    config = parseJsonc(readFileSync(join(theirs, "config", "mcp_config.json"), "utf8"), errors, { allowTrailingComma: true });
    if (errors.length) return undefined;
  } catch {
    return undefined;
  }
  const servers = (config as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers) || !(server in servers)) return undefined;
  const dir = resolve(at, "gemini");
  const appData = relative(dir, join(theirs, "antigravity-cli"));
  if (isAbsolute(appData)) return undefined;
  const { [server]: _, ...rest } = servers as Record<string, unknown>;
  const file = join(dir, "config", "mcp_config.json");
  const tmp = `${file}.${process.pid}`;
  const manifest = resolve(at, "gemini-copied.json");
  const wasCopied = readCopied(manifest);
  const nowCopied = new Set<string>();
  try {
    mirror(theirs, dir, "config", "", wasCopied, nowCopied);
    mirror(join(theirs, "config"), join(dir, "config"), "mcp_config.json", "config/", wasCopied, nowCopied);
    writeCopied(manifest, nowCopied);
    writeFileSync(tmp, `${JSON.stringify({ ...(config as object), mcpServers: rest }, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // Ignore filesystems without POSIX modes.
      }
    }
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
    return undefined;
  }
  return { dir, appData };
}

function readCopied(file: string): Set<string> {
  try {
    const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCopied(file: string, copied: ReadonlySet<string>): void {
  if (!copied.size) {
    rmSync(file, { force: true });
    return;
  }
  const tmp = `${file}.${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify([...copied].sort())}\n`);
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
  }
}

/**
 * `to` with a link to each of `from`'s entries but `except`, changed only
 * where it differs, as a running Antigravity reads it: a link (or Windows
 * fallback copy) to one gone is taken out, and what Antigravity made there
 * itself is left but where one of theirs of the name has come since.
 */
function mirror(from: string, to: string, except: string, prefix: string, wasCopied: ReadonlySet<string>, nowCopied: Set<string>) {
  mkdirSync(to, { recursive: true });
  const names = new Set(readdirSync(from).filter((n) => n !== except && statSync(join(from, n), { throwIfNoEntry: false }) !== undefined));
  for (const name of readdirSync(to)) {
    if (names.has(name) || name === except) continue;
    const at = join(to, name);
    if (lstatSync(at).isSymbolicLink() || wasCopied.has(`${prefix}${name}`)) unlinkSync(at);
  }
  for (const name of names) {
    if (link(join(from, name), join(to, name), wasCopied.has(`${prefix}${name}`))) nowCopied.add(`${prefix}${name}`);
  }
}

/** A link at `path` to `target`, where that is anything: a junction for a folder on Windows, which asks no rights of its user, and a copy of a file where a link to it is refused (returning true when copied). */
function link(target: string, path: string, previouslyCopied: boolean): boolean {
  const folder = statSync(target, { throwIfNoEntry: false })?.isDirectory();
  if (folder === undefined) return false;
  const was = lstatSync(path, { throwIfNoEntry: false });
  if (was?.isSymbolicLink() && same(path, target)) return false;
  if (!folder && previouslyCopied && was?.isFile() && sameBytes(path, target)) return true;
  if (was) rmSync(path, { recursive: !was.isSymbolicLink(), force: true });
  try {
    symlinkSync(target, path, folder ? "junction" : "file");
    return false;
  } catch (e) {
    if (folder) throw e;
    copyFileSync(target, path);
    return true;
  }
}

const same = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

const sameBytes = (a: string, b: string) => {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
};

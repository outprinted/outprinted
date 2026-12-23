import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { closeSync, existsSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";

/**
 * What the loader is told of a program or a library a runtime pack holds,
 * on macOS: Mach-O's load commands, read here wherever the pack
 * is checked, and written by Apple's install_name_tool where it is made,
 * on a Mac. A file names the folders its loader looks in (LC_RPATH, each
 * a command of its own), the libraries it loads, each by a path or by
 * `@rpath/`, `@loader_path/` (the file's own folder) or `@executable_path/`
 * (LC_LOAD_DYLIB and its weak, lazy, upward and re-exported kinds), and a
 * library its own name (LC_ID_DYLIB), which what links it then loads it
 * by. 64-bit files alone, as Apple Silicon's are, and a universal file's
 * every 64-bit slice. A file written is signed again, ad hoc: arm64 runs no
 * code whose signature its bytes no longer match; and given a UUID made of
 * its content first (`uuidFromContent`), since the linker's was made of the
 * names written over, the checkout's folders.
 */

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_RPATH = 0x8000001c;
const LC_ID_DYLIB = 0xd;
const LC_UUID = 0x1b;
const LC_CODE_SIGNATURE = 0x1d;
const LC_SEGMENT_64 = 0x19;
/** The commands that load a library by its name: LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB, LC_LAZY_LOAD_DYLIB, LC_LOAD_UPWARD_DYLIB. */
const LOADS = new Set([0xc, 0x80000018, 0x8000001f, 0x20, 0x80000023]);

/** A Mach-O file's names, as its load commands hold them: each slice's, once. */
export interface Loads {
  /** The folders its loader looks in for `@rpath/` (LC_RPATH). */
  rpaths: string[];
  /** The libraries it loads. */
  dylibs: string[];
  /** A library's own name, which what links against it loads it by. */
  id?: string;
}

/** The slices of a file that is Mach-O, 64-bit, by where each starts in it; none for any other file. */
function slices(bytes: Buffer): number[] {
  if (bytes.length < 32) return [];
  if (bytes.readUInt32LE(0) === MH_MAGIC_64) return [0];
  const magic = bytes.readUInt32BE(0);
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return [];
  const count = bytes.readUInt32BE(4);
  // A Java class file starts as a universal file does, its version where the count of slices is.
  if (count === 0 || count > 32) return [];
  const size = magic === FAT_MAGIC ? 20 : 32;
  return Array.from({ length: count }, (_, i) => {
    const at = 8 + i * size;
    return magic === FAT_MAGIC ? bytes.readUInt32BE(at + 8) : Number(bytes.readBigUInt64BE(at + 8));
  }).filter((at) => at + 32 <= bytes.length && bytes.readUInt32LE(at) === MH_MAGIC_64);
}

/** Whether the file starts as Mach-O does, 64-bit or universal, the kinds Apple silicon runs, read from its first bytes alone. */
export function looksMachO(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(8);
    if (readSync(fd, head, 0, 8, 0) < 8) return false;
    const be = head.readUInt32BE(0);
    return head.readUInt32LE(0) === MH_MAGIC_64 || be === FAT_MAGIC || be === FAT_MAGIC_64;
  } finally {
    closeSync(fd);
  }
}

/** A file's names, as its load commands hold them; null where it is no Mach-O file of 64 bits. */
export function loadsOf(file: string): Loads | null {
  if (!looksMachO(file)) return null;
  const bytes = readFileSync(file);
  const at = slices(bytes);
  if (!at.length) return null;
  const out: Loads = { rpaths: [], dylibs: [] };
  const text = (command: number, offset: number, size: number) => {
    const from = command + bytes.readUInt32LE(command + offset);
    const end = bytes.indexOf(0, from);
    return bytes.toString("utf8", from, end < 0 || end > command + size ? command + size : end);
  };
  for (const start of at) {
    let command = start + 32;
    for (let i = 0; i < bytes.readUInt32LE(start + 16); i++) {
      const cmd = bytes.readUInt32LE(command);
      const size = bytes.readUInt32LE(command + 4);
      if (cmd === LC_RPATH) out.rpaths.push(text(command, 8, size));
      else if (LOADS.has(cmd)) out.dylibs.push(text(command, 8, size));
      else if (cmd === LC_ID_DYLIB) out.id = text(command, 8, size);
      command += size;
    }
  }
  return { rpaths: [...new Set(out.rpaths)], dylibs: [...new Set(out.dylibs)], ...(out.id === undefined ? {} : { id: out.id }) };
}

/** Whether a name finds its file from where the file naming it is: by the folder of the file, the program's, or the search path. */
export const fromItsFolder = (name: string): boolean => /^@(loader_path|executable_path|rpath)(\/|$)/.test(name);

/** Whether a library's name is the system's own, which every Mac has where it names it (Apple's libraries and frameworks). */
export const ofTheSystem = (name: string): boolean => name.startsWith("/usr/lib/") || name.startsWith("/System/");

/**
 * A file's names written as `rewrite` makes each from the one there, where
 * that differs: an rpath made null is deleted. Then signed again, ad hoc.
 * Returns whether anything was written.
 */
export function rewriteLoads(file: string, rewrite: { rpath(name: string): string | null; dylib(name: string): string; id(name: string): string }): boolean {
  const was = loadsOf(file);
  if (!was) return false;
  const args: string[] = [];
  for (const name of was.rpaths) {
    const now = rewrite.rpath(name);
    if (now === null) args.push("-delete_rpath", name);
    else if (now !== name) args.push("-rpath", name, now);
  }
  for (const name of was.dylibs) {
    const now = rewrite.dylib(name);
    if (now !== name) args.push("-change", name, now);
  }
  if (was.id !== undefined && rewrite.id(was.id) !== was.id) args.push("-id", rewrite.id(was.id));
  if (!args.length) return false;
  // install_name_tool warns that it breaks the signature, which is made again next.
  execFileSync("/usr/bin/install_name_tool", [...args, file], { stdio: ["ignore", "ignore", "pipe"] });
  uuidFromContent(file);
  signAdHoc(file);
  return true;
}

/**
 * Each slice of a file given a UUID made of its content, and its debug map
 * beside it (`<file>.dSYM`, which a symbolizer matches to it by its UUID)
 * the same. The linker makes one of what it wrote, the folders of the
 * checkout it was built in among it; made again of what the pack holds, a
 * program built again unchanged is the same bytes in the next release. The
 * content is the slice to its signature, the UUID, the
 * signature's place and its segment's size (`__LINKEDIT`) left out, which
 * the signing to come writes.
 */
function uuidFromContent(file: string) {
  const bytes = readFileSync(file);
  const made = new Map<number, Buffer>();
  for (const start of slices(bytes)) {
    const commands = bytes.readUInt32LE(start + 16);
    let end = bytes.length;
    let uuid = -1;
    const blanks: Array<[number, number]> = [];
    let command = start + 32;
    for (let i = 0; i < commands; i++) {
      const cmd = bytes.readUInt32LE(command);
      if (cmd === LC_UUID) {
        uuid = command + 8;
        blanks.push([uuid, 16]);
      } else if (cmd === LC_CODE_SIGNATURE) {
        end = start + bytes.readUInt32LE(command + 8);
        blanks.push([command + 8, 8]);
      } else if (cmd === LC_SEGMENT_64 && bytes.toString("latin1", command + 8, command + 24).replace(/\0+$/, "") === "__LINKEDIT") {
        blanks.push([command + 32, 8], [command + 48, 8]);
      }
      command += bytes.readUInt32LE(command + 4);
    }
    if (uuid < 0) continue;
    const content = Buffer.from(bytes.subarray(start, end));
    for (const [at, size] of blanks) content.fill(0, at - start, at - start + size);
    const id = createHash("sha256").update(content).digest().subarray(0, 16);
    // A UUID of RFC 4122's name-based kind, as the linker's.
    id[6] = (id[6]! & 0x0f) | 0x50;
    id[8] = (id[8]! & 0x3f) | 0x80;
    id.copy(bytes, uuid);
    made.set(bytes.readUInt32LE(start + 4), id);
  }
  if (!made.size) return;
  writeFileSync(file, bytes);
  const map = join(`${file}.dSYM`, "Contents", "Resources", "DWARF", basename(file));
  if (!existsSync(map)) return;
  const debug = readFileSync(map);
  for (const start of slices(debug)) {
    const id = made.get(debug.readUInt32LE(start + 4));
    let command = start + 32;
    for (let i = 0; id && i < debug.readUInt32LE(start + 16); i++) {
      if (debug.readUInt32LE(command) === LC_UUID) id.copy(debug, command + 8);
      command += debug.readUInt32LE(command + 4);
    }
  }
  writeFileSync(map, debug);
}

/** A program or a library signed ad hoc, as its linker signs one: what an arm64 Mac runs. */
const signAdHoc = (file: string): void => void execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", file], { stdio: ["ignore", "ignore", "pipe"] });

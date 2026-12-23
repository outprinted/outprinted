import { closeSync, openSync, readFileSync, readSync, writeSync } from "node:fs";

/**
 * The search paths of a program or a library a runtime pack holds,
 * read and written where they are in the file: ELF's, 64-bit and
 * little-endian, as Linux's on x86-64 and arm64 are. The search path is
 * the string DT_RUNPATH (or the older DT_RPATH) names in the dynamic string
 * table, the folders the loader looks in for what the file needs, each
 * separated by ':'. A string written anew is no longer than the one it
 * replaces, and is written only where no other name the file holds is kept
 * inside it: a linker keeps a name that is the end of another as that end.
 */

const DT_NEEDED = 1n;
const DT_STRTAB = 5n;
const DT_SONAME = 14n;
const DT_RPATH = 15n;
const DT_RUNPATH = 29n;
const DT_AUXILIARY = 0x7ffffffdn;
const DT_FILTER = 0x7fffffffn;
/** The dynamic entries whose value is a name in the string table. */
const NAMED = [DT_NEEDED, DT_SONAME, DT_RPATH, DT_RUNPATH, DT_AUXILIARY, DT_FILTER];
const SHT_DYNSYM = 11;
const SHT_GNU_VERDEF = 0x6ffffffd;
const SHT_GNU_VERNEED = 0x6ffffffe;

/** A search path of a file: where its string is in the file, and the string. */
export interface SearchPath {
  at: number;
  text: string;
}

interface Read {
  bytes: Buffer;
  /** Where the dynamic string table is in the file. */
  table: number;
  paths: SearchPath[];
}

/** An ELF file's dynamic string table and its search paths; null where it is no such ELF, or has no search path. */
function read(file: string): Read | null {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(64);
    if (readSync(fd, head, 0, 64, 0) < 64 || head.readUInt32BE(0) !== 0x7f454c46 || head[4] !== 2 || head[5] !== 1) return null;
  } finally {
    closeSync(fd);
  }
  const bytes = readFileSync(file);
  const phoff = Number(bytes.readBigUInt64LE(0x20));
  const phentsize = bytes.readUInt16LE(0x36);
  const segments = Array.from({ length: bytes.readUInt16LE(0x38) }, (_, i) => {
    const at = phoff + i * phentsize;
    return { type: bytes.readUInt32LE(at), offset: Number(bytes.readBigUInt64LE(at + 8)), vaddr: Number(bytes.readBigUInt64LE(at + 16)), size: Number(bytes.readBigUInt64LE(at + 32)) };
  });
  const dynamic = segments.find((s) => s.type === 2);
  if (!dynamic) return null;
  const entries: Array<{ tag: bigint; value: bigint }> = [];
  for (let at = dynamic.offset; at + 16 <= dynamic.offset + dynamic.size; at += 16) {
    const tag = bytes.readBigInt64LE(at);
    if (tag === 0n) break;
    entries.push({ tag, value: bytes.readBigUInt64LE(at + 8) });
  }
  const strtab = entries.find((e) => e.tag === DT_STRTAB);
  const named = entries.filter((e) => e.tag === DT_RUNPATH || e.tag === DT_RPATH);
  if (!strtab || !named.length) return null;
  const v = Number(strtab.value);
  const load = segments.find((s) => s.type === 1 && s.vaddr <= v && v < s.vaddr + s.size);
  if (!load) throw new Error(`${file}: its string table is in no segment it loads`);
  const table = v - load.vaddr + load.offset;
  const paths = named.map((e) => {
    const at = table + Number(e.value);
    return { at, text: bytes.toString("utf8", at, bytes.indexOf(0, at)) };
  });
  return { bytes, table, paths };
}

/** Every name the file keeps in its dynamic string table, by where it starts in the file: its dynamic entries', its symbols' and its versions'. Needs the file's section headers, which strip keeps. */
function namesIn(file: string, { bytes, table }: Read): Set<number> {
  const at = new Set<number>();
  const shoff = Number(bytes.readBigUInt64LE(0x28));
  const shentsize = bytes.readUInt16LE(0x3a);
  const shnum = bytes.readUInt16LE(0x3c);
  if (!shoff || !shnum) throw new Error(`${file}: it has no section headers, so the names it keeps cannot be read`);
  const sections = Array.from({ length: shnum }, (_, i) => {
    const h = shoff + i * shentsize;
    return { type: bytes.readUInt32LE(h + 4), offset: Number(bytes.readBigUInt64LE(h + 24)), size: Number(bytes.readBigUInt64LE(h + 32)), link: bytes.readUInt32LE(h + 40), info: bytes.readUInt32LE(h + 44), entsize: Number(bytes.readBigUInt64LE(h + 56)) };
  });
  const ofTable = (s: (typeof sections)[number]) => sections[s.link]?.offset === table;
  for (const s of sections) {
    if (!ofTable(s)) continue;
    if (s.type === SHT_DYNSYM) for (let e = s.offset; e + s.entsize <= s.offset + s.size; e += s.entsize) at.add(table + bytes.readUInt32LE(e));
    if (s.type === SHT_GNU_VERDEF)
      for (let d = s.offset, n = 0; n < s.info; n++) {
        for (let a = d + bytes.readUInt32LE(d + 12), k = 0; k < bytes.readUInt16LE(d + 6); k++) {
          at.add(table + bytes.readUInt32LE(a));
          a += bytes.readUInt32LE(a + 4);
        }
        d += bytes.readUInt32LE(d + 16);
      }
    if (s.type === SHT_GNU_VERNEED)
      for (let d = s.offset, n = 0; n < s.info; n++) {
        at.add(table + bytes.readUInt32LE(d + 4));
        for (let a = d + bytes.readUInt32LE(d + 8), k = 0; k < bytes.readUInt16LE(d + 2); k++) {
          at.add(table + bytes.readUInt32LE(a + 8));
          a += bytes.readUInt32LE(a + 12);
        }
        d += bytes.readUInt32LE(d + 12);
      }
  }
  const phoff = Number(bytes.readBigUInt64LE(0x20));
  const phentsize = bytes.readUInt16LE(0x36);
  for (let i = 0; i < bytes.readUInt16LE(0x38); i++) {
    const p = phoff + i * phentsize;
    if (bytes.readUInt32LE(p) !== 2) continue;
    const offset = Number(bytes.readBigUInt64LE(p + 8));
    for (let e = offset; e + 16 <= offset + Number(bytes.readBigUInt64LE(p + 32)); e += 16) {
      const tag = bytes.readBigInt64LE(e);
      if (tag === 0n) break;
      if (NAMED.includes(tag)) at.add(table + Number(bytes.readBigUInt64LE(e + 8)));
    }
  }
  return at;
}

/** A file's search paths; none for a file that is no such ELF. */
export const searchPaths = (file: string): SearchPath[] => read(file)?.paths ?? [];

/**
 * Each of a file's search paths written as `rewrite` makes it from the one
 * there, where that differs: no longer than it, and only where no other
 * name of the file is kept inside it. Returns how many were written.
 */
export function rewriteSearchPaths(file: string, rewrite: (text: string) => string): number {
  const was = read(file);
  if (!was) return 0;
  let names: Set<number> | undefined;
  let written = 0;
  for (const { at, text } of was.paths) {
    const now = rewrite(text);
    if (now === text) continue;
    const length = Buffer.byteLength(text);
    if (Buffer.byteLength(now) > length) throw new Error(`${file}: its search path ${text} is shorter than ${now}, which would not fit where it is`);
    names ??= namesIn(file, was);
    for (const name of names) if (name > at && name < at + length) throw new Error(`${file}: another name is kept inside its search path ${text}, which cannot be written over`);
    const fd = openSync(file, "r+");
    try {
      const bytes = Buffer.alloc(length);
      bytes.write(now);
      writeSync(fd, bytes, 0, length, at);
    } finally {
      closeSync(fd);
    }
    written++;
  }
  return written;
}

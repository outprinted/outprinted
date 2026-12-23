import { crc32 } from "node:zlib";

/**
 * Zip archives written with Node's own deflate (`CompressionStream`, which
 * runs off the main thread) and CRC-32 checksum: each file deflated, its name
 * UTF-8.
 */

/** Bytes through a stream of the platform's (CompressionStream), whole. */
async function through(stream: CompressionStream, bytes: Uint8Array): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  void writer.write(bytes as Uint8Array<ArrayBuffer>).then(() => writer.close());
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

/** Byte arrays one after another. */
function joined(pieces: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pieces) out.set(p, at), (at += p.length);
  return out;
}

/** The files as an archive, in their order, each deflated, dated `mtime` (ms since 1970, to two seconds), now where none is given. */
export async function zip(files: Array<{ name: string; data: string | Uint8Array }>, mtime = Date.now()): Promise<Uint8Array> {
  const d = new Date(mtime);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const pieces: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let at = 0;
  for (const f of files) {
    const data = typeof f.data === "string" ? new TextEncoder().encode(f.data) : f.data;
    const name = new TextEncoder().encode(f.name);
    const packed = await through(new CompressionStream("deflate-raw"), data);
    const head = (size: number) => {
      const h = new DataView(new ArrayBuffer(size));
      h.setUint16(size === 30 ? 4 : 6, 20, true);
      h.setUint16(size === 30 ? 6 : 8, /[^\x00-\x7f]/.test(f.name) ? 0x800 : 0, true);
      h.setUint16(size === 30 ? 8 : 10, 8, true);
      h.setUint16(size === 30 ? 10 : 12, time, true);
      h.setUint16(size === 30 ? 12 : 14, date, true);
      h.setUint32(size === 30 ? 14 : 16, crc32(data), true);
      h.setUint32(size === 30 ? 18 : 20, packed.length, true);
      h.setUint32(size === 30 ? 22 : 24, data.length, true);
      h.setUint16(size === 30 ? 26 : 28, name.length, true);
      return h;
    };
    const local = head(30);
    local.setUint32(0, 0x04034b50, true);
    const central = head(46);
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    central.setUint32(42, at, true);
    pieces.push(new Uint8Array(local.buffer), name, packed);
    directory.push(new Uint8Array(central.buffer), name);
    at += 30 + name.length + packed.length;
  }
  const size = directory.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, at, true);
  return joined([...pieces, ...directory, new Uint8Array(end.buffer)]);
}

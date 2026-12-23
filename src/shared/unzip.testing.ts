/**
 * A zip read back, as a test reads one: the files the engine writes (a
 * 3MF, a Bambu project) and a project's download (zip.ts), a zip of
 * another's making where its files are stored or deflated, on the
 * platform's own inflate (DecompressionStream).
 */

/** Bytes inflated, whole. */
const inflated = async (bytes: Uint8Array): Promise<Uint8Array> => new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());

/** An archive's files, by name, in the order its directory has them, those `wanted` alone where it is given; none where the bytes are no zip. */
export async function unzip(bytes: Uint8Array, wanted: (name: string) => boolean = () => true): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  while (e >= 0 && view.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) return out;
  let o = view.getUint32(e + 16, true);
  for (let k = 0, count = view.getUint16(e + 10, true); k < count; k++) {
    if (o + 46 > bytes.length || view.getUint32(o, true) !== 0x02014b50) return out;
    const method = view.getUint16(o + 10, true), packed = view.getUint32(o + 20, true);
    const length = view.getUint16(o + 28, true), local = view.getUint32(o + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(o + 46, o + 46 + length));
    o += 46 + length + view.getUint16(o + 30, true) + view.getUint16(o + 32, true);
    if (!wanted(name)) continue;
    const at = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(at, at + packed);
    if (method === 0) out.set(name, data.slice());
    else if (method === 8) out.set(name, await inflated(data));
  }
  return out;
}

/** One text entry of an archive by name (a 3MF's model, a slicer's own config beside it), or null where it has none or the bytes are no zip. */
export async function entryText(bytes: Uint8Array, name: string): Promise<string | null> {
  const entry = (await unzip(bytes, (n) => n === name)).get(name);
  return entry ? new TextDecoder().decode(entry) : null;
}

/**
 * Values as bytes, for the wire to the engine: a job's arguments and what it
 * made, the typed arrays of a mesh carried as their bytes. No classes but
 * these, no functions, no cycles, a value shared twice sent twice. The bytes:
 * four of the length of a JSON text, big-endian; the text; then the binary
 * parts one after another. In the text a value JSON cannot say is an object
 * with one key no other object has, `\u0000`, naming what it is: a typed array
 * or an ArrayBuffer by where its bytes are among the parts, `undefined`, or a
 * number JSON has no word for. Anything else — a bigint, a map, an object of a
 * class — is refused, as the engine reads none of them
 * (engine/core/values.cpp).
 */

const TAG = "\u0000";

const VIEWS = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array } as const;
type ViewName = keyof typeof VIEWS;

const viewName = (v: ArrayBufferView): ViewName | "DataView" => {
  if (v instanceof DataView) return "DataView";
  for (const name of Object.keys(VIEWS) as ViewName[]) if (v instanceof VIEWS[name]) return name;
  throw new Error(`a ${v.constructor.name} cannot be sent`);
};

export function encode(value: unknown): Uint8Array {
  const parts: Uint8Array[] = [];
  let at = 0;
  const part = (bytes: Uint8Array) => {
    parts.push(bytes);
    at += bytes.byteLength;
    return { o: at - bytes.byteLength, n: bytes.byteLength };
  };
  const walk = (v: unknown): unknown => {
    switch (typeof v) {
      case "undefined":
        return { [TAG]: "undefined" };
      case "number":
        return Number.isFinite(v) && !Object.is(v, -0) ? v : { [TAG]: "number", v: Object.is(v, -0) ? "-0" : String(v) };
      case "string":
      case "boolean":
        return v;
      case "object": {
        if (v === null) return null;
        if (ArrayBuffer.isView(v)) return { [TAG]: viewName(v), ...part(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
        if (v instanceof ArrayBuffer) return { [TAG]: "ArrayBuffer", ...part(new Uint8Array(v)) };
        if (Array.isArray(v)) return v.map(walk);
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) throw new Error(`a ${(v as object).constructor?.name ?? "value"} cannot be sent`);
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
      }
      default:
        throw new Error(`a ${typeof v} cannot be sent`);
    }
  };
  const text = new TextEncoder().encode(JSON.stringify(walk(value)));
  const out = new Uint8Array(4 + text.byteLength + at);
  new DataView(out.buffer).setUint32(0, text.byteLength);
  out.set(text, 4);
  let to = 4 + text.byteLength;
  for (const p of parts) {
    out.set(p, to);
    to += p.byteLength;
  }
  return out;
}

export function decode(bytes: Uint8Array): unknown {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  const parts = 4 + length;
  /** A part's bytes, copied, so a view starts where its kind needs it to and holds no more than its own: a Buffer's `slice` copies nothing. */
  const bytesAt = (o: number, n: number) => new Uint8Array(bytes.subarray(parts + o, parts + o + n));
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    if (!(TAG in o)) return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, walk(x)]));
    const kind = o[TAG] as string;
    if (kind === "undefined") return undefined;
    if (kind === "number") return Number(o.v);
    const raw = bytesAt(o.o as number, o.n as number);
    if (kind === "ArrayBuffer") return raw.buffer;
    if (kind === "DataView") return new DataView(raw.buffer);
    const View = VIEWS[kind as ViewName];
    if (!View) throw new Error(`no such kind of value: ${kind}`);
    return new View(raw.buffer);
  };
  return walk(JSON.parse(new TextDecoder().decode(bytes.subarray(4, parts))));
}

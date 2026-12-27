/**
 * A part published from the app to the site, what the app sends
 * (src/commands/publish.ts) and the site's Worker keeps and serves, which
 * both read here. A page is a frozen
 * copy of the part as it was built on the person's computer: nothing is
 * built where it is kept. Its program goes only when the person ticks
 * "Share its program", its request only when they tick "Show the request",
 * and it is found at /parts only when they tick "List it in Parts".
 */

/** The files of a published part, by the name the site keeps each under, and what each is. */
export const PUBLISHED_FILES = {
  "part.json": "application/json; charset=utf-8",
  "part.glb": "model/gltf-binary",
  "part.stl": "model/stl",
  "part.3mf": "model/3mf",
  /** Exact B-Rep CAD solid; optional (absent from older published parts or parts whose STEP exceeds the upload budget). */
  "part.step": "model/step",
  "part.png": "image/png",
  "og.png": "image/png",
  /** Native viewport mesh (`src/cad/mesh/meshbin.ts`) with B-Rep edges, exact face groups, and finishes; absent from older published parts. */
  "part.mesh": "application/octet-stream",
  /** Native viewport mesh with bought hardware drawn in place; present only when the part declares bought hardware. */
  "hardware.mesh": "application/octet-stream",
  /** Precomputed Parts Tree, explode maps, motion keyframes, and `printed()` layout poses (`PublishedScene`). */
  "scene.json": "application/json; charset=utf-8",
  /** The project's files as JSON (`PublishedProgram`), only when the program is shared. */
  "program.json": "application/json; charset=utf-8",
} as const;

export type PublishedFile = keyof typeof PUBLISHED_FILES;

/**
 * The files every published part has; STEP, native meshes, scene.json, and program.json are optional.
 * @public the site takes no part without them.
 */
export const PUBLISHED_NEEDED: readonly PublishedFile[] = ["part.json", "part.glb", "part.stl", "part.3mf", "part.png", "og.png"];

/** Whether `bytes` starts with the ISO 10303-21 STEP header. */
export function isStepFile(bytes: Uint8Array): boolean {
  if (bytes.length < 13) return false;
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 64)).replace(/^\uFEFF/, "").trimStart();
  return head.startsWith("ISO-10303-21;");
}

/** What others may do with a published part, by the word part.json says, in the words the dialog and the page show. */
export const LICENSES = {
  "cc-by-4.0": { short: "Use and change it, with credit", name: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
  "cc-by-sa-4.0": { short: "Use and change it, with credit, sharing alike", name: "CC BY-SA 4.0", url: "https://creativecommons.org/licenses/by-sa/4.0/" },
  "cc-by-nc-4.0": { short: "Use and change it, with credit, not to sell", name: "CC BY-NC 4.0", url: "https://creativecommons.org/licenses/by-nc/4.0/" },
  "cc0-1.0": { short: "Anything, no credit needed", name: "CC0 1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/" },
  "all-rights-reserved": { short: "Look and print it for themselves only", name: "All rights reserved", url: "" },
} as const;

export type License = keyof typeof LICENSES;

export const DEFAULT_LICENSE: License = "cc-by-4.0";

/** What a published part is for, by the word part.json says, in the words the dialog and /parts show: a fixed list, so the gallery filters by one. */
export const CATEGORIES = {
  storage: "Storage and organizing",
  home: "Home",
  kitchen: "Kitchen",
  workshop: "Tools and workshop",
  gadgets: "Phones and gadgets",
  mounts: "Mounts and holders",
  repairs: "Spare parts and repairs",
  mechanisms: "Mechanisms",
  outdoor: "Garden and outdoor",
  vehicles: "Bikes and cars",
  toys: "Toys and games",
  decor: "Art and decor",
  other: "Other",
} as const;

export type Category = keyof typeof CATEGORIES;

/** One slider of a shared program, as the part's page lists it: what opening the part in the app lets a person turn. */
export interface PublishedSlider {
  /** The setting's name in main.py. */
  name: string;
  /** What the panel calls it. */
  heading: string;
  /** Its value as published, written out with its unit ("100 mm", "2", "yes"). */
  value: string;
  /** Its range, where it has one ("96 to 110 mm"). */
  range?: string;
}

/** What a published part's part.json says. */
export interface PublishedPart {
  format: 2;
  /** The part's name, as the page heads it. */
  name: string;
  /** Its size in millimeters across, deep and tall, as it is built. */
  size: [number, number, number];
  /** How many separate pieces it prints as. */
  pieces: number;
  /** The colors of its filaments, as #rrggbb. */
  filaments: string[];
  /** The request it started from, as the person chose to show it (edited or not); absent when they did not. */
  request?: string;
  /** Found at /parts, not only by its link. */
  listed: boolean;
  license: License;
  /** What it is for, as its publisher picked; absent from a part an app before categories published. */
  category?: Category;
  /** The program's sliders, when program.json is shared; empty when it is not, or has none. */
  sliders: PublishedSlider[];
  /** The app's version that published it. */
  app: string;
}

/** A shared program: the files of the part's project, each by its path from the project's folder, text as text and anything else as base64. */
export interface PublishedProgram {
  format: 1;
  files: Array<{ path: string; text?: string; base64?: string }>;
}

/** The most all of a published part's files may be, together. */
export const PUBLISHED_MOST = 40 * 1024 * 1024;

/** The most a shared program's files may be, together, as program.json. */
export const PROGRAM_MOST = 8 * 1024 * 1024;

/** The longest a published part's name may be. */
export const PUBLISHED_NAME_MOST = 120;

/** The longest a request shown on a part's page may be. */
export const REQUEST_MOST = 4000;

const ID = "[A-HJ-NP-Za-km-z2-9]{10}";

/** A published part's id, the last part of its address: ten letters and digits, of an alphabet with none that read as another (no 0, O, 1, l or I). */
export const PUBLISHED_ID = new RegExp(`^${ID}$`);

/** Where a published part's page is, under the site's origin. */
export const publishedPage = (site: string, id: string) => `${site}/p/${id}`;

/** A published part's id, from its page's address as a person pastes it, with or without the site's origin; undefined where it is none. */
export function publishedIdOf(link: string): string | undefined {
  return new RegExp(`(?:^|/p/)(${ID})(?:[/?#]|$)`).exec(link.trim())?.[1];
}

/** part.json read and checked, as both ends hold it; undefined where it says anything else. */
export function readPublishedPart(text: string): PublishedPart | undefined {
  let part: Partial<PublishedPart>;
  try {
    part = JSON.parse(text) as Partial<PublishedPart>;
  } catch {
    return undefined;
  }
  if (!part || typeof part !== "object" || part.format !== 2) return undefined;
  const { name, size, pieces, filaments, request, listed, license, category, sliders, app } = part;
  if (typeof name !== "string" || !name.trim() || name.length > PUBLISHED_NAME_MOST) return undefined;
  if (!Array.isArray(size) || size.length !== 3 || !size.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return undefined;
  if (typeof pieces !== "number" || !Number.isInteger(pieces) || pieces < 1 || pieces > 10_000) return undefined;
  if (!Array.isArray(filaments) || filaments.length > 32 || !filaments.every((c) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c))) return undefined;
  if (request !== undefined && (typeof request !== "string" || !request.trim() || request.length > REQUEST_MOST)) return undefined;
  if (typeof listed !== "boolean" || typeof license !== "string" || !Object.hasOwn(LICENSES, license)) return undefined;
  if (category !== undefined && (typeof category !== "string" || !Object.hasOwn(CATEGORIES, category))) return undefined;
  if (typeof app !== "string" || app.length > 40) return undefined;
  if (!Array.isArray(sliders) || sliders.length > 200) return undefined;
  const short = (v: unknown, most: number) => typeof v === "string" && v.length > 0 && v.length <= most;
  for (const s of sliders as Array<Partial<PublishedSlider>>) {
    if (!s || !short(s.name, 120) || !short(s.heading, 200) || !short(s.value, 200) || (s.range !== undefined && !short(s.range, 200))) return undefined;
  }
  return {
    format: 2,
    name: name.trim(),
    size: size as [number, number, number],
    pieces,
    filaments: filaments.map((c) => c.toLowerCase()),
    ...(request === undefined ? {} : { request: request.trim() }),
    listed,
    license: license as License,
    ...(category === undefined ? {} : { category }),
    sliders: (sliders as PublishedSlider[]).map(({ name: n, heading, value, range }) => ({ name: n, heading, value, ...(range === undefined ? {} : { range }) })),
    app,
  };
}

/**
 * Files a shared program never carries: compiled code and native libraries,
 * which Python runs as it finds them beside main.py, and which no one can
 * read first. Python and simulation script files must be UTF-8 text (never
 * base64-encoded), for the same reason.
 */
export const UNSHARED = /\.(pyc|pyo|pyd|so|dll|dylib)$/i;
export const PYTHON = /\.(?:pyi?|m?js|cjs|ts)$/i;

/** program.json read and checked: its files, each at a safe relative path, its Python/JS scripts as text and nothing compiled; undefined where it is anything else. */
export function readPublishedProgram(text: string): PublishedProgram | undefined {
  let program: Partial<PublishedProgram>;
  try {
    program = JSON.parse(text) as Partial<PublishedProgram>;
  } catch {
    return undefined;
  }
  if (!program || program.format !== 1 || !Array.isArray(program.files) || program.files.length === 0 || program.files.length > 2000) return undefined;
  const seen = new Set<string>();
  for (const f of program.files) {
    if (!f || typeof f !== "object" || !safeProjectPath(f.path) || seen.has(f.path)) return undefined;
    seen.add(f.path);
    if ((typeof f.text === "string") === (typeof f.base64 === "string")) return undefined;
    if (UNSHARED.test(f.path) || (typeof f.base64 === "string" && (PYTHON.test(f.path) || f.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.base64)))) return undefined;
  }
  if (!seen.has("main.py")) return undefined;
  return { format: 1, files: program.files.map((f) => (typeof f.text === "string" ? { path: f.path, text: f.text } : { path: f.path, base64: f.base64 as string })) };
}

/** A path inside a project, as a shared program or a kit may carry one: forward slashes, no `..`, no leading slash or drive, no hidden or control characters. */
export function safeProjectPath(path: unknown): path is string {
  if (typeof path !== "string" || !path || path.length > 300) return false;
  if (/[\\:\0-\x1f\x7f]/.test(path) || path.startsWith("/")) return false;
  return path.split("/").every((p) => p.length > 0 && p !== "." && p !== ".." && !p.startsWith("."));
}

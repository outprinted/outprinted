import { z } from "zod";
import { inBox } from "../cad/jobs";
import { triangles } from "../cad/state";
import { documentExists, getSession, rehydrate, type Session, settled, withDocument } from "../document/session";
import { isStale } from "../engine/build/state";
import { brand } from "../shared/built";
import { KIT_ASK_LONGEST, KIT_ASKS_MOST, KIT_FILE, KIT_FILES_MOST, KIT_MOST, KIT_NAME_LONGEST, KIT_SLUG, KIT_SUMMARY_LONGEST, type KitFiles, type KitInstalled, type KitListed, type KitSent, type KitShown, kitCredit, kitNamed, kitPage, kitsCredited } from "../shared/kits";
import { type License, LICENSES, safeProjectPath } from "../shared/published";
import { REACH_WORDS, type ReachKind, type Reaches, reachesOf, takenModule } from "../shared/reaches";
import type { Files } from "../store/files";
import { filesOf } from "../store/project";
import { type Command, type Doc, OK, refused, type Result } from "./commands";
import { changeFiles, standing } from "./draft";
import { pictureAt } from "./open";
import { builtNow, firstRequest, once, stillBuilt } from "./publish";
import { hostOf, jsonDigest, siteOrigin, stagedReads, toSite, type Unasked, withSiteDb } from "./site";

/**
 * Kits (src/shared/kits.ts says what one is): the site's list of them, kept
 * on this computer and asked of the site again as it is used (hourly for
 * the agent, every few minutes as the person opens Kits, and after they
 * publish one), so a search, the person's or the agent's (`library_docs`),
 * sends nothing off the computer; a kit read before it is installed — its
 * files at its newest version, their digest, and what their code reaches —
 * and installed into the part from that very read, under
 * `<slug>/` beside main.py, where the build's runner imports from, with its
 * line in SOURCES.md (`kitCredit`): a version of the part, so Undo takes it
 * back, or the part's unbuilt work where it has some, as any file added then
 * is. An update is the same, and removing a kit takes its folder and its
 * line. The person installs a kit from Kits, where they read what its code
 * reaches and the code itself (src/ui/workbench/Kits.tsx), since a read of
 * code's text is no proof of what it does; their click installs the very
 * files Kits showed them (`readShown`). The agent puts a kit in with
 * `offer_kit`: at once only where the person trusted that very code
 * already — they installed that version on this computer, its files the
 * same to the byte, or the site's owner vetted it (`KitListed.vetted`) —
 * unless they asked to be asked first (`trustOf`); otherwise it is put in
 * front of the person, to install from Kits or not. Publishing a kit, from
 * a package folder of the part, is the person's own act, as publishing a
 * part is.
 */

const HOUR = 60 * 60 * 1000;

const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === "string");
const KINDS: Array<keyof Reaches> = ["draws", "files", "internet", "programs", "hidden", "missing"];

/** One kit of the site's list, checked; undefined where it says anything else. */
function listedOf(x: unknown): KitListed | undefined {
  const k = (x && typeof x === "object" ? x : {}) as Partial<Record<keyof KitListed, unknown>>;
  const reaches = (k.reaches && typeof k.reaches === "object" ? k.reaches : {}) as Record<string, unknown>;
  if (typeof k.slug !== "string" || !KIT_SLUG.test(k.slug) || typeof k.name !== "string" || typeof k.summary !== "string" || !strings(k.asks)) return undefined;
  if (typeof k.license !== "string" || !Object.hasOwn(LICENSES, k.license) || typeof k.author !== "string" || typeof k.version !== "number" || !KINDS.every((kind) => strings(reaches[kind]))) return undefined;
  return {
    slug: k.slug,
    name: k.name.slice(0, KIT_NAME_LONGEST),
    summary: k.summary.slice(0, KIT_SUMMARY_LONGEST),
    asks: k.asks.slice(0, KIT_ASKS_MOST),
    license: k.license as License,
    author: k.author,
    version: k.version,
    reaches: Object.fromEntries(KINDS.map((kind) => [kind, reaches[kind]])) as unknown as Reaches,
    installs: typeof k.installs === "number" ? k.installs : 0,
    updated: typeof k.updated === "string" ? k.updated : "",
    ...(typeof k.vetted === "number" && Number.isInteger(k.vetted) ? { vetted: k.vetted } : {}),
  };
}

const keptAt = (site: string) => withSiteDb((d) => d.prepare("SELECT list, at FROM kits WHERE site = ?").get(site) as { list: string; at: number } | undefined);

/** The site's list of kits as this computer keeps it, never asked of the site: what a part's Files says of its kits. */
export function keptKits(): KitListed[] {
  const site = siteOrigin();
  const kept = site ? keptAt(site) : undefined;
  return kept ? (JSON.parse(kept.list) as KitListed[]) : [];
}

/** How old a copy Kits shows when the person opens it: they came to look, and a kit published minutes ago, their own among them, should be there. */
export const LOOKED_AT = 5 * 60 * 1000;

/** The site's list of kits as this computer keeps it, and when it was asked of the site; asked again where the copy is older than `fresh` (an hour as the agent searches it), and kept as it was where the site cannot be reached. */
export async function kitList(fresh = HOUR): Promise<{ kits: KitListed[]; at: number | null; refused?: string }> {
  const site = siteOrigin();
  if (!site) return { kits: [], at: null, refused: "this app names no site to find kits on" };
  const kept = keptAt(site);
  const copy = kept ? (JSON.parse(kept.list) as KitListed[]) : [];
  if (kept && Date.now() - kept.at < fresh) return { kits: copy, at: kept.at };
  const answer = await toSite("/api/kits", { site });
  if ("refused" in answer || !answer.ok || !Array.isArray(answer.said.kits)) {
    const why = "refused" in answer ? answer.refused : `${hostOf(site)} did not give its kits: ${answer.error}`;
    return { kits: copy, at: kept?.at ?? null, refused: why };
  }
  const kits = (answer.said.kits as unknown[]).flatMap((k) => listedOf(k) ?? []);
  const at = Date.now();
  withSiteDb((d) => d.prepare("INSERT OR REPLACE INTO kits (site, list, at) VALUES (?, ?, ?)").run(site, JSON.stringify(kits), at));
  return { kits, at };
}

const QUIET = new Set(["a", "an", "the", "for", "with", "and", "of", "to", "in", "on", "my", "me", "i", "it", "that", "this", "some", "make", "want", "need"]);
const wordsOf = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !QUIET.has(w));
/** One word meets another where they are the same, or one starts the other ("bin", "bins"). */
const meets = (w: string, of: string[]) => of.some((o) => o === w || (Math.min(o.length, w.length) >= 3 && (o.startsWith(w) || w.startsWith(o))));

/** The kits a request finds, best first: by the words of their name, the requests they suggest and their summary; every kit for no words, as the site lists them. */
export function searchKits(kits: readonly KitListed[], query: string): KitListed[] {
  const words = wordsOf(query);
  if (!words.length) return [...kits];
  return kits
    .map((k) => {
      const name = wordsOf(`${k.name} ${k.slug.replaceAll("_", " ")}`);
      const asks = wordsOf(k.asks.join(" "));
      const summary = wordsOf(k.summary);
      return { k, score: words.reduce((n, w) => n + (meets(w, name) ? 3 : 0) + (meets(w, asks) ? 2 : 0) + (meets(w, summary) ? 1 : 0), 0) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.k.installs - a.k.installs)
    .map((x) => x.k);
}

const decoded = (body: Uint8Array | undefined) => (body ? new TextDecoder().decode(body) : "");

/** The kits a project has installed: those SOURCES.md credits whose folder is there. */
export function kitsIn(files: Files): Array<{ slug: string; version: number }> {
  return kitsCredited(decoded(files.get("SOURCES.md"))).filter((k) => files.has(`${k.slug}/__init__.py`));
}

/** What a kit's code reaches beyond drawing, in the words the dialogs use, most worrying first: empty for one that only draws. */
const reachWords = (r: Reaches): string[] => (Object.keys(REACH_WORDS) as ReachKind[]).flatMap((k) => (r[k].length ? [`${REACH_WORDS[k].toLowerCase()} (${r[k].join(", ")})`] : []));

/** A kit as read for its install: the site it is of, the site's word on it, its files at one version and their digest, what their code reaches, and its picture. */
export interface KitRead {
  site: string;
  kit: KitListed;
  version: number;
  files: KitFiles["files"];
  /** `kitDigest` of the files: what the person read in Kits is what their click installs, and what they trust. */
  digest: string;
  reaches: Reaches;
  picture?: string;
  at: number;
}

/** What Kits read for the person, by the site and the kit's name, for the click that installs it: held an hour. */
const reads = stagedReads<KitRead>("kit-reads", HOUR);
const readKey = (site: string, slug: string) => `${site}\0${slug}`;

/** The site's word on one kit as it is now, not as this computer's copy of the list says it. */
async function kitNow(site: string, slug: string): Promise<KitListed | Unasked> {
  if (!KIT_SLUG.test(slug)) return { refused: `${slug} is not a kit's name` };
  const about = await toSite(`/api/kits/${slug}`, { site });
  if ("refused" in about) return about;
  if (about.status === 404 || about.status === 410) return { refused: `${hostOf(site)} has no kit named ${slug}` };
  const kit = about.ok ? listedOf(about.said.kit) : undefined;
  if (!kit || kit.slug !== slug) return { refused: `${hostOf(site)} did not give the ${slug} kit${about.ok ? "" : `: ${about.error}`}` };
  return kit;
}

/** Read a kit for its install: its newest files from the site, checked, and what their code reaches; kept for Kits' Install click when `shown`. */
export async function readKit(slug: string, { shown = true }: { shown?: boolean } = {}): Promise<KitRead | Unasked> {
  const site = siteOrigin();
  if (!site) return { refused: "this app names no site to find kits on" };
  const kit = await kitNow(site, slug);
  if ("refused" in kit) return kit;
  // At the version the site's word is of, so a version published meanwhile is not read under this one's name.
  // The site hands a kit's files to an app signed in alone: a refusal says to sign in.
  const got = await toSite(`/api/kits/${slug}/files?version=${kit.version}`, { site, signed: true, signal: AbortSignal.timeout(60_000) });
  if ("refused" in got) return got;
  if (!got.ok) return { refused: `${hostOf(site)} did not give the ${slug} kit's files: ${got.error}` };
  const files = got.said.files;
  const version = got.said.version;
  if (got.said.slug !== slug || version !== kit.version || !Array.isArray(files)) return { refused: `${hostOf(site)} gave the ${slug} kit's files in a form this app cannot read` };
  const checked = checkKitFiles(files);
  if ("refused" in checked) return checked;
  const read: KitRead = { site, kit, version, files: checked, digest: kitDigest(checked), reaches: reachesOf(checked, [slug]), at: Date.now() };
  if (shown) {
    const picture = await pictureAt(`/kits/${slug}/example.png?version=${version}`);
    if (picture) read.picture = picture;
    reads.set(readKey(site, slug), read);
  }
  return read;
}

/** The read Kits showed the person, as their click names it (its version and digest): what that click installs, or why it cannot. */
export function readShown(slug: string, version: number, digest: string): KitRead | Unasked {
  const site = siteOrigin();
  const read = site ? reads.get(readKey(site, slug)) : undefined;
  if (!read || read.version !== version || read.digest !== digest) return { refused: `the ${slug} kit was not read here as Kits showed it, version ${version}: open it in Kits again` };
  return read;
}

/** A kit's files as the site sent them, held to what a kit may be: each a text file a kit may have, at a path inside its folder once, `__init__.py` among them. */
function checkKitFiles(files: unknown[]): KitFiles["files"] | Unasked {
  const out: KitFiles["files"] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const f of files) {
    const { path, text } = (f && typeof f === "object" ? f : {}) as { path?: unknown; text?: unknown };
    if (!safeProjectPath(path) || typeof text !== "string" || !KIT_FILE.test(path)) return { refused: `the kit has a file this app does not install: ${String(path)}` };
    if (seen.has(path)) return { refused: `the kit has ${path} twice` };
    seen.add(path);
    bytes += Buffer.byteLength(text);
    out.push({ path, text });
  }
  if (out.length > KIT_FILES_MOST || bytes > KIT_MOST) return { refused: "the kit is larger than a kit may be" };
  if (!out.some((f) => f.path === "__init__.py")) return { refused: "the kit has no __init__.py, so Python cannot import it" };
  return out;
}

/** SOURCES.md with a kit's line in the place of the one before it, or at its end; without it, where no line is given. */
function sourcesWith(sources: string, slug: string, line?: string): string {
  const mine = (l: string) => l.startsWith(`- \`${slug}/\`: the ${slug} kit, `);
  const lines = sources.trimEnd().split("\n");
  const at = lines.findIndex(mine);
  const kept = lines.filter((l) => !mine(l));
  if (line) kept.splice(at < 0 ? kept.length : at, 0, line);
  const text = kept.join("\n").trim();
  return text ? `${text}\n` : "";
}

const encode = (text: string) => new TextEncoder().encode(text);

/** A kit's files as one digest, the same for the same files in any order: what the person trusted, to the byte. */
const kitDigest = (files: KitFiles["files"]) =>
  jsonDigest([...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => [f.path, f.text]));

/** What this computer keeps of the person's trust in a kit of a site: the version they installed here and its files' digest, and whether they asked to be asked first, which outweighs that and the site's vetting. */
interface KitTrust {
  version: number | null;
  digest: string | null;
  ask: boolean;
}

/** The person's trust in a kit of the site, where they gave or took any. */
function trustOf(slug: string): KitTrust | undefined {
  const site = siteOrigin();
  const row = site ? withSiteDb((d) => d.prepare("SELECT version, digest, ask FROM kit_trust WHERE site = ? AND slug = ?").get(site, slug) as { version: number | null; digest: string | null; ask: number } | undefined) : undefined;
  return row && { version: row.version, digest: row.digest, ask: !!row.ask };
}

/** The person wants to be asked before the agent installs this kit, or no longer does (Kits). */
export function askFirst(slug: string, ask: boolean): Unasked | undefined {
  const site = siteOrigin();
  if (!site) return { refused: "this app names no site to find kits on" };
  if (!KIT_SLUG.test(slug)) return { refused: `${slug} is not a kit's name` };
  withSiteDb((d) =>
    d.prepare("INSERT INTO kit_trust (site, slug, ask, at) VALUES (?, ?, ?, ?) ON CONFLICT (site, slug) DO UPDATE SET ask = excluded.ask, at = excluded.at").run(site, slug, ask ? 1 : 0, Date.now()),
  );
  return undefined;
}

/** Why the agent may install the kit at `version` by itself (`digest`, its files, where they were read): the person installed that very version here, or the site vetted it; undefined where the person decides. */
function leaveOf(kit: KitListed, trust: KitTrust | undefined, version = kit.version, digest?: string): "installed" | "vetted" | undefined {
  if (trust?.ask) return undefined;
  if (trust?.version === version && (digest === undefined || trust.digest === digest)) return "installed";
  if (kit.vetted === version) return "vetted";
  return undefined;
}

/** Why the agent may not install the kit at `version` by itself, as `leaveOf` judges it; undefined where it may. */
function heldBy(kit: KitListed, trust: KitTrust | undefined, version = kit.version, digest?: string): string | undefined {
  if (trust?.ask) return "the person asked to be asked first";
  if (leaveOf(kit, trust, version, digest)) return undefined;
  if (trust?.version === version && kit.vetted !== version) return `the code the site gives for version ${version} now is not the code the person installed`;
  return `the person never installed version ${version} here, and the site did not vet it`;
}

/** The kits as Kits lists them, each with the person's trust in it. */
export function shownKits(kits: readonly KitListed[]): KitShown[] {
  return kits.map((k) => {
    const trust = trustOf(k.slug);
    const leave = leaveOf(k, trust);
    const could = trust?.ask && leaveOf(k, { ...trust, ask: false });
    return { ...k, ...(leave ? { leave } : {}), ...(could ? { askFirst: true as const } : {}) };
  });
}

/**
 * Install a kit into the part from a read of it: its files under
 * `<slug>/`, those an earlier version had and this one has not taken out,
 * and its line in SOURCES.md. Refused where the part has a folder of that
 * name of its own. The person's install (`trusted`) is their trust in that
 * version's files, which the agent may then install into other parts.
 */
export async function installKit(s: Session, read: KitRead, { trusted = false } = {}): Promise<{ saved: "version" | "draft"; kit: KitInstalled; was?: number } | Unasked> {
  const { site, version, kit: listed } = read;
  const slug = listed.slug;
  if (takenModule(slug)) return { refused: `${slug} is a name Python has a module of already, so the kit cannot take it` };
  return withDocument(s, async () => {
    const { files } = await standing(s);
    const was = kitsIn(files).find((k) => k.slug === slug);
    const own = [...files.keys()].filter((p) => p === slug || p.startsWith(`${slug}/`));
    if (!was && own.length) return { refused: `the part has a ${slug} of its own already, which is not the kit: rename it first` };
    const kit: KitInstalled = { slug, version, author: listed.author, license: listed.license, page: kitPage(site, slug) };
    const add: Files = new Map(read.files.map((f) => [`${slug}/${f.path}`, encode(f.text)]));
    add.set("SOURCES.md", encode(sourcesWith(decoded(files.get("SOURCES.md")), slug, kitCredit(kit))));
    const label = was ? `update the ${kitNamed(listed.name)} to version ${version}` : `install the ${kitNamed(listed.name)}, version ${version}`;
    const made = await changeFiles(s, { add, remove: own.filter((p) => !add.has(p)) }, label);
    if ("refused" in made) return made;
    // Ask me first stays as the person left it: trusting these files is not taking back that they want to be asked.
    if (trusted)
      withSiteDb((d) =>
        d
          .prepare("INSERT INTO kit_trust (site, slug, version, digest, ask, at) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT (site, slug) DO UPDATE SET version = excluded.version, digest = excluded.digest, at = excluded.at")
          .run(site, slug, version, read.digest, Date.now()),
      );
    void toSite(`/api/kits/${slug}/installed`, { method: "POST", site, signed: true });
    return { saved: made.saved, kit, ...(was ? { was: was.version } : {}) };
  });
}

/** Take a kit out of the part: its folder and its line in SOURCES.md. */
export async function removeKit(s: Session, slug: string): Promise<{ saved: "version" | "draft" } | Unasked> {
  return withDocument(s, async () => {
    const { files } = await standing(s);
    if (!kitsIn(files).some((k) => k.slug === slug)) return { refused: `the part has no ${slug} kit installed` };
    const sources = sourcesWith(decoded(files.get("SOURCES.md")), slug);
    const made = await changeFiles(s, { ...(sources ? { add: new Map([["SOURCES.md", encode(sources)]]) } : {}), remove: [slug, ...(sources ? [] : ["SOURCES.md"])] }, `remove the ${slug} kit`);
    return "refused" in made ? made : { saved: made.saved };
  });
}

/** The package folders beside main.py a kit could be published from: each with an `__init__.py`, and not an installed kit. */
function kitFolders(files: Files): string[] {
  const installed = new Set(kitsIn(files).map((k) => k.slug));
  return [...files.keys()].flatMap((p) => {
    const m = /^([^/]+)\/__init__\.py$/.exec(p);
    return m && !installed.has(m[1]!) ? [m[1]!] : [];
  });
}

/** What the person says of a kit they publish. */
export interface KitAsked {
  folder: string;
  name: string;
  summary: string;
  asks: string[];
  license: License;
  /** The request of the example, as they edited it. */
  request: string;
}

/** What Publish a kit offers before anything is said: the package folders to pick from, and the request of the example, prefilled. */
export async function kitOffer(s: Session): Promise<{ folders: string[]; request: string }> {
  await settled(s);
  return { folders: kitFolders(await filesOf(s.filesId)), request: firstRequest(s) ?? "" };
}

/**
 * Publish a package folder of the part as a kit, its folder's name its
 * name in Python: its files, what the person says of it, and the part
 * itself as its example — the request, its main.py, and its picture. The
 * same name again from the same account is its next version.
 */
export function publishKit(s: Session, a: KitAsked): Promise<{ url: string; version: number } | Unasked> {
  return once(`kit ${s.id}`, () => publishKitNow(s, a));
}

async function publishKitNow(s: Session, a: KitAsked): Promise<{ url: string; version: number } | Unasked> {
  const slug = a.folder;
  if (!KIT_SLUG.test(slug)) return { refused: `a kit's folder is named in lowercase letters, digits and underscores, starting with a letter: ${slug} is not` };
  if (takenModule(slug)) return { refused: `${slug} is a name Python has a module of already: rename the folder` };
  const name = a.name.trim();
  const summary = a.summary.trim();
  const asks = a.asks.map((x) => x.trim()).filter(Boolean);
  const request = a.request.trim();
  if (!name || name.length > KIT_NAME_LONGEST) return { refused: `its name is 1 to ${KIT_NAME_LONGEST} characters` };
  if (!summary || summary.length > KIT_SUMMARY_LONGEST) return { refused: `its summary is 1 to ${KIT_SUMMARY_LONGEST} characters` };
  if (!asks.length || asks.length > KIT_ASKS_MOST || asks.some((x) => x.length > KIT_ASK_LONGEST)) return { refused: `it suggests 1 to ${KIT_ASKS_MOST} requests, each up to ${KIT_ASK_LONGEST} characters` };
  if (!request) return { refused: "its example needs the request the part was made from" };
  if (!Object.hasOwn(LICENSES, a.license)) return { refused: "pick what others may do with it" };
  await settled(s);
  await rehydrate(s);
  if (!s.shown || s.report?.ok === false || isStale(s)) return { refused: "the part does not build now, and it is the kit's example: fix it or undo, then publish" };
  const was = builtNow(s);
  const project = await filesOf(s.filesId);
  const files: Array<{ path: string; text: string }> = [];
  for (const [path, body] of project) {
    if (!path.startsWith(`${slug}/`)) continue;
    const inside = path.slice(slug.length + 1);
    if (inside.split("/").includes("__pycache__")) continue;
    if (!KIT_FILE.test(inside)) return { refused: `${path} is not a file a kit may have: a kit is Python and text (.py, .md, .txt, .json, .csv, .svg, .toml)` };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      return { refused: `${path} is not text` };
    }
    files.push({ path: inside, text });
  }
  if (!files.some((f) => f.path === "__init__.py")) return { refused: `${slug}/ has no __init__.py, so it is not a package` };
  if (!files.some((f) => f.path === "README.md")) return { refused: `${slug}/ has no README.md: write one saying what the kit makes and how its calls are used` };
  const checked = checkKitFiles(files);
  if ("refused" in checked) return checked;
  const reaches = reachesOf(checked, [slug]);
  if (reaches.missing.length) return { refused: `its code needs ${reaches.missing.join(", ")}, which ${brand().name} doesn't come with, so it would not build for anyone who installs it` };
  const [picture] = await inBox("pictures", triangles(s.shown), { views: ["isometric"], width: 1200, height: 900 });
  if (!picture) return { refused: "the part's picture could not be made" };
  if (!stillBuilt(s, was)) return { refused: "the part changed while the kit was made ready: publish it again" };
  const kit: KitSent = { format: 1, slug, name, summary, asks, license: a.license, example: { request, program: s.code } };
  const body = new FormData();
  body.append("kit.json", new Blob([JSON.stringify(kit)], { type: "application/json" }), "kit.json");
  body.append("files.json", new Blob([JSON.stringify({ files: checked })], { type: "application/json" }), "files.json");
  body.append("example.png", new Blob([Buffer.from(picture.dataUrl.slice(picture.dataUrl.indexOf(",") + 1), "base64")], { type: "image/png" }), "example.png");
  const site = siteOrigin();
  if (!site) return { refused: "this app names no site to publish to" };
  const answer = await toSite("/api/kits", { site, signed: true, method: "POST", body, signal: AbortSignal.timeout(120_000) });
  if ("refused" in answer) return answer;
  if (answer.status === 409) return { refused: `another account has a kit named ${slug} on ${hostOf(site)}: rename the folder` };
  if (!answer.ok) return { refused: `${hostOf(site)} did not take it: ${answer.error}` };
  const version = typeof answer.said.version === "number" ? answer.said.version : 1;
  // The copy is of a list without this version: the next look asks the site again.
  withSiteDb((d) => d.prepare("DELETE FROM kits WHERE site = ?").run(site));
  return { url: kitPage(site, slug), version };
}

// ---- the agent's tools

/** The kits the agent may look at: the list, and which the document named has installed. */
async function kitsAround(p: Doc): Promise<{ kits: KitListed[]; installed: Map<string, number>; refused?: string }> {
  const list = await kitList();
  const id = p.id();
  const installed = new Map<string, number>();
  if (id && (await documentExists(id))) for (const k of kitsIn((await standing(await getSession(id))).files)) installed.set(k.slug, k.version);
  return { ...list, installed };
}

/** Search published CAD kits (invoked via `library_docs({ kits: true })`). */
export async function findKits(p: Doc, a: { query: string }): Promise<Result> {
  const { kits, installed, refused: why } = await kitsAround(p);
  if (!kits.length) return why ? refused(`no list of kits here: ${why}`) : { lines: ["There are no kits yet."], exit: OK };
  const found = searchKits(kits, a.query).slice(0, 8);
  if (!found.length) return { lines: [`No kit matches "${a.query.trim()}": build it without one.`], exit: OK };
  return {
    lines: found.map((k) => {
      const reaches = reachWords(k.reaches);
      const has = installed.get(k.slug);
      return [
        `- ${k.slug}: ${k.name}, version ${k.version}, by ${k.author}. ${k.summary}`,
        `  asks: ${k.asks.map((x) => `"${x}"`).join("; ")}`,
        `  its code: ${reaches.length ? reaches.join("; ") : "only draws"}`,
        `  ${has === undefined ? "not installed" : `installed in this part, version ${has}${has < k.version ? ` (version ${k.version} is newer)` : ""}`}`,
        ...(has !== undefined && has >= k.version ? [] : [`  ${leaveWords(k)}`]),
      ].join("\n");
    }),
    exit: OK,
    next: "offer_kit puts a kit in: at once where the person trusted its version, else in front of them to install from Kits; an installed kit is imported by its name, and library_docs reads its README and calls",
  };
}

/** What offer_kit does with a kit's newest version, as library_docs says it. */
export function leaveWords(k: KitListed): string {
  const leave = leaveOf(k, trustOf(k.slug));
  if (leave === "installed") return `offer_kit installs it at once: the person installed version ${k.version} on this computer before`;
  if (leave === "vetted") return `offer_kit installs it at once: the site vetted version ${k.version}`;
  return "offer_kit puts it in front of the person, who decides on this version";
}

const OFFER = z.object({ slug: z.string().min(1).describe("the kit's slug from library_docs({ kits: true })") }).strict();

/**
 * A kit read afresh from the site: put into the part by the agent where the
 * person trusted that very version already (`leaveOf`), or put in front of
 * them otherwise, saying what the files read actually reach, for them to
 * install from Kits or not.
 */
async function offerKit(p: Doc, a: z.infer<typeof OFFER>): Promise<Result> {
  const read = await readKit(a.slug, { shown: false });
  const has = kitsIn((await standing(await p.current())).files).find((k) => k.slug === a.slug)?.version;
  const imported = { exit: OK, next: `import it by its name (from ${a.slug} import ...); library_docs("${a.slug}") reads its README, and a call's name its signature and docstring` } as const;
  if ("refused" in read && read.signIn) {
    // Signed out, the newest version cannot be read, but the one this part has can be used.
    if (has !== undefined) return { lines: [`installed in this part already, the ${a.slug} kit, version ${has}; whether there is a newer one, the site tells an app signed in there alone.`], ...imported };
    return {
      lines: [`offered the ${a.slug} kit: the site gives a kit's code to an app signed in there alone, and this one is not, so the person signs in from Kits in the app and installs it there, or they don't.`],
      exit: OK,
      next: 'say why it fits and end the turn, or build without it; once it is installed, library_docs({ kits: true }) says so and it is imported by its name',
    };
  }
  if ("refused" in read) return refused(read.refused);
  if (has !== undefined && has >= read.version) return { lines: [`installed in this part already, the ${kitNamed(read.kit.name)}, version ${has}.`], ...imported };
  const trust = trustOf(a.slug);
  const leave = leaveOf(read.kit, trust, read.version, read.digest);
  if (leave) {
    const made = await installKit(await p.current(), read);
    if ("refused" in made) return refused(made.refused);
    return {
      lines: [
        `installed the ${kitNamed(read.kit.name)}, version ${read.version}, into this part${made.was === undefined ? "" : ` (it had version ${made.was})`}, since ${leave === "installed" ? "the person installed that version on this computer before" : `${hostOf(read.site)} vetted that version`}; SOURCES.md credits it.`,
        made.saved === "version" ? "It is a new version of the part, which Undo takes back." : "It is unbuilt work with the rest: build_project makes it part of a version.",
      ],
      ...imported,
    };
  }
  const reaches = reachWords(read.reaches);
  return {
    lines: [
      `offered the ${kitNamed(read.kit.name)}, version ${read.version}${has === undefined ? "" : ` (this part has version ${has})`}: the person installs it from Kits in the app, where they read what its code reaches and the code, or they don't.`,
      `Not installed at once: ${heldBy(read.kit, trust, read.version, read.digest)}.`,
      `Its code, as its text reads: ${reaches.length ? reaches.join("; ") : "only draws"}.`,
    ],
    exit: OK,
    next: 'say why it fits and end the turn, or build without it; once it is installed, library_docs({ kits: true }) says so and it is imported by its name',
  };
}

export const OFFER_KIT: Command = {
  schema: OFFER,
  description: 'Install a trusted kit from library_docs({ kits: true }) or offer it to the user in Kits.',
  readOnly: false,
  run: offerKit,
};

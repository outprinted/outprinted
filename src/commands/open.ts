import { BUILD123D } from "../cad/build123d/names";
import { deleteDocument, newDocument, setTitle } from "../document/session";
import { LICENSES, PROGRAM_MOST, type PublishedPart, type PublishedProgram, publishedIdOf, publishedPage, readPublishedPart, readPublishedProgram } from "../shared/published";
import { type Reaches, reachesOf } from "../shared/reaches";
import type { Files } from "../store/files";
import { changeFiles } from "./draft";
import { hostOf, jsonDigest, siteOrigin, stagedReads, toSite, type Unasked } from "./site";

/**
 * Opening a part someone published with its program shared: read first,
 * then opened only when the person says so. The read (`readShared`) asks
 * the site for the part and its program, and reads what the program's code
 * reaches (src/shared/reaches.ts), for the Open dialog to say before
 * anything runs (src/ui/workbench/OpenShared.tsx); the site's "Open in
 * outprinted" link only brings that dialog up. Opening (`openShared`) makes
 * a new document of the very files that were read, never fetched again, and
 * only of the read the dialog names by its digest, so what the person was
 * shown is what builds, even where the part was read again meanwhile: its title the part's name,
 * SOURCES.md crediting its author, its page and its license. The site hands
 * a shared program to an app signed in alone, and records the open once an
 * account a day, never its publisher's.
 */

/** A shared part as read for the Open dialog. */
export interface SharedRead {
  id: string;
  page: string;
  part: PublishedPart;
  author: string;
  /** Its program, where it was shared. */
  program?: PublishedProgram;
  /** What its program's code reaches, where it was shared. */
  reaches?: Reaches;
  /** Its picture, as a data URL, where the site had one. */
  picture?: string;
  /** When it was read, epoch ms. */
  at: number;
  /** Of what was read, which opening it names. */
  digest: string;
}

/** What was read, by the part's id, for the Open that follows it: held an hour. */
const reads = stagedReads<SharedRead>("shared-reads");

/** A part's picture from the site, as a data URL; none where it has none. */
export async function pictureAt(path: string): Promise<string | undefined> {
  const site = siteOrigin();
  if (!site) return undefined;
  try {
    const answer = await fetch(`${site}${path}`, { signal: AbortSignal.timeout(15_000) });
    const type = answer.headers.get("content-type") ?? "";
    if (!answer.ok || !/^image\/(png|webp|jpeg)/.test(type)) return undefined;
    const bytes = Buffer.from(await answer.arrayBuffer());
    return bytes.length > 4 * 1024 * 1024 ? undefined : `data:${type.split(";")[0]};base64,${bytes.toString("base64")}`;
  } catch {
    return undefined;
  }
}

/** Read a shared part by its link or id: the part, who published it, and its program with what its code reaches, where it was shared. */
export async function readShared(link: string): Promise<SharedRead | Unasked> {
  const site = siteOrigin();
  if (!site) return { refused: "this app names no site to open parts from" };
  const id = publishedIdOf(link);
  if (!id) return { refused: `that is not a link to a part on ${hostOf(site)}` };
  const answer = await toSite(`/api/parts/${id}`);
  if ("refused" in answer) return answer;
  if (answer.status === 404 || answer.status === 410) return { refused: `${hostOf(site)} has no part at that link: it may have been taken down` };
  if (!answer.ok) return { refused: `${hostOf(site)} did not give the part: ${answer.error}` };
  const part = readPublishedPart(JSON.stringify(answer.said.part ?? null));
  if (!part) return { refused: `${hostOf(site)} gave a part this app cannot read: an update of the app may read it` };
  const author = (answer.said.author as { name?: unknown } | undefined)?.name;
  const read: SharedRead = { id, page: publishedPage(site, id), part, author: typeof author === "string" && author.trim() ? author.trim() : "someone", at: Date.now(), digest: "" };
  if (answer.said.program === true) {
    const program = await programAt(site, id);
    if ("refused" in program) return program;
    read.program = program;
    read.reaches = reachesOf(program.files.flatMap((f) => (f.text === undefined ? [] : [{ path: f.path, text: f.text }])));
  }
  const picture = await pictureAt(`/p/${id}/part.png`);
  if (picture) read.picture = picture;
  read.digest = jsonDigest([read.part, read.author, read.program ?? null]);
  reads.set(id, read);
  return read;
}

async function programAt(site: string, id: string): Promise<PublishedProgram | Unasked> {
  const answer = await toSite(`/api/parts/${id}/program.json`, { site, signed: true, signal: AbortSignal.timeout(60_000) });
  if ("refused" in answer) return answer;
  if (!answer.ok) return { refused: `${hostOf(site)} did not give the part's program: ${answer.error}` };
  const text = JSON.stringify(answer.said);
  if (Buffer.byteLength(text) > PROGRAM_MOST) return { refused: "its program is larger than a shared program may be" };
  return readPublishedProgram(text) ?? { refused: `${hostOf(site)} gave a program this app cannot read` };
}

/** The line SOURCES.md credits a part opened from the site with. */
const sharedCredit = (r: Pick<SharedRead, "page" | "part" | "author">) => {
  const license = LICENSES[r.part.license];
  return `- Opened from ${r.page}: "${r.part.name}" by ${r.author}, ${license.name}${license.url ? ` (${license.url})` : ""}.`;
};

/**
 * Open a part read before as a new document: its program's files as they
 * were read, the read named by its digest, built at once. One that does not
 * build here is kept as unbuilt work, as any program that does not build
 * yet is, with why.
 */
export async function openShared(id: string, digest: string): Promise<{ id: string; error?: string } | Unasked> {
  const read = reads.get(id);
  if (!read) return { refused: "it was not read here first: open its link again" };
  if (read.digest !== digest) return { refused: "it was read again since, and changed: look at it again before you open it" };
  if (!read.program) return { refused: "its program is not shared, so it cannot be opened: its page has its files to download" };
  const files: Files = new Map();
  let code = "";
  for (const f of read.program.files) {
    if (f.path === BUILD123D.main) code = f.text ?? Buffer.from(f.base64!, "base64").toString("utf8");
    else files.set(f.path, f.text === undefined ? new Uint8Array(Buffer.from(f.base64!, "base64")) : new TextEncoder().encode(f.text));
  }
  const sources = files.has("SOURCES.md") ? new TextDecoder().decode(files.get("SOURCES.md")) : "";
  files.set("SOURCES.md", new TextEncoder().encode(`${sources.trimEnd()}${sources.trim() ? "\n\n" : ""}${sharedCredit(read)}\n`));
  const s = await newDocument();
  await setTitle(s, read.part.name);
  const made = await changeFiles(s, { add: files, edit: () => code }, `open "${read.part.name}" by ${read.author}`, { build: true });
  if ("refused" in made) {
    await deleteDocument(s.id);
    return made;
  }
  void toSite(`/api/parts/${id}/opened`, { method: "POST", signed: true });
  return { id: s.id, ...(made.error ? { error: made.error } : {}) };
}

import { sendJson } from "@platform/ui/fetch.ts";
import { fileUrl } from "./files";

/**
 * Notes kept from the conversation: words selected in it or a whole answer,
 * as the Markdown they were written in, into a Markdown file of the project
 * with who said them and when (an entry, src/agent/ui/NoteMenu.tsx). A new note goes in notes/, named after its
 * first words, as one begun in Files is; any Markdown file
 * can take one more, under a rule — a note, SOURCES.md, what the agent wrote. Written
 * through the file route's PUT, as Files' editor writes a note, so each is a
 * version and is refused while a turn is changing the document.
 */

/** The Markdown files a selection may be added to, notes/ first. */
export function noteFiles(paths: string[]): string[] {
  const md = paths.filter((p) => /\.md$/i.test(p));
  return [...md.filter((p) => p.startsWith("notes/")), ...md.filter((p) => !p.startsWith("notes/"))];
}

/** A new note's path: its first words in notes/, numbered past a note of that name. A link's address is not among its words. */
export function newNotePath(text: string, taken: string[]): string {
  const words = text.replace(/\]\([^)]*\)/g, "]").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const stem = words.slice(0, 6).join("-").slice(0, 48).replace(/-+$/, "") || "note";
  let path = `notes/${stem}.md`;
  for (let n = 2; taken.includes(path); n++) path = `notes/${stem}-${n}.md`;
  return path;
}

/** The entry added to the end of `path` under a rule, or as a new note there when `fresh`. */
export async function keepNote(sessionId: string, path: string, entry: string, fresh: boolean): Promise<{ ok: boolean; error?: string }> {
  const url = fileUrl(sessionId, path);
  let was: string | null = null;
  if (!fresh) {
    const r = await fetch(url);
    if (!r.ok) return { ok: false, error: `${path} could not be read` };
    was = await r.text();
  }
  const text = was?.trim() ? `${was.trimEnd()}\n\n---\n\n${entry}` : entry;
  const r = await sendJson(url, { text, was }, { method: "PUT" });
  return (await r.json().catch(() => ({ ok: false, error: "the server did not answer" }))) as { ok: boolean; error?: string };
}

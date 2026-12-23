import { onDocument } from "../../../-guard";
import { documentExists, type Session, withDocument } from "../../../../../document/session";
import { size } from "@platform/shared/fmt.ts";
import { json } from "@platform/shared/response.ts";
import { addFiles, changeFiles, standing, writerRefusal } from "../../../../../commands/draft";
import { projectLimits } from "../../../../../store/files";
import { BUILD123D } from "../../../../../cad/build123d/names";
import { placedModels } from "../../../../../cad/import/convert";
import { keptKits, kitsIn } from "../../../../../commands/kits";

/**
 * The project's files, as the Files tab keeps them: every file beside the
 * program's main file (main.py for build123d) and the main file itself, as
 * it stands (unbuilt work included), with the kits installed in it, each by
 * the version it has and the newest this computer's copy of the site's
 * list knows (commands/kits.ts), which asks the site nothing.
 * POST adds files — a photo, a PDF, a STEP or an STL, anything the part may
 * need — and answers with their paths in the order sent, as draft.ts
 * addFiles adds them: `unique`, as the message box sends, keeps a file an
 * earlier message named. PATCH renames one, `{ to }` its new path, and DELETE removes one;
 * each is a version of its own, refused while a turn is changing the
 * document, and refused if the program no longer builds without the file
 * where it was (commands/draft.ts changeFiles). An outside agent with a
 * shell uploads the same way; where people sign in, to the address add_file
 * hands it, signed for an upload into that document (-guard.ts `links`):
 *
 *   curl -F "file=@bracket.step" -F dir=assets http://localhost:3010/api/session/<id>/files
 *   curl -X PATCH -H 'content-type: application/json' -d '{"to":"notes/fit.md"}' "http://localhost:3010/api/session/<id>/files?path=notes/lid.md"
 *   curl -X DELETE "http://localhost:3010/api/session/<id>/files?path=assets/old.stl"
 */
export const HANDLERS = onDocument({
  GET: async ({ params, open }) => {
    if (!(await documentExists(params.id))) return json({ ok: true, files: [], placed: [], kits: [] });
    const s = await open();
    const { code, files } = await standing(s);
    const list = [{ path: BUILD123D.main, size: new TextEncoder().encode(code).length }, ...[...files].map(([path, body]) => ({ path, size: body.length }))];
    // The files the program places already, as what places them says: Use in part gives way to "In part".
    const placed = placedModels(code, [...files.keys()]);
    const listed = new Map(keptKits().map((k) => [k.slug, k]));
    const kits = kitsIn(files).map((k) => ({ ...k, name: listed.get(k.slug)?.name ?? k.slug, newest: Math.max(k.version, listed.get(k.slug)?.version ?? 0) }));
    return json({ ok: true, placed, kits, files: list.sort((a, b) => a.path.localeCompare(b.path)) });
  },

  POST: async ({ request, open }) => {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return json({ ok: false, error: "the body is not a form with files (multipart/form-data)" }, 400);
    }
    const dir = String(form.get("dir") ?? "assets").replace(/^\/+|\/+$/g, "");
    const uploads = form.getAll("file").filter((f): f is File => typeof f === "object" && "arrayBuffer" in f);
    if (!uploads.length) return json({ ok: false, error: "no file: send each as a field named file" }, 400);
    const total = uploads.reduce((n, f) => n + f.size, 0);
    if (total > projectLimits().bytes) return json({ ok: false, error: `${size(total)} is more than a project may hold` }, 413);
    const s = await writable(open);
    if (s instanceof Response) return s;
    const r = await addFiles(s, await Promise.all(uploads.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))), { dir, unique: !!form.get("unique") });
    if ("refused" in r) return json({ ok: false, error: r.refused }, 400);
    return json({ ok: true, saved: r.saved, paths: r.paths });
  },

  PATCH: async ({ request, open }) => {
    const path = new URL(request.url).searchParams.get("path") ?? "";
    const to = ((await request.json().catch(() => null)) as { to?: unknown } | null)?.to;
    if (typeof to !== "string" || !to.trim()) return json({ ok: false, error: "the body is { to }: the file's new path" }, 400);
    const s = await writable(open);
    if (s instanceof Response) return s;
    // The file and the name it takes as they stand when this rename's turn in the document's queue comes: read before, two files renamed to one name at once were both answered renamed, the second over the first, and a note saved meanwhile was carried under its new name as it was before the save.
    return withDocument(s, async () => {
      const { files } = await standing(s);
      const body = files.get(path);
      if (!body) return json({ ok: false, error: `no file ${path} in the project` }, 404);
      if (to === path) return json({ ok: true, saved: "version" });
      if (files.has(to)) return json({ ok: false, error: `${to} is in the project already` }, 409);
      const r = await changeFiles(s, { add: new Map([[to, body]]), remove: [path] }, `rename ${path} to ${to}`);
      if ("refused" in r) return json({ ok: false, error: r.refused }, 400);
      return json({ ok: true, saved: r.saved });
    });
  },

  DELETE: async ({ request, open }) => {
    const path = new URL(request.url).searchParams.get("path") ?? "";
    const s = await writable(open);
    if (s instanceof Response) return s;
    const r = await changeFiles(s, { remove: [path] }, `remove ${path}`);
    if ("refused" in r) return json({ ok: false, error: r.refused }, 400);
    return json({ ok: true, saved: r.saved });
  },
});

/** The document, or the 409 that says a turn is changing it: a hand change waits for no turn. */
export async function writable(open: () => Promise<Session>) {
  const s = await open();
  const busy = writerRefusal(s);
  return busy ? json({ ok: false, error: `The agent is working on this document: ${busy}.` }, 409) : s;
}

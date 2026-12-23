import { onDocument } from "../../-guard";
import { documentExists, withDocument } from "../../../../document/session";
import { size } from "@platform/shared/fmt.ts";
import { json } from "@platform/shared/response.ts";
import { changeFiles, standing } from "../../../../commands/draft";
import { projectLimits } from "../../../../store/files";
import { BUILD123D } from "../../../../cad/build123d/names";
import { aboutModel } from "../../../../cad/import/convert";
import { writable } from "./files/index";

/**
 * One file of the project as it stands, by ?path=: shown in the page (a
 * photo, a PDF) or, with ?download, saved. Nothing a file holds runs here:
 * a type not listed downloads, and the rest forbid scripts, so an SVG or an
 * HTML file someone added is only ever a picture or a download.
 *
 * PUT writes a note — a Markdown file, the one kind the page edits — as
 * `{ text, was }`: its new text, and the text it was read as, or null for a
 * new file. A file that no longer reads `was` is refused, not written over.
 * Like any change to the files, it is a version (commands/draft.ts
 * changeFiles), refused while a turn is changing the document.
 *
 *   curl "http://localhost:3010/api/session/<id>/file?path=assets/bracket.step&download" -o bracket.step
 *   curl -X PUT -H 'content-type: application/json' -d '{"text":"# Fit\n","was":null}' "http://localhost:3010/api/session/<id>/file?path=notes/fit.md"
 */
export const HANDLERS = onDocument({
  GET: async ({ params, request, open }) => {
    const query = new URL(request.url).searchParams;
    const path = query.get("path") ?? "";
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const s = await open();
    const { code, files } = await standing(s);
    const body = path === BUILD123D.main ? new TextEncoder().encode(code) : files.get(path);
    if (!body) return json({ error: `no file ${path} in the project` }, 404);
    const name = path.split("/").pop()!;
    const ext = /\.[^.]+$/.exec(name.toLowerCase())?.[0] ?? "";
    const type = TYPES[ext] ?? aboutModel(path)?.type ?? ((BUILD123D.sources as readonly string[]).includes(ext) ? TYPES[".txt"] : "application/octet-stream");
    return new Response(body as BodyInit, {
      headers: {
        "content-type": type,
        "content-disposition": `${query.has("download") ? "attachment" : "inline"}; filename="${name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        // A browser's PDF viewer shows nothing under a policy this strict, and runs no script of the file's anyway.
        ...(type === "application/pdf" ? {} : { "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'" }),
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  },

  PUT: async ({ request, open }) => {
    const path = new URL(request.url).searchParams.get("path") ?? "";
    if (!/\.md$/i.test(path)) return json({ ok: false, error: `only a note, a Markdown file (.md), is written here; ${path || "no path was given"}` }, 400);
    const body = (await request.json().catch(() => null)) as { text?: unknown; was?: unknown } | null;
    if (typeof body?.text !== "string" || !(typeof body.was === "string" || body.was === null)) return json({ ok: false, error: "the body is { text, was }: the file's new text, and the text it was read as (null for a new file)" }, 400);
    const text = new TextEncoder().encode(body.text);
    if (text.length > projectLimits().bytes) return json({ ok: false, error: `${size(text.length)} is more than a project may hold` }, 413);
    const s = await writable(open);
    if (s instanceof Response) return s;
    // Held against the note as it stands when this write's turn in the document's queue comes: held against it before, two saves read from the same text were both written, the later over the earlier.
    return withDocument(s, async () => {
      const now = (await standing(s)).files.get(path);
      if (body.was === null ? now !== undefined : !now || new TextDecoder().decode(now) !== body.was) {
        return json({ ok: false, error: body.was === null ? `${path} is in the project already` : `${path} changed since it was read, so it was not written over` }, 409);
      }
      const r = await changeFiles(s, { add: new Map([[path, text]]) }, `${body.was === null ? "add" : "edit"} ${path}`);
      if ("refused" in r) return json({ ok: false, error: r.refused }, 400);
      return json({ ok: true, saved: r.saved });
    });
  },
});

/** What the page may show in place; anything else downloads, but a program in an installed language's sources and a model file the import reads, whose type cad/import/convert.ts `aboutModel` names. Text formats as text, so a program or a note reads in the tab. */
const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".dxf": "text/plain; charset=utf-8",
  ".obj": "text/plain; charset=utf-8",
};

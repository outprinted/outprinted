import { handled } from "./-guard";
import { addPart, isProject, makeProject, memberOf, projectOf } from "../../document/projects";
import { documentExists, duplicateDocument, emptyDocument, getSession, listDocuments, newDocument } from "../../document/session";
import { claim } from "../../shared/limits";
import { json } from "@platform/shared/response.ts";

/**
 * Lists documents on disk newest-first (`?q=` filters by title/program), and
 * creates an empty document (`{}`), an empty project (`{ project: true }`),
 * or a copy of an existing document (`{ from }`): a part's, a part of its project.
 */
export const HANDLERS = handled({
  GET: async ({ request }) => json(await listDocuments(new URL(request.url).searchParams.get("q") ?? "")),
  POST: async ({ request }) => {
    let from: unknown;
    let project: unknown;
    try {
      ({ from, project } = (await request.json()) as { from?: unknown; project?: unknown });
    } catch {
      return json({ ok: false, error: "body is not JSON" }, 400);
    }
    if (project === true) {
      const s = await newDocument();
      await makeProject(s);
      return json({ ok: true, id: s.id });
    }
    if (from === undefined) return json({ ok: true, id: await emptyDocument() });
    if (typeof from !== "string") return json({ ok: false, error: "from is a document's id" }, 400);
    // The copy builds, and a build is a program's run.
    const slot = claim("render");
    if ("response" in slot) return slot.response;
    try {
      const source = (await documentExists(from)) ? await getSession(from) : undefined;
      if (source && isProject(source)) return json({ ok: false, error: "a project is not copied whole: duplicate its parts, each into the project" }, 409);
      // A part's copy is a part of its project, built against the parts it links there.
      const home = source && (await projectOf(source.id));
      const member = home && memberOf(home, source.id);
      if (home && member) {
        const made = await addPart(home, { title: `${source.title ?? member.name} copy`, name: `${member.name}-copy`, role: member.role, from: source, unique: true });
        return "refused" in made ? json({ ok: false, error: made.refused }, 409) : json({ ok: true, id: made.part.id });
      }
      const r = await duplicateDocument(from);
      return r.ok ? json({ ok: true, id: r.session.id }) : json(r, 409);
    } finally {
      slot.release();
    }
  },
});

import { EXAMPLES } from "../cad/build123d/examples";
import type { BuildReport } from "../shared/types";
import { deleteDocument, mutateCode, newDocument, type Session, setTitle } from "./session";

/**
 * Ready-to-edit build123d examples bundled into the server. Opening one creates
 * a fresh document whose first version is the example program.
 */

const exampleDocument = (example: string): string => `${example}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export async function openExample(id: string, doc = exampleDocument(id)): Promise<{ ok: true; session: Session } | { ok: false; error: string }> {
  const ex = EXAMPLES.find((e) => e.id === id);
  if (!ex) return { ok: false, error: `no example named ${id}` };
  const s = await newDocument(doc);
  s.example = ex.id;
  let r: BuildReport;
  try {
    r = await mutateCode(s, () => ex.program, `open example: ${ex.title}`);
  } catch (e) {
    await deleteDocument(s.id);
    throw e;
  }
  if (!r.ok) {
    await deleteDocument(s.id);
    return { ok: false, error: r.error ?? "the example did not render" };
  }
  void setTitle(s, ex.title);
  return { ok: true, session: s };
}

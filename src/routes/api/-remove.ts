import { rmSync } from "node:fs";
import { workspaceDir } from "../../commands/draft";
import { takeDownWith } from "../../commands/publish";
import { announce } from "../../document/events";
import { leaveProject } from "../../document/projects";
import { announceRemoved, deleteDocument, DOCUMENT_ID, documentExists, getSession, NoSuchDocument } from "../../document/session";
import type { Member } from "../../shared/types";
import { forgetDocumentBlobs } from "../../store/blobs";

/**
 * Removes a document and everything kept with it: versions, unbuilt work,
 * workspace, conversation, blobs, and its page on the site. Refused while a
 * turn or build is active; notifies open tabs once gone.
 */
export async function removeDocument(id: string): Promise<{ refused: string } | undefined> {
  if (!DOCUMENT_ID.test(id)) throw new NoSuchDocument(id);
  const existed = await documentExists(id);
  const parts = existed ? ((await getSession(id)).members ?? []) : [];
  const refused = await deleteDocument(id);
  if (refused) return refused;
  await leaveProject(id);
  rmSync(workspaceDir(id), { recursive: true, force: true });
  await forgetDocumentBlobs(id);
  await takeDownWith(id);
  if (existed) announceRemoved(id);
  await releaseParts(parts);
  return undefined;
}

/**
 * A deleted project's parts: one with no version yet goes with it, as there
 * is nothing of it to keep; one with versions stays, a document of its own,
 * its page told it is in no project now.
 */
async function releaseParts(parts: Member[]): Promise<void> {
  for (const { id } of parts) {
    if (!(await documentExists(id))) continue;
    const part = await getSession(id);
    if (part.history.length || (await removeDocument(id))) announce(part);
  }
}

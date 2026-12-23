import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import type { Changed, Compared, DocumentView } from "../../shared/types";
import { getJson } from "@platform/ui/fetch.ts";

/**
 * Whether the project has moved on from its latest version (the document's
 * view): its latest edit did not build (`built`, the report of the build on
 * screen beside the program that failed), or it holds work no build has
 * taken yet (`draft`). That version is then not what stands but the last
 * that built: History offers it back rather than calling it current, and
 * Undo goes back to it before going back past it.
 */
export const movedOn = (view: Pick<DocumentView, "built" | "draft"> | null | undefined): boolean => !!view?.built || !!view?.draft;

/**
 * What each version changed from the one before it (routes/api/session/$id/changes),
 * for History's rows, by version index: asked while History is on screen,
 * and again when a version is added or a drag replaces the last (`versions`,
 * `last`: the history's length and its last version's time), not on a
 * write that made no version. The last answer stays on screen until the
 * new one is in.
 */
export const historyChanges = (sessionId: string, versions: number, last: number | undefined) =>
  queryOptions({
    queryKey: ["changes", sessionId, versions, last],
    queryFn: () => getJson<{ changes: Array<Changed | null> }>(`/api/session/${encodeURIComponent(sessionId)}/changes`),
    enabled: versions > 1,
    placeholderData: keepPreviousData,
  });

/**
 * Version `version` (its number, from 2) against the one before it, as
 * Changes on its row shows it (the changes route's `?version=`): asked when
 * it is opened, and kept for as long as the version is the same (`made`: a
 * drag replaces the last version with a new one under the same number).
 */
export const versionCompared = (sessionId: string, version: number, made: number) =>
  queryOptions({
    queryKey: ["compared", sessionId, version, made],
    queryFn: () => getJson<{ compared: Compared }>(`/api/session/${encodeURIComponent(sessionId)}/changes?version=${version}`),
    staleTime: Infinity,
  });

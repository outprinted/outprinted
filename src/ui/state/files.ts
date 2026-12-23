import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { getJson } from "@platform/ui/fetch.ts";

/** One file of the project, as the files route lists it. */
export interface Entry {
  path: string;
  size: number;
}

/** Where a file of the project is read and written (routes/api/session/$id/file.ts), or saved to the computer. */
export const fileUrl = (sessionId: string, path: string, download = false) => `/api/session/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}${download ? "&download" : ""}`;

/**
 * The project's file an address in a text names (@platform/ui/Response.tsx
 * LinkedFiles), as its path in the project: the file's own on this computer,
 * in the document's workspace folder (commands/workspace.ts), as a coding
 * agent links what it wrote there, or one from the top of the project. The
 * line it may end in (`#L12`, `:12`) is left out, as Files opens a file at
 * its top. Undefined for a folder, and for a file of anywhere else.
 */
export function linkedPath(address: string, sessionId: string): string | undefined {
  let named = address.replace(/^file:\/\//i, "").replace(/#.*$/, "").replace(/(?::\d+)+$/, "");
  try {
    named = decodeURIComponent(named);
  } catch {
    // A name with a % of its own, written as it is.
  }
  named = named.replaceAll("\\", "/");
  const workspace = `/workspaces/${sessionId}/`;
  const at = named.indexOf(workspace);
  if (named.endsWith("/") || (at < 0 && /^(?:\/|[a-z]:)/i.test(named))) return undefined;
  const path: string[] = [];
  for (const part of (at < 0 ? named : named.slice(at + workspace.length)).split("/")) {
    if (part === ".." && !path.pop()) return undefined;
    if (part && part !== "." && part !== "..") path.push(part);
  }
  return path.join("/") || undefined;
}

/** A kit installed in the project: the version it has, and the newest this computer knows of. */
export interface KitIn {
  slug: string;
  name: string;
  version: number;
  newest: number;
}

/**
 * The project's files as they stand (routes/api/session/$id/files), for the
 * Files tab and Save to note. Keyed by the project they are of
 * (DocumentView.project), so they are read again when it moves, not on a
 * write that only changed the usage, the title or a check; the last list
 * stays on screen until the new one is in. Nothing is asked before the view
 * names the project.
 */
export const projectFiles = (sessionId: string, project: string | undefined) =>
  queryOptions({
    queryKey: ["files", sessionId, project],
    queryFn: () => getJson<{ files: Entry[]; placed: string[]; kits: KitIn[] }>(`/api/session/${encodeURIComponent(sessionId)}/files`),
    enabled: !!project,
    placeholderData: keepPreviousData,
  });

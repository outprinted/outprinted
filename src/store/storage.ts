import { perProcess } from "@platform/shared/process.ts";
import { isLinkName, type Member } from "../shared/types";

/** Shared types and document keys for local storage under src/store. */

/** One version row as the document store writes and reads it. */
export interface StoredVersion {
  id: string;
  at: number;
  label: string;
  code: string;
  edit?: string;
  turn?: string;
  author?: string;
  filesId?: string;
  /** The other parts' builds it was built against (shared/types.ts Link), as JSON. */
  links?: string;
}

/** An unfinished workspace draft as the document store writes and reads it. */
export interface StoredDraft {
  id: string;
  at: number;
  code: string;
  turn?: string;
  filesId?: string;
}

/** Atomic changes to a document's history, draft, and anchored trees applied together in one transaction. */
export interface DocChanges {
  /** Append a version, or replace the latest (`replace: true`); `from` checks the current tip (`null`: none yet). */
  version?: StoredVersion & { replace?: boolean; from?: string | null };
  /** Set or clear (`null`) the unfinished draft; omit to leave it untouched. */
  draft?: StoredDraft | null;
  /** Expected current draft id before changing `draft` (`null`: must not exist). */
  fromDraft?: string | null;
  /** Supporting file tree ids to anchor to the document so GC keeps them. */
  anchor?: string[];
}

/** A document as written down: one small JSON value whose fields document/store.ts `stored` decides. */
export type StoredDoc = Record<string, unknown> & { updatedAt: number };

/** Keys of a document's JSON owned by document/store.ts `stored`; any other key is preserved untouched in `bag`. */
export const OWN_KEYS = ["id", "rev", "code", "filesId", "head", "built", "title", "titledBy", "example", "drawings", "sheet", "purchases", "bomChoices", "printChoices", "ticked", "printed", "testPrint", "intended", "known", "failed", "members", "leadPaused", "updatedAt"] as const;

/** Reads persisted ticked print steps from document JSON. */
export function readTicked(written: unknown): string[] | undefined {
  const ticked = Array.isArray(written) ? written.filter((t: unknown): t is string => typeof t === "string") : [];
  return ticked.length ? ticked : undefined;
}

/** Reads a project's persisted parts, each well formed and named once. */
export function readMembers(written: unknown): Member[] {
  const out: Member[] = [];
  for (const m of Array.isArray(written) ? (written as Array<Partial<Member> | null>) : []) {
    if (typeof m?.id !== "string" || typeof m.name !== "string" || !isLinkName(m.name) || (m.role !== "reference" && m.role !== "printed")) continue;
    if (!out.some((o) => o.id === m.id || o.name === m.name)) out.push({ id: m.id, name: m.name, role: m.role });
  }
  return out;
}

/** Reads persisted last-printed timestamp from document JSON. */
export function readPrinted(written: unknown): number | undefined {
  return typeof written === "number" && Number.isFinite(written) && written > 0 ? written : undefined;
}

type DriverStoreHooks = { readonly keys: readonly string[] };

const driverSlot = perProcess<{ current: DriverStoreHooks }>("store-driver", () => ({ current: { keys: [] } }));

export function registerDriverKeys(hooks: DriverStoreHooks): void {
  driverSlot.current = hooks;
}

/** Whether a document as written down holds anything of its driver's, by the keys the driver names. */
export const driverKept = (doc: Record<string, unknown>): boolean => driverSlot.current.keys.some((key) => key in doc);

/** A document's summary for the list, from its JSON and stored history counts. */
export function summaryOf(id: string, doc: Record<string, unknown>, beside: { versions: number; updatedAt: number; worked: boolean }): StoredSummary {
  const printed = "printed" in doc ? readPrinted(doc.printed) : undefined;
  return {
    id,
    ...(typeof doc.title === "string" && doc.title ? { title: doc.title } : {}),
    ...(typeof doc.example === "string" && doc.example ? { example: doc.example } : {}),
    ...(printed !== undefined ? { printed } : {}),
    code: String(doc.code ?? ""),
    ...(typeof doc.filesId === "string" ? { filesId: doc.filesId } : {}),
    ...(typeof doc.built === "string" ? { built: doc.built } : {}),
    ...(doc.failed === true ? { failed: true as const } : {}),
    ...(Array.isArray(doc.members) ? { members: readMembers(doc.members) } : {}),
    ...beside,
  };
}

/** What the document list needs of a document, without its versions. */
export interface StoredSummary {
  id: string;
  title?: string;
  example?: string;
  /** Epoch ms when last exported toward a printer (`3mf-bambu`). */
  printed?: number;
  code: string;
  filesId?: string;
  built?: string;
  failed?: true;
  /** A project's parts (src/document/projects.ts); none on a document that is no project. */
  members?: Member[];
  versions: number;
  updatedAt: number;
  worked: boolean;
}

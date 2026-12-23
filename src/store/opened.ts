import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DOCS, readKv, writeKv } from "./store";

/** The document last opened or changed on the desktop app (`src/routes/api/desktop/home.ts`), kept in `documents.db`. */
const KEY = "opened";
const LEGACY_FILE = () => join(DOCS, "opened.json");

/** The document last opened or changed, migrating legacy `opened.json` once if present. */
export function lastOpened(): string | undefined {
  const kept = readKv(KEY);
  if (kept) return kept;
  const legacy = LEGACY_FILE();
  if (!existsSync(legacy)) return undefined;
  try {
    const id = (JSON.parse(readFileSync(legacy, "utf8")) as { id?: unknown } | null)?.id;
    if (typeof id === "string" && id) {
      writeKv(KEY, id);
      rmSync(legacy, { force: true });
      return id;
    }
  } catch {
    // Ignore unreadable legacy file.
  }
  return undefined;
}

/** A document opened or changed: written down as the last one, where it is another. */
export function opened(id: string): void {
  if (lastOpened() === id) return;
  writeKv(KEY, id);
}

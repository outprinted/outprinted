import { useState } from "react";
import { Input } from "@platform/ui/input.tsx";
import { answered, sendJson } from "@platform/ui/fetch.ts";

/** A change of a project's parts (`/api/session/<id>/parts`, commands/project.ts PARTS_ROUTE), from the Project tab or the document's menu. */
export async function changeParts(projectId: string, body: unknown): Promise<{ ok: boolean; error?: string; id?: string }> {
  return answered<{ ok: boolean; error?: string; id?: string }>(sendJson(`/api/session/${encodeURIComponent(projectId)}/parts`, body), { ok: false, error: "the server did not answer" });
}

/**
 * The name a part is linked by, `part("name")`, in a field that changes
 * it: Enter renames it, which rewrites every program of the project that
 * links it (commands/rename.ts), and Escape leaves it. Why a name is
 * refused is said under the field, which stays for another.
 */
export function LinkNameField({ name, onRename, onDone }: { name: string; onRename: (name: string) => Promise<string | null>; onDone: () => void }) {
  const [said, setSaid] = useState(name);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const next = said.trim();
    if (!next || next === name) return onDone();
    setWorking(true);
    setError(null);
    const refused = await onRename(next);
    setWorking(false);
    if (refused) return setError(refused);
    onDone();
  };
  return (
    <div className="flex flex-col gap-1">
      <label className="flex items-center gap-0.5 font-mono text-meta text-muted-foreground">
        part("
        <Input
          autoFocus
          data-own-escape
          value={said}
          disabled={working}
          aria-label="Link name"
          autoComplete="off"
          spellCheck={false}
          className="h-7 min-w-0 flex-1 px-1.5 font-mono text-meta md:text-meta"
          onFocus={(e) => e.target.select()}
          onChange={(e) => setSaid(e.target.value)}
          onKeyDown={(e) => {
            // A word still being composed takes its own Enter and Escape.
            if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
            e.preventDefault();
            if (e.key === "Enter") void submit();
            else onDone();
          }}
        />
        ")
      </label>
      {error ? (
        <p role="alert" className="text-destructive text-meta">
          {error}
        </p>
      ) : (
        <p className="text-dim text-meta">{working ? "Rewriting the programs that link it…" : "Enter renames it in every program of the project that links it, each a new version; Escape leaves it."}</p>
      )}
    </div>
  );
}

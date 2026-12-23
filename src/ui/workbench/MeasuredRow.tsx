import { PencilIcon } from "lucide-react";
import { useState } from "react";
import { switchable } from "../../cad/measure/sheet";
import type { Panel } from "../../shared/types";
import { Button } from "@platform/ui/button.tsx";
import { Input } from "@platform/ui/input.tsx";
import { cn } from "@platform/ui/utils.ts";
import { sendJson } from "@platform/ui/fetch.ts";

/** The words for a unit a reading is typed in, where its symbol reads badly in a sentence ("in in"). */
const UNIT_WORDS: Record<string, string> = { in: "inches" };

/**
 * A size on the Parameters tab's Measured list, as the build reads it: its
 * reading and how it was measured, whether it is the project's, shared by
 * every part, and the person's correction of it, typed in its unit, which
 * the server keeps in the measurements.json it is read from (measure's
 * routes.ts `size`), and says where the build on screen does not take it now.
 */
export function MeasuredRow({ sessionId, size: m, busy }: { sessionId: string; size: Panel["measured"][number]; busy: boolean }) {
  const [typing, setTyping] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const edit = (text: string | null) => {
    setTyping(text);
    setError(null);
    setNote(null);
  };
  const save = async () => {
    if (!typing?.trim()) return edit(null);
    setSaving(true);
    setError(null);
    const res = await sendJson(`/api/session/${encodeURIComponent(sessionId)}/size`, { step: m.step, reading: typing }).catch(() => null);
    const said = (await res?.json().catch(() => null)) as { error?: string; note?: string } | null;
    setSaving(false);
    if (!res?.ok) return setError(said?.error ?? "The correction could not be kept: the server did not answer.");
    setTyping(null);
    setNote(said?.note ?? null);
  };
  const where = m.of ? "the project's measurements, and every part that reads it is rebuilt" : "this document's measurements";
  const unit = m.unit ?? "mm";
  const typed = `in ${UNIT_WORDS[unit] ?? unit}${switchable({ unit }) ? `, or with its unit (${unit === "mm" ? "5/16 in" : "8 mm"})` : ""}`;
  return (
    <div className="py-1" title={m.line === undefined ? "Not read by this program: the project's, shared by its parts" : `line ${m.line}`} data-testid="measured-size">
      <div className="flex min-w-0 items-baseline gap-2 text-meta">
        <span className="shrink-0 font-mono text-muted-foreground">{m.step}</span>
        {typing === null ? (
          <span className={cn("truncate", m.reading ? "text-foreground" : "text-warning")}>{m.reading ?? "not on file: measure it"}</span>
        ) : (
          <Input
            autoFocus
            aria-label={`Corrected reading of ${m.step}`}
            className="h-6 min-w-0 flex-1 px-1.5 text-meta"
            value={typing}
            disabled={saving}
            onChange={(e) => setTyping(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void save();
              if (e.key === "Escape") edit(null);
            }}
          />
        )}
        {m.of && <span className="shrink-0 rounded-sm bg-surface-3 px-1 text-dim">project's</span>}
        <span className="flex-1" />
        {m.reading && typing === null && (
          <Button size="icon-sm" variant="ghost" className="shrink-0 self-center" disabled={busy} title={`Correct this reading: kept in ${where}`} aria-label={`Correct ${m.step}`} onClick={() => edit("")}>
            <PencilIcon />
          </Button>
        )}
        {typing !== null && (
          <Button size="xs" variant="outline" className="shrink-0 self-center" disabled={saving || busy} onClick={() => void save()}>
            Save
          </Button>
        )}
      </div>
      {m.how && (
        <p className="text-dim text-meta">
          {m.how}
          {m.unsure && <span className="text-warning"> · marked not sure</span>}
          {m.over && <span> · this part's own, in place of the project's {m.over}</span>}
        </p>
      )}
      {typing !== null && (
        <p className="text-dim text-meta">
          Type the reading as on the sheet, {typed}; it goes into {where}.
        </p>
      )}
      {note && <p className="text-dim text-meta">{note}</p>}
      {error && (
        <p role="alert" className="text-destructive text-meta">
          {error}
        </p>
      )}
    </div>
  );
}

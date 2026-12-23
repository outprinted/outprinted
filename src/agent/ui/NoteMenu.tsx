import { useQuery } from "@tanstack/react-query";
import { FilePlusIcon, FileTextIcon, NotebookPenIcon } from "lucide-react";
import { useState } from "react";
import type { Picked } from "./Transcript";
import { Button } from "@platform/ui/button.tsx";
import { Popover } from "@platform/ui/popover.tsx";
import { projectFiles } from "../../ui/state/files";
import { keepNote, newNotePath, noteFiles } from "../../ui/state/notes";

/**
 * Save to note, for a whole assistant answer (the row under it): a new note or
 * one more entry in a Markdown file of the project (state/notes.ts). Once it
 * is saved, Open shows the note in Files.
 */

interface Props {
  sessionId: string;
  /** The project as it stands (DocumentView.project): its files, read as the Files tab reads them, name a new note. */
  project?: string;
  picked: Picked;
  /** A turn is changing the document: nothing can be saved until it ends. */
  busy: boolean;
  /** Show a note in Files. */
  onOpen: (path: string) => void;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** One entry: the Markdown as it was written, then who said it and when — "— agent, 2 Oct 2026 14:32", the same in any browser's language. */
function noteEntry(picked: Picked, now: Date): string {
  const d = picked.at ? new Date(picked.at) : now;
  const pad = (n: number) => String(n).padStart(2, "0");
  const when = `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${picked.text.trim()}\n\n— agent, ${when}\n`;
}

/** Under an answer: the button, with the menu in a popover. */
export function AnswerNote(props: Props) {
  return (
    <Popover
      // As the answer's Copy beside it: a small ghost button.
      className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-meta text-muted-foreground hover:bg-surface-3 hover:text-foreground pointer-coarse:h-9 [&_svg]:size-3.5"
      label={
        <>
          <NotebookPenIcon /> Save to note
        </>
      }
      title="Keep this answer in a note among the project's files"
      panelClassName="w-72 max-w-[calc(100vw-24px)]"
    >
      {(close) => <NoteMenu {...props} close={close} />}
    </Popover>
  );
}

function NoteMenu({ sessionId, project, picked, close, busy, onOpen }: Props & { close: () => void }) {
  /** The project's files, once read: a new note's name must be free. */
  const listed = useQuery(projectFiles(sessionId, project));
  const files = listed.data?.files.map((f) => f.path) ?? null;
  const [working, setWorking] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [notSaved, setNotSaved] = useState<string | null>(null);
  const error = notSaved ?? (listed.isError ? "The project's files could not be read." : null);

  const save = async (path: string, fresh: boolean) => {
    setWorking(true);
    setNotSaved(null);
    try {
      const r = await keepNote(sessionId, path, noteEntry(picked, new Date()), fresh);
      if (r.ok) setSaved(path);
      else setNotSaved(r.error ?? "It was not saved.");
    } finally {
      setWorking(false);
    }
  };

  if (saved) {
    return (
      <div className="flex items-center gap-2 pl-1.5 text-meta" role="status">
        <span className="min-w-0 flex-1 truncate text-foreground">Saved to {saved}</span>
        <Button size="xs" variant="outline" onClick={() => (onOpen(saved), close())}>
          Open
        </Button>
      </div>
    );
  }
  const fresh = newNotePath(picked.text, files ?? []);
  const others = noteFiles(files ?? []);
  const item = "flex w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-surface-3 disabled:opacity-40 disabled:hover:bg-transparent";
  return (
    <div className="text-meta" role="menu" aria-label="Save to note">
      {busy && <p className="px-2 py-1 text-muted-foreground">The agent is working on this document; save when it has finished.</p>}
      {error && <p role="alert" className="px-2 py-1 text-destructive">{error}</p>}
      <button type="button" role="menuitem" className={item} disabled={busy || working || !files} onClick={() => void save(fresh, true)} title={`A new note, ${fresh}`}>
        <FilePlusIcon className="size-4 shrink-0 text-dim" />
        <span className="shrink-0 text-foreground">New note</span>
        <span className="min-w-0 truncate font-mono text-dim">{fresh}</span>
      </button>
      {others.length > 0 && <div className="px-2 pt-1.5 pb-0.5 text-dim">Add to</div>}
      <div className="thin-scrollbar max-h-48 overflow-y-auto">
        {others.map((path) => (
          <button key={path} type="button" role="menuitem" className={item} disabled={busy || working} onClick={() => void save(path, false)}>
            <FileTextIcon className="size-4 shrink-0 text-dim" />
            <span className="min-w-0 truncate font-mono text-foreground">{path}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

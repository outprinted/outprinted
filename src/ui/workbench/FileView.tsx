import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftIcon, DownloadIcon, PencilIcon, TextCursorInputIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { CodeBlock } from "@platform/ui/code-block.tsx";
import { Button } from "@platform/ui/button.tsx";
import { LinkedFiles, Response } from "@platform/ui/Response.tsx";
import { readResult, sendJson } from "@platform/ui/fetch.ts";
import { fileUrl } from "../state/files";
import { newNotePath } from "../state/notes";

/**
 * One file of the project, opened from Files in place of its list: a note
 * (.md) as Markdown, with Edit to change it — the one kind the page writes
 * (the file route's PUT) — the program and any other text highlighted to
 * read, a picture as itself. It reads the file again whenever the project
 * moves, so what the agent writes shows; text being edited stays in hand
 * with the text it was begun from, and Save is refused once the file no
 * longer reads that. Any file but the program's main file can be renamed here or in the
 * list (RenameField), and a new note is named as it is written (NewNote).
 */

/** Highlighter grammar for a file extension: Python for build123d sources, else plain text entries. */
const GRAMMAR: Record<string, string | undefined> = { py: "python", python: "python", json: "json", txt: "text", csv: "text", ini: "text", toml: "text", yaml: "text", yml: "text", c: "text", cpp: "text", hpp: "text", h: "text", ino: "text" };
const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);
const extOf = (path: string) => /\.([^./]+)$/.exec(path.toLowerCase())?.[1] ?? "";

/** How Files opens a file: here (a note, text, a picture), in a tab of the browser's own (a PDF), or not at all. */
export function openKind(path: string): "note" | "text" | "image" | "pdf" | null {
  const ext = extOf(path);
  if (ext === "md") return "note";
  if (GRAMMAR[ext]) return "text";
  if (IMAGE.has(ext)) return "image";
  return ext === "pdf" ? "pdf" : null;
}

/** Saves what `url` gives as the file `name`. */
const save = (url: string, name: string) => Object.assign(document.createElement("a"), { href: url, download: name }).click();

/** Opens a project's file as its kind is shown: by `show`, in Files; in a tab of the browser's own; or, where neither shows it, saved to the computer. */
export function openFile(sessionId: string, path: string, show: (path: string) => void): void {
  const kind = openKind(path);
  if (kind === "pdf") window.open(fileUrl(sessionId, path), "_blank", "noopener");
  else if (kind) show(path);
  else save(fileUrl(sessionId, path, true), path.split("/").pop()!);
}

/**
 * One file as it stands, keyed by the project it is of, as the list is
 * (state/files.ts); one the project no longer holds is `missing`, in the
 * server's words. While the next is read the last stays on screen, unless it
 * was another file's.
 */
export function fileQuery(url: string, path: string, project: string | undefined, enabled: boolean) {
  return queryOptions({
    queryKey: ["file", url, project],
    queryFn: async (): Promise<{ text?: string; missing?: string }> => {
      const r = await fetch(url);
      const body = await r.text();
      if (r.ok) return { text: body };
      let error: string | undefined;
      try {
        const parsed = JSON.parse(body) as { error?: string };
        if (typeof parsed.error === "string") error = parsed.error;
      } catch {
        // Non-JSON error body; fall back to HTTP status text.
      }
      return { missing: error ?? `${path} could not be read (HTTP ${r.status})` };
    },
    enabled: enabled && !!project,
    placeholderData: (previous, before) => (before?.queryKey[1] === url ? previous : undefined),
  });
}

interface Props {
  path: string;
  /** The file route's address for it, and with ?download. */
  url: string;
  download: string;
  /** The project as it stands (DocumentView.project): the file is read again when it moves. */
  project?: string;
  /** A turn is changing the document: a note cannot be saved until it ends. */
  busy: boolean;
  /** Back to the list it was opened from. */
  onClose: () => void;
  /** Give it a new path (Files' rename); what went wrong, or null. Absent for the program's main file, which keeps its name. */
  onRename?: (to: string) => Promise<string | null>;
}

export function FileView({ path, url, download, project, busy, onClose, onRename }: Props) {
  const kind = openKind(path);
  const queries = useQueryClient();
  const read = fileQuery(url, path, project, kind !== "image");
  const { data: file, isPending, isError, error: readError } = useQuery(read);
  const text = file?.text ?? null;
  const missing = file?.missing ?? null;
  const [draft, setDraft] = useState<{ text: string; was: string } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = path.split("/").pop()!;

  const keep = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      const res = await sendJson(url, draft, { method: "PUT" });
      const r = await readResult(res);
      if (!r.ok) {
        // Written meanwhile, by the agent or another tab: the note as it is now is what this draft was read as from here on,
        // so Save writes the person's words over it, and Cancel shows it. Without that, every Save was refused the same way.
        const now = res.status === 409 ? await fetch(url).then((f) => (f.ok ? f.text() : null)).catch(() => null) : null;
        if (now === null) return setError(r.error ?? "The note could not be saved.");
        setDraft({ text: draft.text, was: now });
        return setError(`${name} changed since you opened it. Save writes yours over it; Cancel shows it as it is now.`);
      }
      // Shown as saved at once, and kept on screen until the project the save made is read.
      queries.setQueryData(read.queryKey, { text: draft.text });
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="file-view">
      <div className="flex shrink-0 items-center gap-1 border-border border-b px-2 py-1.5">
        <Button size="icon-sm" variant="ghost" onClick={onClose} aria-label="Back to the files" title="Back to the files">
          <ArrowLeftIcon />
        </Button>
        {renaming && onRename ? (
          <RenameField path={path} busy={busy} onRename={onRename} onDone={() => setRenaming(false)} />
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-body text-foreground" title={path}>
            {path}
          </span>
        )}
        {onRename && !renaming && (
          <Button size="icon-sm" variant="ghost" disabled={busy} onClick={() => setRenaming(true)} aria-label={`Rename ${name}`} title="Rename it; a version, so Undo takes it back">
            <TextCursorInputIcon />
          </Button>
        )}
        {kind === "note" && !draft && text !== null && (
          <Button size="xs" variant="outline" onClick={() => setDraft({ text, was: text })} title="Edit the note; Save makes it a version, so Undo takes it back">
            <PencilIcon /> Edit
          </Button>
        )}
        <Button size="icon-sm" variant="ghost" aria-label={`Download ${name}`} title={`Download ${name}`} onClick={() => save(download, name)}>
          <DownloadIcon />
        </Button>
      </div>
      {error && <div role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">{error}</div>}
      {missing ? (
        <p className="p-4 text-body text-muted-foreground">{missing}</p>
      ) : isError ? (
        <p role="alert" className="p-4 text-body text-destructive">
          {readError instanceof Error ? readError.message : `${path} could not be read.`}
        </p>
      ) : draft ? (
        <NoteEditor label={`Text of ${name}`} text={draft.text} changed={draft.text !== draft.was} busy={busy} saving={saving} onChange={(t) => setDraft({ ...draft, text: t })} onSave={() => void keep()} onCancel={() => (setDraft(null), setError(null))} />
      ) : kind === "image" ? (
        <div className="thin-scrollbar flex min-h-0 flex-1 items-start justify-center overflow-auto p-3">
          <img src={`${url}&project=${project ?? ""}`} alt={name} className="max-w-full rounded-md border border-border" />
        </div>
      ) : text === null ? (
        isPending ? (
          <p className="p-4 text-body text-muted-foreground" aria-live="polite">
            Loading file…
          </p>
        ) : null
      ) : kind === "note" ? (
        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto p-4 text-body">{!text.trim() ? <p className="text-muted-foreground">An empty note. Edit writes in it.</p> : <Note path={path} text={text} />}</div>
      ) : (
        <div className="thin-scrollbar min-h-0 flex-1 overflow-auto p-2">
          {/* As wide as its widest line, so the panel scrolls sideways to it: the block's content-visibility clips whatever is drawn past its own edge. */}
          <CodeBlock code={text} language={GRAMMAR[extOf(path)] ?? "text"} className="w-max min-w-full max-w-none overflow-visible border-0 bg-transparent" />
        </div>
      )}
    </div>
  );
}

/** A note as it reads, what it links to and shows from its own folder, as its writer named it there. */
function Note({ path, text }: { path: string; text: string }) {
  const linked = useContext(LinkedFiles);
  const folder = path.slice(0, path.lastIndexOf("/") + 1);
  return (
    <LinkedFiles.Provider value={(address) => linked(/^(?:[a-z]+:|\/)/i.test(address) ? address : folder + address)}>
      <Response text={text} />
    </LinkedFiles.Provider>
  );
}

/** A path as typed, made one: no leading slash, and the extension `ext` when it names none. */
function pathAs(typed: string, ext: string): string {
  const path = typed.trim().replace(/^\/+/, "");
  return !ext || /\.[^./]+$/.test(path.split("/").pop() ?? "") ? path : `${path}.${ext}`;
}

/**
 * A file's path changed in place: Enter, or leaving the field, renames it;
 * Escape leaves it as it was. The name is selected first, not its folder or
 * extension, as a file manager does; a path typed without an extension keeps
 * the file's own.
 */
export function RenameField({ path, busy, onRename, onDone }: { path: string; busy: boolean; onRename: (to: string) => Promise<string | null>; onDone: () => void }) {
  const [value, setValue] = useState(path);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and then the field going away would both submit: one rename at a time.
  const pending = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  // Focused once the menu it was chosen from has closed, with the name selected once: a later click in it places the caret.
  useEffect(() => {
    const t = setTimeout(() => {
      const slash = path.lastIndexOf("/") + 1;
      const dot = path.lastIndexOf(".");
      field.current?.focus();
      field.current?.setSelectionRange(slash, dot > slash ? dot : path.length);
    });
    return () => clearTimeout(t);
  }, [path]);
  const submit = async () => {
    if (pending.current) return;
    const to = pathAs(value, extOf(path));
    if (!to || to === path) return onDone();
    pending.current = true;
    setWorking(true);
    const problem = await onRename(to);
    pending.current = false;
    setWorking(false);
    if (problem) setError(problem);
    else onDone();
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <input
        aria-label={`New name for ${path}`}
        className="h-7 min-w-0 rounded border border-border-strong bg-background px-1.5 font-mono text-body text-foreground outline-none focus:border-primary"
        ref={field}
        value={value}
        disabled={busy || working}
        onChange={(e) => (setValue(e.target.value), setError(null))}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
          if (e.key === "Escape") {
            // Nor does the field going away after Escape rename it.
            pending.current = true;
            onDone();
          }
        }}
        onBlur={() => void (error ? undefined : submit())}
      />
      {error && <p role="alert" className="text-destructive text-meta">{error}</p>}
    </div>
  );
}

/**
 * A note begun in Files: an empty editor and its name, which follows its
 * first line in notes/ — as a note kept from the conversation is named after
 * its first words (state/notes.ts) — until a name of the user's own is typed.
 */
export function NewNote({ taken, url, busy, onClose, onSaved }: {
  /** The project's files: the new note's name must be free. */
  taken: string[];
  /** The file route's address for a path. */
  url: (path: string) => string;
  busy: boolean;
  onClose: () => void;
  /** Saved as `path`: show it. */
  onSaved: (path: string) => void;
}) {
  const [text, setText] = useState("");
  /** The name typed, or null while it follows the first line. */
  const [name, setName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const path = name === null ? newNotePath(text.split("\n").find((l) => l.trim()) ?? "", taken) : pathAs(name, "md");

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const r = await readResult(await sendJson(url(path), { text, was: null }, { method: "PUT" }));
      if (r.ok) onSaved(path);
      else setError(r.error ?? "The note could not be saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="file-view">
      <div className="flex shrink-0 items-center gap-1 border-border border-b px-2 py-1.5">
        <Button size="icon-sm" variant="ghost" onClick={onClose} aria-label="Back to the files" title="Back to the files">
          <ArrowLeftIcon />
        </Button>
        <input
          aria-label="Name of the new note"
          className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-1.5 font-mono text-body text-foreground outline-none focus:border-primary"
          value={name ?? path}
          title={name === null ? "Named after its first line until you type a name" : undefined}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      {error && <div role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">{error}</div>}
      <NoteEditor label="Text of the new note" text={text} changed={!!text.trim() && !!path} busy={busy} saving={saving} onChange={setText} onSave={() => void save()} onCancel={onClose} placeholder="# A title, then anything in Markdown" />
    </div>
  );
}

/** A note's Markdown being written, with Save and Cancel under it. */
function NoteEditor({ label, text, changed, busy, saving, onChange, onSave, onCancel, placeholder }: {
  label: string;
  text: string;
  /** There is something to save. */
  changed: boolean;
  busy: boolean;
  saving: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  placeholder?: string;
}) {
  return (
    <>
      <textarea
        aria-label={label}
        className="thin-scrollbar field-sizing-content min-h-48 flex-1 resize-none bg-background p-3 font-mono text-meta text-foreground leading-relaxed outline-none placeholder:text-dim"
        value={text}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        autoFocus
      />
      <div className="flex shrink-0 items-center gap-2 border-border border-t px-3 py-2">
        <Button size="sm" disabled={busy || saving || !changed} onClick={onSave}>
          {saving ? "Saving…" : "Save"}
        </Button>
        <Button size="sm" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <span className="min-w-0 flex-1 truncate text-right text-dim text-meta">{busy ? "The agent is working; save when it has finished." : changed ? "Unsaved" : ""}</span>
      </div>
    </>
  );
}

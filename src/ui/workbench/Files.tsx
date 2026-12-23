import { ChevronDownIcon, ChevronRightIcon, DownloadIcon, FileCodeIcon, FileIcon, FileImageIcon, FileTextIcon, FolderIcon, InfoIcon, MoreHorizontalIcon, PackageIcon, PlusIcon, TextCursorInputIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import type { Ask } from "./rail";
import { readResult, sendJson } from "@platform/ui/fetch.ts";
import { type Entry, fileUrl, projectFiles } from "../state/files";
import { Button } from "@platform/ui/button.tsx";
import { ConfirmDialog } from "@platform/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { cn } from "@platform/ui/utils.ts";
import { FileView, NewNote, openFile, openKind, RenameField } from "./FileView";
import { openSiteDialog } from "./siteDialogs";
import { BUILD123D } from "../cad/build123d";
import { CAD_FILE_HELPER } from "../cad/workbench";
import { plural, size } from "@platform/shared/fmt.ts";

/**
 * Project files browser: main program, libraries, notes, images, PDFs, and
 * imported CAD models (`CAD_FILE_HELPER` in `src/ui/cad/workbench.tsx` supplies
 * model icons, Use in part, and Rebuild as parameters…). Every mutation commits
 * a version (`src/commands/draft.ts changeFiles`) so Undo and History track it.
 * A kit's folder is marked with the version installed, and a newer one the
 * computer's list of kits knows of is offered as an update (Kits.tsx).
 */

interface Folder {
  name: string;
  path: string;
  folders: Map<string, Folder>;
  files: Entry[];
  /** Files in it and in every folder below. */
  count: number;
  size: number;
}

/** The files as folders, each folder's own files and subfolders sorted by name. */
function treeOf(files: Entry[]): Folder {
  const root: Folder = { name: "", path: "", folders: new Map(), files: [], count: 0, size: 0 };
  for (const f of files) {
    const parts = f.path.split("/");
    let at = root;
    at.count++;
    at.size += f.size;
    for (let i = 0; i < parts.length - 1; i++) {
      let next = at.folders.get(parts[i]);
      if (!next) at.folders.set(parts[i], (next = { name: parts[i], path: parts.slice(0, i + 1).join("/"), folders: new Map(), files: [], count: 0, size: 0 }));
      at = next;
      at.count++;
      at.size += f.size;
    }
    at.files.push(f);
  }
  return root;
}

/** A folder this big starts closed: a library's hundreds of files would bury the rest. */
const OPEN_UP_TO = 12;

function iconOf(path: string) {
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(path)) return FileImageIcon;
  if (/\.(pdf|txt|md)$/i.test(path)) return FileTextIcon;
  if (/\.(cpp|hpp|h|c|scad|py|json|csv)$/i.test(path)) return FileCodeIcon;
  return FileIcon;
}

interface Props {
  sessionId: string;
  /** The project as it stands (DocumentView.project): the list, and a file open, are read again when it moves. */
  project?: string;
  /**
   * The project holds work no build has taken yet (DocumentView.draft). The
   * view's, and not something read with the list: the list is read again
   * only when the project moves, and a build that takes the draft as it is
   * leaves the same files, so a flag that came with the list said "Unbuilt
   * changes" after the version was saved, until the tab was opened again.
   */
  draft: boolean;
  /** A turn is changing the document: nothing can be added, removed or placed until it ends. */
  busy: boolean;
  /** How the agent is asked what a file action asks of it (rail.ts): a model file rebuilt. */
  onAsk: (a: Ask) => void;
  /** The file open in place of the list, or null for the list. */
  open: string | null;
  onOpen: (path: string | null) => void;
  /** Files dropped elsewhere on the page, to add as a drop here would; `onDropped` says they were taken. */
  dropped: File[] | null;
  onDropped: () => void;
}

export function Files({ sessionId, project, draft, busy, onAsk, open, onOpen, dropped, onDropped }: Props) {
  const { data: listed } = useQuery(projectFiles(sessionId, project));
  const files = listed?.files ?? null;
  /** The kits installed, by their folder; those a newer version of is out, to offer it. */
  const kitAt = useMemo(() => new Map((listed?.kits ?? []).map((k) => [k.slug, k])), [listed]);
  const newer = (listed?.kits ?? []).filter((k) => k.newest > k.version);
  /** The files the program places already (the files route's `placed`). */
  const placed = useMemo(() => new Set(listed?.placed), [listed]);
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  /** A new note is being written, before it is saved. */
  const [writing, setWriting] = useState(false);
  /** The file whose name is being changed in the list. */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const renameChosen = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const base = `/api/session/${encodeURIComponent(sessionId)}`;

  /** One change to the project; the view's new project brings the new list. */
  const act = useCallback(async (what: string, request: () => Promise<Response>) => {
    setWorking(what);
    setError(null);
    try {
      const r = await readResult(await request());
      if (!r.ok) setError(r.error ?? "The change could not be applied.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(null);
    }
  }, []);

  const upload = useCallback(
    (list: File[]) => {
      if (!list.length) return;
      const form = new FormData();
      form.set("dir", "assets");
      for (const f of list) form.append("file", f);
      void act(`Adding ${list.length === 1 ? list[0].name : `${list.length} files`}…`, () => fetch(`${base}/files`, { method: "POST", body: form }));
    },
    [act, base],
  );
  const remove = (path: string) => setConfirmRemove(path);
  const confirmRemoveFile = () => {
    if (!confirmRemove) return;
    const path = confirmRemove;
    setConfirmRemove(null);
    void act(`Removing ${path}…`, () => fetch(`${base}/files?path=${encodeURIComponent(path)}`, { method: "DELETE" }));
  };
  /** Rename a file, a version of its own; what went wrong, or null. An open file stays open under its new name. */
  const rename = async (path: string, to: string): Promise<string | null> => {
    try {
      const r = await readResult(await sendJson(`${base}/files?path=${encodeURIComponent(path)}`, { to }, { method: "PATCH" }));
      if (!r.ok) return r.error ?? "The file could not be renamed.";
      if (open === path) onOpen(to);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  const url = (path: string, download = false) => fileUrl(sessionId, path, download);

  const tree = useMemo(() => treeOf(files ?? []), [files]);
  const isOpen = (f: Folder) => (f.count <= OPEN_UP_TO) !== toggled.has(f.path);
  const flip = (path: string) =>
    setToggled((t) => {
      const n = new Set(t);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });

  /** Files dropped while the agent works, added once it has finished rather than let go of unsaid. */
  const [held, setHeld] = useState<File[] | null>(null);
  // Dropped here, a file is added to the project; the window's own drop (the message box's attachments) never sees it.
  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const files = [...e.dataTransfer.files];
    setHeld((h) => [...(h ?? []), ...files]);
  };
  // Dropped elsewhere on the page, where nothing else takes it: added as if dropped here.
  useEffect(() => {
    if (!dropped) return;
    onDropped();
    setHeld((h) => [...(h ?? []), ...dropped]);
  }, [dropped, onDropped]);
  useEffect(() => {
    if (!held?.length || busy) return;
    setHeld(null);
    upload(held);
  }, [held, busy, upload]);

  const disabled = busy || !!working;
  const { main, sources } = BUILD123D;
  const others = (files ?? []).filter((f) => f.path !== main);
  const action = CAD_FILE_HELPER;
  const partsOf = useMemo(() => action.of({ files: files ?? [], main, sources, placed }), [action, files, main, sources, placed]);

  const fileRow = (f: Entry, depth: number) => {
    const name = f.path.split("/").pop()!;
    const parts = partsOf?.({ path: f.path, name, busy, disabled, base, act: (what, request) => void act(what, request), ask: (words) => onAsk({ words }) });
    const Icon = parts?.icon ?? iconOf(f.path);
    const kind = openKind(f.path);
    return (
      <div key={f.path} className="flex min-h-9 items-center gap-2 border-border/70 border-b pr-2 py-1" style={{ paddingLeft: 12 + depth * 14 }} data-testid="file-row" data-path={f.path}>
        <Icon className="size-4 shrink-0 text-dim" />
        {renaming === f.path ? (
          <RenameField path={f.path} busy={busy} onRename={(to) => rename(f.path, to)} onDone={() => setRenaming(null)} />
        ) : kind ? (
          <button
            type="button"
            className="min-w-0 flex-1 truncate text-left text-body text-foreground hover:underline"
            title={kind === "pdf" ? `Open ${f.path} in a new tab` : `Open ${f.path}`}
            onClick={() => openFile(sessionId, f.path, onOpen)}
          >
            {name}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-body text-foreground" title={f.path}>
            {name}
          </span>
        )}
        {parts?.note && (
          <span className="shrink-0 text-dim" title={parts.note}>
            <InfoIcon className="size-3.5" />
          </span>
        )}
        <span className="shrink-0 font-mono text-dim text-meta">{size(f.size)}</span>
        {parts?.action}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label={`More for ${name}`}>
              <MoreHorizontalIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="border-border-strong bg-surface-2"
            // Rename puts focus in its field: the menu does not take it back to its button as it closes.
            onCloseAutoFocus={(e) => {
              if (renameChosen.current) e.preventDefault();
              renameChosen.current = false;
            }}
          >
            <DropdownMenuItem asChild>
              <a href={url(f.path, true)} download={name}>
                <DownloadIcon className="mr-2 size-4" /> Download
              </a>
            </DropdownMenuItem>
            {parts?.menu}
            {f.path !== main && (
              <>
                <DropdownMenuItem disabled={disabled} onSelect={() => ((renameChosen.current = true), setRenaming(f.path))}>
                  <TextCursorInputIcon className="mr-2 size-4" /> Rename
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={disabled} className="text-destructive" onSelect={() => remove(f.path)}>
                  <Trash2Icon className="mr-2 size-4" /> Remove
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  const folderRows = (folder: Folder, depth: number): ReactNode[] => [
    ...[...folder.folders.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((sub) => {
        const open = isOpen(sub);
        return [
          <button
            key={`dir:${sub.path}`}
            type="button"
            className="flex min-h-9 w-full items-center gap-2 border-border/70 border-b pr-3 py-1 text-left hover:bg-surface-2"
            style={{ paddingLeft: 12 + depth * 14 }}
            onClick={() => flip(sub.path)}
            aria-expanded={open}
          >
            {open ? <ChevronDownIcon className="size-4 shrink-0 text-dim" /> : <ChevronRightIcon className="size-4 shrink-0 text-dim" />}
            {kitAt.has(sub.path) ? <PackageIcon className="size-4 shrink-0 text-primary" /> : <FolderIcon className="size-4 shrink-0 text-dim" />}
            <span className="min-w-0 flex-1 truncate text-body text-foreground">{sub.name}</span>
            {kitAt.has(sub.path) ? (
              <span className="shrink-0 text-meta text-primary" data-testid="kit-mark">
                Kit · {kitAt.get(sub.path)!.version}
              </span>
            ) : (
              <span className="shrink-0 font-mono text-dim text-meta">
                {plural(sub.count, "file")} · {size(sub.size)}
              </span>
            )}
          </button>,
          ...(open ? folderRows(sub, depth + 1) : []),
        ];
      }),
    ...folder.files.sort((a, b) => a.path.localeCompare(b.path)).map((f) => fileRow(f, depth)),
  ];

  // A file open, a note being written, or the list. The note keeps its place in the tree while a file is looked at,
  // hidden, so what is written in it is there on coming back; React would make a new one, empty, anywhere else.
  return (
    <>
      {open && <FileView path={open} url={url(open)} download={url(open, true)} project={project} busy={busy} onClose={() => onOpen(null)} onRename={open === main ? undefined : (to) => rename(open, to)} />}
      {writing && (
        <div className={open ? "hidden" : "contents"}>
          <NewNote taken={(files ?? []).map((f) => f.path)} url={url} busy={busy} onClose={() => setWriting(false)} onSaved={(path) => (setWriting(false), onOpen(path))} />
        </div>
      )}
      {!open && !writing && list()}
      <ConfirmDialog
        open={confirmRemove !== null}
        onOpenChange={(o) => !o && setConfirmRemove(null)}
        title="Remove file?"
        description={confirmRemove ? `Remove ${confirmRemove} from the project? It is a version of its own, so Undo brings the file back.` : ""}
        confirmLabel="Remove"
        onConfirm={confirmRemoveFile}
      />
    </>
  );

  function list() {
    return (
    <div
      className={cn("flex min-h-0 flex-1 flex-col", dragging && "bg-primary/5 ring-2 ring-primary/40 ring-inset")}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      data-testid="files"
    >
      <div className="flex shrink-0 items-center gap-2 border-border border-b px-3 py-2">
        <Button size="xs" variant="outline" disabled={disabled} onClick={() => input.current?.click()}>
          <UploadIcon /> Upload
        </Button>
        <Button size="xs" variant="outline" disabled={!files} onClick={() => setWriting(true)} title="Write a note of your own, in notes/">
          <PlusIcon /> New note
        </Button>
        <span className="min-w-0 flex-1 truncate text-dim text-meta" title={`A photo, a drawing, a PDF${action.takes ? `, ${action.takes}` : ""}: into assets/, as a version`}>
          {held?.length ? `${held.length === 1 ? held[0].name : `${held.length} files`} will be added when the agent has finished.` : busy ? "The agent is working; files dropped now are added when it has finished." : "or drop files here"}
        </span>
        <input
          ref={input}
          type="file"
          multiple
          className="hidden"
          data-testid="files-input"
          onChange={(e) => {
            upload([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
      </div>
      {working && <div className="border-border border-b px-3 py-2 text-meta text-muted-foreground" aria-live="polite">{working}</div>}
      {error && <div role="alert" className="border-destructive/40 border-b bg-destructive/10 px-3 py-2 text-destructive text-meta">{error}</div>}
      {draft && <div className="border-border border-b px-3 py-2 text-meta text-muted-foreground">Unbuilt changes: these are the files the next build will have.</div>}
      <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
        {files && !others.length && (
          <div className="flex flex-col items-center gap-2 p-6 text-center text-muted-foreground">
            <UploadIcon className="size-5 text-dim" />
            <p className="text-body">{`Nothing beside ${main} yet. Add ${action?.takes ? `a photo, a datasheet, ${action.takes}` : "a photo or a datasheet"}${action?.empty ? `, and ${action.empty}` : ""}.`}</p>
          </div>
        )}
        {folderRows(tree, 0)}
        {newer.map((k) => (
          <div key={k.slug} className="m-3 space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2.5" data-testid="kit-update">
            <p className="font-medium text-body text-foreground">
              {k.name} version {k.newest} is out
            </p>
            <p className="text-meta text-muted-foreground">This part has version {k.version}. Updating makes a new version of the part with the kit's new files, so you can compare and undo.</p>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => openSiteDialog({ kind: "kits", slug: k.slug })}>
              Update this part
            </Button>
          </div>
        ))}
      </div>
      {files && others.length > 0 && (
        <div className="shrink-0 border-border border-t px-3 py-1.5 text-dim text-meta">
          {plural(tree.count, "file")} · {size(tree.size)}
        </div>
      )}
    </div>
    );
  }
}

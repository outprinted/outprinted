import { ChevronDownIcon, DownloadIcon, ExternalLinkIcon, GlobeIcon, InfoIcon, type LucideIcon, TriangleAlertIcon } from "lucide-react";
import { exportName, exportPath } from "../../shared/exports";
import { Popover, MenuItem } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { CAD_PAGE_WORDS } from "../cad/words";
import { usePrinterMake } from "../cad/print/Printer";
import { CAD_EXPORTS, CAD_OPENERS, type PageExport, type PageOpener } from "./exports";

/**
 * Export, as a document action in the app bar. Each format (`CAD_EXPORTS`,
 * exports.ts), is a row: its icon, its name, what it is for in a few words
 * and its file's extension, more on hover. The rows are grouped by what the
 * file is of (`grouped`): a build as its kind makes it (a part laid out to
 * print), the build as it is built (STEP, GLB), the project; each group
 * titled (words.ts `exportGroups`) and first in it the entries that open one of its exports
 * in another app (`CAD_OPENERS`, exports.ts), those for the person's
 * printer's make (`opens`), each offered as its export is,
 * its link asked for as the menu opens (`openerLink`). The menu says which
 * build the files are of — after a failed edit that is the last successful
 * version, not the text in the editor.
 */
export function ExportMenu({ sessionId, title, version, label, failed, hasBuild, hasCode, onPublish, compact }: { sessionId: string | null; title: string | null; version: number; label?: string; failed: boolean; hasBuild: boolean; hasCode: boolean; onPublish?: () => void; compact?: boolean }) {
  const nothing = !hasBuild && !hasCode && !onPublish;
  const unavailable = (e: PageExport) => !sessionId || (e.ofBuild ? !hasBuild : !hasCode);
  const doc = sessionId ? { id: sessionId, title, versions: version } : null;
  const make = usePrinterMake();
  const openers = CAD_OPENERS.filter((o) => o.opens(make));
  return (
    <Popover
      align="end"
      disabled={nothing}
      panelClassName="w-[min(360px,calc(100vw-24px))]"
      label={
        compact ? (
          // On a phone export is not the main thing to do: an icon beside Undo, the formats a tap away.
          <span className={`inline-flex size-control items-center justify-center rounded-md text-foreground hover:bg-surface-3 ${nothing ? "opacity-40" : ""}`} aria-label="Export">
            <DownloadIcon className="size-4" />
          </span>
        ) : (
          <span className={`inline-flex h-control items-center gap-1.5 rounded-md bg-primary px-3 font-medium text-body text-primary-foreground hover:bg-primary-strong ${nothing ? "opacity-40" : ""}`}>
            <DownloadIcon className="size-4" />
            Export
            <ChevronDownIcon className="size-4 opacity-70" />
          </span>
        )
      }
      title={CAD_PAGE_WORDS.exports}
    >
      {(close) => (
        <div>
          <div className="mb-1 border-border border-b px-2.5 pt-1.5 pb-2.5">
            <p className="flex items-baseline gap-2">
              <span className="shrink-0 font-medium text-body text-foreground">Version #{version}</span>
              {label && <span className="min-w-0 truncate text-dim text-meta">{label}</span>}
            </p>
            {failed && (
              <p className="mt-1.5 flex items-start gap-1.5 rounded-md bg-warning/10 p-2 text-meta text-warning">
                <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
                The current program does not build. These files are of version #{version}
                , the last successful build — the model you see.
              </p>
            )}
          </div>
          {grouped(CAD_EXPORTS, openers).map((g) => (
            <section key={g.of} aria-label={g.title}>
              {g.title && <p className="px-2.5 pt-2 pb-1 font-medium text-dim text-meta uppercase tracking-wide">{g.title}</p>}
              {g.openers.map((o) => (
                <OpenerItem key={o.command.name} opener={o} doc={doc} disabled={unavailable(openedExport(o))} close={close} />
              ))}
              {g.exports.map((f) => (
                <MenuItem key={f.id} href={sessionId ? exportPath(sessionId, f.id) : undefined} download disabled={unavailable(f)} title={f.explain} onSelect={close}>
                  <Glyph icon={f.icon} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="font-medium">{f.name}</span>
                    <span className="text-meta text-muted-foreground">{f.summary}</span>
                  </span>
                  <span className="shrink-0 rounded border border-border-strong px-1 py-0.5 font-mono text-[11px] text-dim leading-none">.{f.file?.extension ?? f.id}</span>
                </MenuItem>
              ))}
            </section>
          ))}
          {onPublish && (
            <section aria-label="Share" className="mt-1 border-border border-t pt-1">
              <p className="px-2.5 pt-1.5 pb-1 font-medium text-dim text-meta uppercase tracking-wide">Share</p>
              <MenuItem
                title="A page anyone with its link can open"
                onSelect={() => {
                  close();
                  onPublish();
                }}
              >
                <Glyph icon={GlobeIcon} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium">Publish…</span>
                  <span className="text-meta text-muted-foreground">A page anyone with its link can open</span>
                </span>
              </MenuItem>
            </section>
          )}
        </div>
      )}
    </Popover>
  );
}

/** A group of the menu: what its files are of, its title (none where the kind words none), the entries that open one of its exports in another app, and its exports in the table's order. */
interface Group {
  of: "exported" | "asBuilt" | "project";
  title?: string;
  openers: PageOpener[];
  exports: PageExport[];
}

/** The core's title over the project's files, which no kind words: the project is the core's. */
const PROJECT = "Project";

/**
 * The menu's groups, each with something in it: the files of a build as
 * its kind makes them, then of the build as it is built, under their
 * titles (words.ts `exportGroups`), then the project's files; an opener in
 * the group of the export it opens.
 */
function grouped(exporters: readonly PageExport[], openers: readonly PageOpener[]): Group[] {
  const groups: Array<Omit<Group, "openers">> = [
    { of: "exported", title: CAD_PAGE_WORDS.exportGroups.exported, exports: exporters.filter((e) => e.ofBuild && !e.asBuilt) },
    { of: "asBuilt", title: CAD_PAGE_WORDS.exportGroups.asBuilt, exports: exporters.filter((e) => e.ofBuild && e.asBuilt) },
    { of: "project", title: PROJECT, exports: exporters.filter((e) => !e.ofBuild) },
  ];
  return groups.filter((g) => g.exports.length).map((g) => ({ ...g, openers: openers.filter((o) => g.exports.some((e) => e.id === o.export)) }));
}

/** An entry's icon, on a tile: the accent's for an entry that opens another app. */
function Glyph({ icon: Icon, primary }: { icon: LucideIcon; primary?: boolean }) {
  return (
    <span className={cn("grid size-7 shrink-0 place-items-center rounded-md", primary ? "bg-primary text-primary-foreground" : "bg-surface-3 text-muted-foreground")}>
      <Icon className="size-4" />
    </span>
  );
}

/** An opener's entry, apart from the files as the way most parts leave. What its app needs is under it, outside the link, as it has a link of its own. */
function OpenerItem({ opener, doc, disabled, close }: { opener: PageOpener; doc: OpenedDoc | null; disabled: boolean; close: () => void }) {
  const link = !disabled && doc ? openerLink(opener, doc) : undefined;
  return (
    <div className="my-0.5 rounded-md border border-primary/30 bg-primary/10">
      <MenuItem href={link} disabled={disabled || !link} title={opener.explain} onSelect={close}>
        <Glyph icon={opener.icon} primary />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium">{opener.name}</span>
        </span>
        <ExternalLinkIcon className="size-4 shrink-0 text-primary" />
      </MenuItem>
      {/* Under the name: past the row's padding, its icon and the gap after it. */}
      {!disabled && <OpenerNeeds opener={opener} className="-mt-1.5 pr-2.5 pb-2 pl-11.5" />}
    </div>
  );
}

/** What an opener's app is and where it is had, and on hover of an info mark what may keep it from opening: a small line beside the entry that opens it, here and in the Print tab. */
export function OpenerNeeds({ opener, className }: { opener: PageOpener; className?: string }) {
  const { app, from, unless } = opener.needs();
  return (
    <p className={cn("flex items-center gap-1 text-dim text-meta", className)}>
      <span>
        Needs {app}, from{" "}
        <a href={from} target="_blank" rel="noopener noreferrer" className="underline decoration-border-strong underline-offset-2 hover:text-foreground">
          {new URL(from).hostname}
        </a>
        .
      </span>
      {unless && (
        <span role="img" title={unless} aria-label={unless} className="shrink-0 cursor-help hover:text-foreground">
          <InfoIcon className="size-3.5" />
        </span>
      )}
    </p>
  );
}

/** The menu's entry of the export an opener opens. */
export const openedExport = (o: PageOpener) => CAD_EXPORTS.find((e) => e.id === o.export)!;

type OpenedDoc = { id: string; title?: string | null; versions: number };

/** The link that opens a document's export in another app, named as its download is. */
export function openerLink(o: PageOpener, doc: OpenedDoc): string {
  const entry = openedExport(o);
  const origin = typeof location === "undefined" ? "" : location.origin;
  return o.link(`${origin}${exportPath(doc.id, entry.id)}`, exportName(doc, entry));
}

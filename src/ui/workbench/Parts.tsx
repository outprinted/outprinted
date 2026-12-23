import { useQueryClient } from "@tanstack/react-query";
import { BoxesIcon, PackageIcon, PencilIcon, PlusIcon, PrinterIcon } from "lucide-react";
import { useState } from "react";
import type { DocumentView, Member, PartRole } from "../../shared/types";
import { Button } from "@platform/ui/button.tsx";
import { Switch } from "@platform/ui/switch.tsx";
import { cn } from "@platform/ui/utils.ts";
import { DOC_STATE, type DocumentSummary, nameOf } from "./AppBar";
import { changeParts, LinkNameField } from "./LinkName";
import { Heading, Note } from "./rows";

/**
 * A project's parts, from the project or any part of it: each with its role,
 * chosen on its row, the name programs link it by, changed there too
 * (LinkName.tsx), its version and where it stands as it moves (the
 * document list's, which the page's socket keeps up to date), and the parts
 * its program links; a click opens it. The project's own row is its assembly.
 * Below them a part is added by name and role, what each role means is said
 * in words, and the lead's switch says whether a part's report wakes it.
 * Every change is the project's, whichever of its documents is open.
 */

const ROLE: Record<PartRole, { icon: typeof PackageIcon; said: string; about: string }> = {
  reference: { icon: PackageIcon, said: "Reference", about: "a thing you have, measured or imported, shown as hardware and never printed" },
  printed: { icon: PrinterIcon, said: "Printed", about: "a part to print, fitted to the parts it links" },
};

const LEAD = { said: "Lead wakes on reports", about: "When a part's agent finishes, its report starts the lead's next turn; off, reports wait for your next message." };

/** What a part of a project is, in words for its empty page: "the printed part part("tray") of Keyboard case". */
export function PartOfSaid({ partOf }: { partOf: NonNullable<DocumentView["partOf"]> }) {
  return (
    <>
      the {ROLE[partOf.member.role].said.toLowerCase()} part <code className="font-mono">part("{partOf.member.name}")</code> of {nameOf({ ...partOf, members: [] })}
    </>
  );
}

/** A part's role as two choices side by side, the one it has marked: a row's, and the new part's. */
function RoleChoice({ role, onRole, label, disabled }: { role: PartRole; onRole: (role: PartRole) => void; label: string; disabled?: boolean }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex shrink-0 rounded-md border border-border p-0.5">
      {(["reference", "printed"] as const).map((r) => (
        <button
          key={r}
          type="button"
          role="radio"
          aria-checked={role === r}
          disabled={disabled}
          title={`${ROLE[r].said}: ${ROLE[r].about}`}
          onClick={() => role !== r && onRole(r)}
          className={cn("cursor-pointer rounded px-1.5 py-0.5 text-meta transition-colors disabled:cursor-default disabled:opacity-50 pointer-coarse:py-1.5", role === r ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground")}
        >
          {ROLE[r].said}
        </button>
      ))}
    </div>
  );
}

function PartRow({
  d,
  member,
  open,
  onOpen,
  onRole,
  onRename,
  working,
}: {
  d: DocumentSummary | undefined;
  member?: Member;
  open: boolean;
  onOpen: () => void;
  onRole?: (role: PartRole) => void;
  onRename?: (name: string) => Promise<string | null>;
  working?: boolean;
}) {
  const [renaming, setRenaming] = useState(false);
  const role = member && ROLE[member.role];
  const state = d?.state && DOC_STATE[d.state];
  const Icon = role?.icon ?? BoxesIcon;
  const name = member ? (d?.title ?? member.name) : "Assembly";
  return (
    <div className={cn("group/part border-border/70 border-b px-3 py-2", open ? "bg-surface-2" : "hover:bg-surface-2/60")}>
      <div className="flex items-start gap-2">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <button type="button" onClick={onOpen} disabled={open} className="min-w-0 flex-1 text-left disabled:cursor-default" title={open ? "Open now" : `Open ${nameOf(d ?? {})}`}>
          <span className="flex items-center gap-1.5">
            <span className="truncate font-medium text-body text-foreground">{name}</span>
            {state && <state.icon role="img" aria-label={state.text} className={cn("size-3.5 shrink-0", state.tone, state.spin && "animate-spin")} />}
          </span>
          <span className="block truncate text-dim text-meta">
            {[member && `part("${member.name}")`, d ? (d.versions ? `v${d.versions}` : "no version yet") : "…", state?.text, d?.uses?.length ? `links ${d.uses.join(", ")}` : undefined].filter(Boolean).join(" · ")}
          </span>
        </button>
        {member && onRename && (
          <Button size="icon-sm" variant="ghost" className="shrink-0" disabled={working || renaming} title={`Change the name programs link ${name} by, part("${member.name}")`} aria-label={`Change the link name of ${name}`} onClick={() => setRenaming(true)}>
            <PencilIcon />
          </Button>
        )}
        {member && onRole && <RoleChoice role={member.role} onRole={onRole} label={`Role of ${name}`} disabled={working} />}
      </div>
      {member && onRename && renaming && (
        <div className="mt-1.5 pl-6">
          <LinkNameField name={member.name} onRename={onRename} onDone={() => setRenaming(false)} />
        </div>
      )}
    </div>
  );
}

export function Parts({ sessionId, view, documents, onOpen }: { sessionId: string; view: DocumentView | null; documents: DocumentSummary[]; onOpen: (id: string) => void }) {
  const queryClient = useQueryClient();
  const byId = new Map(documents.map((d) => [d.id, d]));
  const projectId = view?.members ? sessionId : view?.partOf?.id;
  const project = projectId ? byId.get(projectId) : undefined;
  const members = view?.members ?? project?.members ?? [];
  // A part's view is not sent again when its project changes, so the switch keeps what was set here until the view says otherwise.
  const viewPaused = !!(view?.members ? view.leadPaused : view?.partOf?.leadPaused);
  const of = `${projectId}:${viewPaused}`;
  const [lead, setLead] = useState({ paused: viewPaused, of });
  if (lead.of !== of) setLead({ paused: viewPaused, of });
  const [title, setTitle] = useState("");
  const [role, setRole] = useState<PartRole>("printed");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!projectId) return null;

  const run = async (body: unknown, then?: (r: { id?: string }) => void): Promise<boolean> => {
    setWorking(true);
    setError(null);
    const r = await changeParts(projectId, body);
    setWorking(false);
    if (!r.ok) return setError(r.error ?? "That did not work."), false;
    void queryClient.invalidateQueries({ queryKey: ["documents"] });
    then?.(r);
    return true;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto thin-scrollbar">
      <Heading>{project ? nameOf(project) : "This project"}</Heading>
      <PartRow d={project} open={projectId === sessionId} onOpen={() => onOpen(projectId)} />
      {members.map((m) => (
        <PartRow
          key={m.id}
          d={byId.get(m.id)}
          member={m}
          open={m.id === sessionId}
          onOpen={() => onOpen(m.id)}
          onRole={(to) => void run({ op: "role", part: m.id, role: to })}
          onRename={async (name) => {
            // The other changes wait while every program that links it is rewritten and built.
            setWorking(true);
            const r = await changeParts(projectId, { op: "rename", part: m.id, name });
            if (r.ok) await queryClient.invalidateQueries({ queryKey: ["documents"] });
            setWorking(false);
            return r.ok ? null : (r.error ?? "That did not work.");
          }}
          working={working}
        />
      ))}
      {!members.length && <Note>No parts yet. Ask the lead in the chat to plan them, or add one below.</Note>}
      <form
        className="flex flex-wrap items-center gap-2 border-border/70 border-b px-3 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim()) void run({ op: "add", title: title.trim(), role }, () => setTitle(""));
        }}
      >
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="New part's name"
          aria-label="New part's name"
          className="h-control min-w-0 flex-1 rounded-md border border-border bg-surface px-2.5 text-body text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
        />
        <RoleChoice role={role} onRole={setRole} label="New part's role" />
        <Button type="submit" size="sm" variant="outline" disabled={working || !title.trim()}>
          <PlusIcon />
          Add part
        </Button>
        {error && <p className="w-full text-destructive text-meta">{error}</p>}
        <p className="w-full text-dim text-meta">
          {(["reference", "printed"] as const).map((r) => (
            <span key={r} className="block">
              <span className="text-muted-foreground">{ROLE[r].said}</span>: {ROLE[r].about}.
            </span>
          ))}
        </p>
      </form>
      <div className="px-3 py-3">
        <label className="flex items-center justify-between gap-2 text-body text-foreground">
          {LEAD.said}
          <Switch
            on={!lead.paused}
            disabled={working}
            onChange={(on) => {
              setLead({ paused: !on, of });
              void run({ op: "lead", paused: !on }).then((ok) => ok || setLead({ paused: viewPaused, of }));
            }}
            aria-label={LEAD.said}
          />
        </label>
        <p className="mt-1 text-dim text-meta">{LEAD.about}</p>
      </div>
    </div>
  );
}

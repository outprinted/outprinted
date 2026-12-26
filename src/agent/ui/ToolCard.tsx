import { CheckIcon, ChevronDownIcon, CircleAlertIcon, ClipboardListIcon, EyeIcon, FileCode2Icon, FilePlus2Icon, FileSearchIcon, FolderOpenIcon, HistoryIcon, type LucideIcon, MessageSquareWarningIcon, PackageIcon, PackagePlusIcon, PencilLineIcon, SendIcon, SlidersHorizontalIcon, Undo2Icon, WrenchIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { brand } from "../../shared/built";
import { plural } from "@platform/shared/fmt.ts";
import { CAD_TOOL_CARDS } from "../../ui/cad/workbench";
import { getToolName, type MediaLink, type Shown, shownBy, type ToolUIPart } from "@platform/agent/protocol.ts";
import { cn } from "@platform/ui/utils.ts";
import { Spinner } from "@platform/ui/spinner.tsx";
import { CodeBlock } from "@platform/ui/code-block.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@platform/ui/dialog.tsx";
import { failureSummary, toolSummary } from "./tool-summary";

type Known = { icon?: LucideIcon; words?: [running: string, done: string, failed?: string] };

/** Tool card labels and icons for the conversation. */
const TOOLS: Record<string, Known> = {
  build_project: { icon: FileCode2Icon, words: ["Building the project", "Built the project", "The project did not build"] },
  inspect_file: { icon: FileSearchIcon, words: ["Inspecting a file", "Inspected a file"] },
  // Coding agents' own tools, as each names them (Claude Code's capitalized, Antigravity's snake_case).
  Read: { icon: FileSearchIcon, words: ["Reading a file", "Read a file"] },
  Write: { icon: FileCode2Icon, words: ["Writing a file", "Wrote a file"] },
  Edit: { icon: PencilLineIcon, words: ["Editing a file", "Edited a file"] },
  Glob: { words: ["Finding files", "Found files"] },
  Grep: { words: ["Searching files", "Searched files"] },
  Bash: { words: ["Running a command", "Ran a command"] },
  write_file: { icon: FileCode2Icon, words: ["Writing a file", "Wrote a file"] },
  edit_file: { icon: PencilLineIcon, words: ["Editing a file", "Edited a file"] },
  read_file: { icon: FileSearchIcon, words: ["Reading a file", "Read a file"] },
  grep: { words: ["Searching files", "Searched files"] },
  set_param: { icon: SlidersHorizontalIcon, words: ["Setting a parameter", "Set a parameter"] },
  look: { icon: EyeIcon, words: ["Looking closer", "Looked closer"] },
  history: { icon: HistoryIcon, words: ["Reading the history", "Read the history"] },
  revert: { icon: Undo2Icon, words: ["Going back to a version", "Went back to a version"] },
  add_file: { icon: FilePlus2Icon, words: ["Adding a file", "Added a file"] },
  list_documents: { icon: FolderOpenIcon, words: ["Listing your documents", "Listed your documents"] },
  read_document: { icon: FileSearchIcon, words: ["Reading another document", "Read another document"] },
  report_issue: { icon: MessageSquareWarningIcon, words: [`Reporting to the people who build ${brand().name}`, `Reported to the people who build ${brand().name}`] },
  // A project's lead's (commands/project.ts).
  create_part: { icon: PackagePlusIcon, words: ["Making a part", "Made a part"] },
  brief_part: { icon: SendIcon, words: ["Briefing a part's agent", "Briefed a part's agent"] },
  rename_part: { icon: PencilLineIcon, words: ["Renaming a part's link", "Renamed a part's link"] },
  project_status: { icon: ClipboardListIcon, words: ["Checking where the parts stand", "Checked where the parts stand"] },
  // The MCP server's own tools, which a coding agent the conversation runs calls (src/mcp/server.ts).
  open_document: { icon: FolderOpenIcon, words: ["Opening the document", "Opened the document"] },
  show_document: { icon: EyeIcon, words: ["Showing the document", "Showed the document"] },
  set_title: { icon: PencilLineIcon, words: ["Naming the document", "Named the document"] },
  read_guide: { icon: FileSearchIcon, words: ["Reading the guide", "Read the guide"] },
  pointed: { icon: EyeIcon, words: ["Looking at what you point at", "Looked at what you point at"] },
  ...CAD_TOOL_CARDS,
};

/**
 * Words and icons for a tool of a coding agent's own that the page has no
 * name for, by the kind of thing the agent says it does (the protocol's;
 * @platform/agent/acp/history.ts `described`): Antigravity's run_command, and Codex's
 * commands, which it names by the command.
 */
const KINDS: Record<string, Known> = {
  read: TOOLS.Read,
  edit: TOOLS.Edit,
  search: TOOLS.Grep,
  execute: TOOLS.Bash,
  delete: { words: ["Deleting a file", "Deleted a file"] },
  move: { words: ["Moving a file", "Moved a file"] },
  fetch: { words: ["Fetching a page", "Fetched a page"] },
};

/** A tool of another MCP server, as agents name one ("mcp__github__list", "mcp.github.list", "Run mcp_github_list"): Codex files every one under "execute", which says nothing of what it does. */
const MCP = /^(Run(ning)? )?mcp(__|[_.])/;

const knownAs = (name: string, kind?: string): Known | undefined => TOOLS[name] ?? (kind && !MCP.test(name) ? KINDS[kind] : undefined);

/** What a result says is wrong with the part, the closed card's warning line: a build's faults, or a failed build's compiler warnings. */
function problems(output: unknown): string[] {
  const out = output as { faults?: string[]; warnings?: string[] } | null | undefined;
  return out?.faults ?? out?.warnings ?? [];
}

function actionWords(name: string, known: Known | undefined, input: unknown): [string, string, string?] | undefined {
  const args = (input ?? null) as Record<string, unknown> | null;
  if (name === "measure" && args?.dismiss) return ["Dismissing the measuring sheet", "Dismissed the measuring sheet", "Could not dismiss the measuring sheet"];
  if (name === "library_docs" && args?.kits) return ["Looking for a kit", "Looked for kits"];
  return known?.words;
}

/**
 * Collapsible card for a single tool call: icon, action label, status mark,
 * summary line, inline tool pictures (when returned), and expandable JSON/code details.
 */
function actionLabel(name: string, known: Known | undefined, running: boolean, failed: boolean, title?: string, input?: unknown): string {
  const words = actionWords(name, known, input);
  if (words) return running ? words[0] : (failed && words[2]) || words[1];
  // A call its agent names by what it is doing alone: those words as they are, which are no tool's name to make readable.
  if (title && title === name) return title;
  const readable = name.replace(/^[\w-]+?_(?=[a-z]+_)/, "").replace(/[_-]+/g, " ");
  return readable.charAt(0).toUpperCase() + readable.slice(1);
}

/** What a call says of itself while it runs, as its card does. */
export const runningWords = (part: ToolUIPart): string => actionLabel(getToolName(part), knownAs(getToolName(part), part.kind), true, false, part.title, part.input);

/** Whether a tool part is routine housekeeping that can fold into a compact activity row rather than stand out as a milestone card. */
export function isQuietToolPart(part: ToolUIPart, live: boolean, hasMedia: boolean): boolean {
  const name = getToolName(part);
  if (name === "build_project") return false;
  const output = part.state === "output-available" ? part.output : undefined;
  const failed = part.state === "output-error" || (output as { ok?: boolean } | null)?.ok === false;
  if (failed) return false;
  const unfinished = part.state === "input-streaming" || part.state === "input-available";
  if (unfinished && !live) return false;
  if (problems(output).length > 0) return false;
  if (hasMedia && shownBy(output)) return false;
  return true;
}

interface ToolCardProps {
  name: string;
  state: ToolUIPart["state"];
  input: unknown;
  output: unknown;
  errorText?: string;
  /** Part of the turn streaming now. A call left without a result in a finished turn was interrupted, not running. */
  live: boolean;
  /** The link a picture the result names is shown from, the app's to make; without one, none is shown. */
  media?: MediaLink;
  /** What a coding agent says of a call of a tool of its own (protocol.ts ToolUIPart): what it is doing, the card's line, and the kind of thing the tool does, which words a card of a tool not known here. */
  title?: string;
  kind?: string;
  /** Calmer single-line styling for routine housekeeping calls and expanded activity items. */
  compact?: boolean;
}

interface ToolDiff {
  path: string;
  hunks: Array<{ before: number; after: number; lines: string[] }>;
}

function diffsOf(output: unknown): ToolDiff[] {
  const raw = (output as { diffs?: unknown } | null | undefined)?.diffs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((d): d is ToolDiff => !!d && typeof d === "object" && typeof (d as ToolDiff).path === "string" && Array.isArray((d as ToolDiff).hunks));
}

function diffCounts(diffs: readonly ToolDiff[]): string | null {
  let added = 0;
  let removed = 0;
  for (const d of diffs) {
    for (const h of d.hunks) {
      for (const l of h.lines) {
        if (l.startsWith("+")) added++;
        else if (l.startsWith("-")) removed++;
      }
    }
  }
  const bits = [...(added ? [`+${added}`] : []), ...(removed ? [`−${removed}`] : [])];
  return bits.length ? bits.join(" ") : null;
}

export function ToolCard({ name, state, input, output, errorText, live, media, title, kind, compact }: ToolCardProps) {
  const shown = shownBy(output);
  const diffs = diffsOf(output);
  const known = knownAs(name, kind);
  const Icon = (name === "library_docs" && (input as { kits?: boolean } | null)?.kits ? PackageIcon : known?.icon) ?? WrenchIcon;
  const failed = state === "output-error" || (output as { ok?: boolean } | null)?.ok === false;
  const unfinished = state === "input-streaming" || state === "input-available";
  const running = unfinished && live;
  const interrupted = unfinished && !live;
  const label = actionLabel(name, known, running, failed, title, input);
  const baseSummary = (errorText ? failureSummary(errorText) : null) ?? (interrupted ? "Interrupted before it finished." : title && title !== label ? title : toolSummary(name, input, output));
  const delta = !failed && !interrupted && diffs.length ? diffCounts(diffs) : null;
  const diffFallback = !baseSummary && diffs.length === 1 ? diffs[0].path : null;
  const summary = delta ? (baseSummary ?? diffFallback ? `${baseSummary ?? diffFallback} · ${delta}` : delta) : baseSummary;
  const warnings = problems(output);
  const renderedPictures = !!(shown && media);
  const resultValue = (() => {
    if (output === undefined || output === null || typeof output !== "object" || Array.isArray(output)) return output;
    if (!diffs.length && !renderedPictures) return output;
    const { diffs: _d, pictures: _p, ...rest } = output as Record<string, unknown>;
    const kept = renderedPictures ? rest : { ...rest, ...(Array.isArray(_p) ? { pictures: _p } : {}) };
    const keys = Object.keys(kept);
    if (keys.length === 0 || (keys.length === 1 && keys[0] === "text" && kept.text === "")) return undefined;
    return kept;
  })();

  return (
    <Collapsible
      className={cn(
        "group not-prose w-full min-w-0 overflow-hidden rounded-lg border transition-colors",
        compact && !failed && !running ? "border-border/60 bg-surface-2/50" : "bg-surface-2",
        failed ? "border-destructive/40" : running ? "border-primary/30" : compact ? undefined : "border-border",
      )}
    >
      <CollapsibleTrigger className={cn("flex w-full items-start gap-2.5 text-left hover:bg-surface-3/50", compact ? "px-2.5 py-1.5" : "px-3 py-2")}>
        <span
          className={cn(
            "mt-px flex shrink-0 items-center justify-center rounded-md",
            compact ? "size-5" : "size-6",
            failed ? "bg-destructive/15 text-destructive" : running ? "bg-primary/15 text-primary" : "bg-surface-3 text-muted-foreground",
          )}
        >
          <Icon className={compact ? "size-3" : "size-3.5"} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-body text-foreground">{label}</span>
            <StateMark failed={failed} running={running} interrupted={interrupted} />
            <span className="ml-auto hidden truncate font-mono text-dim text-meta group-data-[state=open]:inline">{name}</span>
          </span>
          {summary && (
            <span className={cn("line-clamp-2 break-words text-meta leading-snug", failed ? "text-destructive" : "text-muted-foreground")}>{summary}</span>
          )}
          {warnings.length > 0 && !failed && (
            <span className="flex items-start gap-1 text-meta text-warning">
              <CircleAlertIcon className="mt-px size-3 shrink-0" />
              <span className="line-clamp-2 leading-snug">{warnings.length > 1 ? `${warnings[0]} (+${warnings.length - 1} more)` : warnings[0]}</span>
            </span>
          )}
        </span>
        <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      {shown && media && <Pictures link={media} shown={shown} />}
      <CollapsibleContent className="ui-fold overflow-hidden border-border/70 border-t text-popover-foreground outline-none">
        <div className="space-y-2 p-2.5">
          {diffs.length > 0 ? (
            <Field label="Changes">
              <Diffs diffs={diffs} />
            </Field>
          ) : (
            <Field label="Arguments">
              <Json value={input} />
            </Field>
          )}
          {errorText ? (
            <Field label="Error">
              <p className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-destructive/30 bg-destructive/10 p-2 font-mono text-destructive text-meta">{errorText}</p>
            </Field>
          ) : resultValue !== undefined ? (
            <Field label="Result">
              <Json value={resultValue} />
            </Field>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * The pictures a call returned, as thumbnails in line with the card's words,
 * each opening full size over the page; under them the page they are of, its
 * title and its address, which opens it.
 */
function Pictures({ shown, link }: { shown: Shown; link: MediaLink }) {
  const { page } = shown;
  const name = page?.title || page?.url || "What the tool returned";
  return (
    <div className="flex min-w-0 flex-col gap-1 px-3 pb-2.5 pl-11.5">
      <div className="flex flex-wrap gap-1.5">
        {shown.pictures.map((p, i) => (
          <Dialog key={`${p.hash}-${i}`}>
            <DialogTrigger aria-label={`Open the picture full size: ${name}`} className="block max-w-full cursor-zoom-in overflow-hidden rounded-md border border-border hover:border-border-strong">
              <img alt={name} className="block max-h-32 w-auto max-w-full object-cover object-top" src={link(p.hash, p.mediaType)} />
            </DialogTrigger>
            <DialogContent aria-describedby={undefined} className="top-1/2 flex w-auto max-w-[calc(100%-2rem)] -translate-y-1/2 flex-col gap-2 p-2">
              <DialogTitle className="sr-only">{name}</DialogTitle>
              <img alt={name} className="max-h-[80vh] w-auto max-w-full self-center object-contain" src={link(p.hash, p.mediaType)} />
              {page && <PageLine page={page} />}
            </DialogContent>
          </Dialog>
        ))}
      </div>
      {page && <PageLine page={page} />}
    </div>
  );
}

/** "Title · https://…": the page a picture is of, its address a link that opens it. */
function PageLine({ page }: { page: NonNullable<Shown["page"]> }) {
  const safeHref = /^https?:\/\//i.test(page.url) ? page.url : undefined;
  return (
    <p className="flex min-w-0 items-baseline gap-1.5 text-meta">
      {page.title && <span className="min-w-0 shrink truncate text-muted-foreground">{page.title}</span>}
      {safeHref ? (
        <a className="min-w-0 flex-1 truncate text-dim underline-offset-2 hover:text-foreground hover:underline" href={safeHref} rel="noreferrer" target="_blank" title={safeHref}>
          {page.url}
        </a>
      ) : (
        <span className="min-w-0 flex-1 truncate text-dim" title={page.url}>
          {page.url}
        </span>
      )}
    </p>
  );
}

function Diffs({ diffs }: { diffs: ToolDiff[] }) {
  return (
    <div className="space-y-2">
      {diffs.map((f, idx) => (
        <div className="space-y-1" key={`${f.path}-${idx}`}>
          {diffs.length > 1 && <p className="font-mono text-dim text-meta">{f.path}</p>}
          <pre className="thin-scrollbar m-0 max-h-72 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-meta leading-snug">
            {f.hunks.map((hunk) => (
              <span className="block" key={`${hunk.before}:${hunk.after}`}>
                <span className="block text-dim">
                  @@ line {hunk.after} @@
                </span>
                {hunk.lines.map((line, i) => (
                  <span
                    className={cn(
                      "block whitespace-pre",
                      line.startsWith("+") ? "bg-success/10 text-success" : line.startsWith("-") ? "bg-destructive/10 text-destructive" : "text-muted-foreground",
                    )}
                    key={i}
                  >
                    {line}
                  </span>
                ))}
              </span>
            ))}
          </pre>
        </div>
      ))}
    </div>
  );
}

function StateMark({ failed, running, interrupted }: { failed: boolean; running: boolean; interrupted: boolean }) {
  if (running) return <Spinner className="size-3 shrink-0 text-primary" />;
  if (interrupted) return <CircleAlertIcon className="size-3.5 shrink-0 text-warning" aria-label="interrupted" />;
  if (failed) return <XIcon className="size-3 shrink-0 text-destructive" />;
  return <CheckIcon className="size-3 shrink-0 text-success" />;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="font-medium text-dim text-meta">{label}</p>
      {children}
    </div>
  );
}

/**
 * Renders tool inputs/outputs, pulling multi-line or long string fields out
 * into highlighted Python code blocks.
 */
function Json({ value }: { value: unknown }) {
  const code = "python";
  if (value === undefined || value === null) return <p className="text-meta text-muted-foreground">nothing</p>;
  if (typeof value === "string") return <CodeBlock code={value} language={code} />;
  if (typeof value !== "object") return <CodeBlock code={String(value)} language="json" />;

  const entries = Object.entries(value as Record<string, unknown>);
  const long = entries.filter(([, v]) => typeof v === "string" && (v.includes("\n") || v.length > 80));
  const rest = Object.fromEntries(entries.filter(([k]) => !long.some(([lk]) => lk === k)));

  return (
    <div className="space-y-1.5">
      {long.map(([key, v]) => (
        <div className="space-y-1" key={key}>
          <p className="font-mono text-dim text-meta">{key}</p>
          <CodeBlock className="max-h-72" code={v as string} language={code} />
        </div>
      ))}
      {Object.keys(rest).length > 0 && <CodeBlock className="max-h-72" code={JSON.stringify(rest, null, 2)} language="json" />}
    </div>
  );
}

/** Compact collapsible row for a consecutive run of routine tool calls, expanding to each call's full card on click. */
export function ToolGroup({ items, live, media }: { items: readonly ToolUIPart[]; live: boolean; media?: MediaLink }) {
  const active = live ? [...items].reverse().find((p) => p.state === "input-streaming" || p.state === "input-available") : undefined;
  const counts = new Map<string, number>();
  for (const part of items) {
    const name = getToolName(part);
    const label = actionLabel(name, knownAs(name, part.kind), false, false, part.title, part.input);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const summary = [...counts.entries()].map(([label, n]) => (n > 1 ? `${label} ×${n}` : label)).join(", ");
  const activeLabel = active ? runningWords(active) : undefined;

  return (
    <Collapsible className="group not-prose w-full min-w-0 rounded-lg border border-border/60 bg-surface-2/40 transition-colors">
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-meta text-muted-foreground hover:bg-surface-3/40 hover:text-foreground">
        {active ? <Spinner className="size-3 shrink-0 text-primary" /> : <CheckIcon className="size-3 shrink-0 text-success" />}
        <span className="shrink-0 font-medium text-foreground">{plural(items.length, "step")}</span>
        <span className="min-w-0 flex-1 truncate">{activeLabel ? `${activeLabel}…` : summary}</span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="ui-fold overflow-hidden border-border/60 border-t px-2 py-2">
        <div className="space-y-1.5">
          {items.map((part) => (
            <ToolCard
              compact
              errorText={part.state === "output-error" ? part.errorText : undefined}
              input={part.input}
              key={part.toolCallId}
              kind={part.kind}
              live={live}
              media={media}
              name={getToolName(part)}
              output={part.state === "output-available" ? part.output : undefined}
              state={part.state}
              title={part.title}
            />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

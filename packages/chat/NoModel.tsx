import { ChevronDownIcon, CircleAlertIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { DEFAULT_ACP_AGENTS } from "./mcpInvite";

/**
 * Said above the composer when no coding agent can answer yet: expanded by
 * default so newcomers immediately see how to connect an agent in Settings →
 * Coding agents, with Check again to re-check installed agents.
 */
export function NoModelNotice({
  lookAgain,
  problems,
  onAgents,
  agents = DEFAULT_ACP_AGENTS,
  offlineNote,
}: {
  lookAgain: () => Promise<void>;
  problems: string[];
  onAgents: () => void;
  /** Names of supported coding agents from the server, shown when known. */
  agents?: readonly string[];
  /** What still works in the app without a coding agent. */
  offlineNote?: string;
}) {
  const [look, setLook] = useState<"looking" | "none" | null>(null);
  const [open, setOpen] = useState(true);
  const body = useId();
  useEffect(() => {
    if (problems.length > 0) setOpen(true);
  }, [problems.length]);
  const named = agents?.length ? (agents.length > 1 ? ` — ${agents.slice(0, -1).join(", ")} or ${agents.at(-1)} —` : ` — ${agents[0]} —`) : "";
  return (
    <div className="rounded-lg border border-warning/30 bg-warning/10 text-meta text-foreground" role="note">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2">
        <CircleAlertIcon className="size-4 shrink-0 text-warning" />
        <button type="button" aria-expanded={open} aria-controls={body} onClick={() => setOpen(!open)} className="flex flex-1 cursor-pointer items-center gap-1 whitespace-nowrap text-left font-medium">
          No AI coding agent connected yet
          <ChevronDownIcon className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
        </button>
        <span className="ml-auto flex shrink-0 gap-1.5">
          <Button size="xs" variant="outline" onClick={onAgents}>
            Set up coding agent
          </Button>
        </span>
      </div>
      <div id={body} hidden={!open}>
        {offlineNote && <p className="px-3 pb-2 text-foreground">{offlineNote}</p>}
        {problems.map((problem) => (
          <p className="px-3 pb-2 text-foreground" key={problem}>
            {problem}
          </p>
        ))}
        <div className="px-3 pb-3">
          <p className="text-muted-foreground">
            Install or sign in to a coding agent{named} on your own subscription in Settings' Coding agents.
            {look === "none" && (
              <span className="block text-foreground" role="status">
                None found yet.
              </span>
            )}
          </p>
          <div className="mt-1.5 flex justify-end">
            <Button
              size="xs"
              variant="outline"
              disabled={look === "looking"}
              onClick={() => {
                setLook("looking");
                void lookAgain().finally(() => setLook("none"));
              }}
            >
              {look === "looking" ? "Checking…" : "Check again"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

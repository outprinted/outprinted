import { CheckIcon, ChevronDownIcon, ShieldAlertIcon, ShieldCheckIcon, ShieldIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { PermissionDecision, PermissionMode, PermissionRequest } from "@platform/agent/protocol.ts";

const MODES: ReadonlyArray<{ value: PermissionMode; label: string; about: string }> = [
  { value: "full-access", label: "Full access", about: "Runs tools and commands without asking" },
  { value: "auto-edits", label: "Auto-edit", about: "Allows file edits; asks before running commands" },
  { value: "ask", label: "Ask", about: "Asks before editing files or running commands" },
];

const RESOLVED_LABEL: Record<PermissionDecision | "cancelled", string> = {
  allow: "Allowed",
  "allow-session": "Allowed for session",
  deny: "Denied",
  cancelled: "Cancelled",
};

function detailOf(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "string") return input.trim() || undefined;
  if (typeof input === "object" && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    if (typeof obj.command === "string" && obj.command.trim()) return obj.command.trim();
    if (typeof obj.cmd === "string" && obj.cmd.trim()) return obj.cmd.trim();
    const path = typeof obj.file_path === "string" ? obj.file_path : typeof obj.path === "string" ? obj.path : undefined;
    if (path) return path;
    const keys = Object.keys(obj);
    if (!keys.length) return undefined;
  }
  try {
    const text = JSON.stringify(input, null, 2);
    return text.length > 600 ? `${text.slice(0, 599)}…` : text;
  } catch {
    return undefined;
  }
}

/** Inline approval card rendered inside the conversation when an ACP agent requests permission. */
export function PermissionCard({
  request,
  resolution,
  live,
  onDecide,
}: {
  request: PermissionRequest;
  resolution?: PermissionDecision | "cancelled";
  live: boolean;
  onDecide?: (id: string, decision: PermissionDecision) => Promise<boolean>;
}) {
  const [picked, setPicked] = useState<PermissionDecision | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decided = resolution ?? picked ?? (!live ? "cancelled" : undefined);
  const detail = detailOf(request.input);

  const act = async (decision: PermissionDecision) => {
    if (!onDecide || sending || decided) return;
    setSending(true);
    setError(null);
    try {
      const ok = await onDecide(request.id, decision);
      if (ok) setPicked(decision);
      else setError("That request is no longer waiting for an answer.");
    } catch {
      setError("Could not send your decision. Try again.");
    } finally {
      setSending(false);
    }
  };

  const approved = decided === "allow" || decided === "allow-session";
  const denied = decided === "deny" || decided === "cancelled";

  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2.5 text-body",
        decided ? "border-border bg-surface-2/70" : "border-warning/40 bg-warning/10",
      )}
      data-permission-id={request.id}
      role="region"
      aria-label={`Permission request: ${request.title}`}
    >
      <div className="flex items-center gap-2">
        {approved ? (
          <CheckIcon className="size-4 shrink-0 text-success" aria-hidden />
        ) : denied ? (
          <XIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <ShieldAlertIcon className="size-4 shrink-0 text-warning" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{request.title}</span>
        <span className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{request.kind}</span>
        {decided && (
          <span className={cn("shrink-0 text-meta font-medium", approved ? "text-success" : "text-muted-foreground")}>
            {RESOLVED_LABEL[decided]}
          </span>
        )}
      </div>
      {detail && (
        <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded border border-border/70 bg-surface-3/60 px-2 py-1.5 font-mono text-[11px] text-foreground">
          {detail}
        </pre>
      )}
      {error && <p className="mt-1.5 text-meta text-destructive">{error}</p>}
      {!decided && onDecide && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button size="xs" variant="default" disabled={sending} onClick={() => void act("allow")}>
            Allow once
          </Button>
          <Button size="xs" variant="outline" disabled={sending} onClick={() => void act("allow-session")}>
            Allow for session
          </Button>
          <Button size="xs" variant="ghost" disabled={sending} onClick={() => void act("deny")}>
            Deny
          </Button>
        </div>
      )}
    </div>
  );
}

/** Compact 3-mode permission selector in the Composer controls row. */
export function PermissionPicker({
  value,
  onChange,
  disabled,
}: {
  value: PermissionMode;
  onChange: (next: PermissionMode) => void;
  disabled?: boolean;
}) {
  const current = MODES.find((m) => m.value === value) ?? MODES[0];
  const Icon = value === "full-access" ? ShieldCheckIcon : value === "auto-edits" ? ShieldIcon : ShieldAlertIcon;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`Permission mode: ${current.label}`}
          className="h-7 gap-1 px-2 text-meta text-muted-foreground hover:text-foreground"
          disabled={disabled}
          size="sm"
          title={`${current.label}: ${current.about}`}
          variant="ghost"
        >
          <Icon className="size-3.5 shrink-0" />
          <span className="truncate">{current.label}</span>
          <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 border-border-strong bg-surface-2">
        {MODES.map((m) => (
          <DropdownMenuItem key={m.value} onSelect={() => onChange(m.value)} className="flex items-start gap-2 py-1.5">
            <CheckIcon className={cn("mt-0.5 size-3.5 shrink-0", m.value === value ? "opacity-100" : "opacity-0")} />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-meta text-foreground">{m.label}</span>
              <span className="block text-[11px] text-dim">{m.about}</span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

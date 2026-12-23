import type { AgentLimit } from "@platform/agent/protocol.ts";

/** Subscription usage windows reported by an ACP agent (@platform/agent/acp/limits.ts). */

/** When a window starts again, in a few words: "at 14:20" today, "Tue at 09:00" within the week, else the date. */
function resetWords(at: number, now = Date.now()): string {
  const d = new Date(at);
  const clock = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === new Date(now).toDateString()) return `at ${clock}`;
  if (at - now < 6 * 86_400_000) return `${d.toLocaleDateString([], { weekday: "short" })} at ${clock}`;
  return `on ${d.toLocaleDateString([], { month: "short", day: "numeric" })}`;
}

const percent = (used: number) => `${Math.round(used * 100)}%`;

/** What a window says on its own: "91% used, resets at 14:20". */
function limitWords(l: AgentLimit, now = Date.now()): string {
  const used = l.state === "reached" ? "used up" : l.used !== undefined ? `${percent(l.used)} used` : l.state === "near" ? "nearly used" : "in use";
  return l.resetsAt ? `${used}, resets ${resetWords(l.resetsAt, now)}` : used;
}

/** The window a message is most in the way of: one used up, else the one nearest its end; none where every window is fine. */
export function pressing(limits: AgentLimit[] | undefined): AgentLimit | undefined {
  const all = limits ?? [];
  return all.find((l) => l.state === "reached") ?? all.filter((l) => l.state === "near").sort((a, b) => (b.used ?? 0) - (a.used ?? 0))[0];
}

/** The sentence above the message box about `l`, the agent's window a message runs into. */
function limitSentence(agent: string, l: AgentLimit, now = Date.now()): string {
  const until = l.resetsAt ? ` until it resets ${resetWords(l.resetsAt, now)}` : "";
  if (l.state === "reached") return `${agent}'s ${l.label.toLowerCase()} limit is used up${until}: a message to it now would be refused. Choose another model, or send then.`;
  const used = l.used !== undefined ? `${percent(l.used)} of your ${agent} ${l.label.toLowerCase()} limit is used` : `Your ${agent} ${l.label.toLowerCase()} limit is nearly used`;
  return `${used}${l.resetsAt ? `; it resets ${resetWords(l.resetsAt, now)}` : ""}. A long turn may stop when it runs out.`;
}

/** Under an agent's tab in the picker: a line a window, its share as a bar. */
export function LimitLines({ limits }: { limits: AgentLimit[] }) {
  return (
    <ul className="space-y-1 px-3 pb-2" aria-label="Usage limits">
      {limits.map((l) => (
        <li key={l.id} className="flex items-center gap-2 text-meta">
          <span className="w-24 shrink-0 text-muted-foreground">{l.label}</span>
          <span className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden>
            <span className={`block h-full rounded-full ${l.state === "ok" ? "bg-primary" : l.state === "near" ? "bg-warning" : "bg-destructive"}`} style={{ width: `${Math.round((l.state === "reached" ? 1 : (l.used ?? 0)) * 100)}%` }} />
          </span>
          <span className={`min-w-0 truncate ${l.state === "ok" ? "text-foreground" : l.state === "near" ? "text-warning" : "text-destructive"}`}>{limitWords(l)}</span>
        </li>
      ))}
    </ul>
  );
}

/** On a running turn's line: each window's share, "5-hour 91%", the whole of each on hover. */
export function LimitBrief({ limits }: { limits: AgentLimit[] }) {
  return (
    <span className="shrink-0 text-dim" title={limits.map((l) => `${l.label}: ${limitWords(l)}`).join("\n")} data-testid="turn-limits">
      {limits.map((l, i) => (
        <span key={l.id} className={l.state === "ok" ? undefined : l.state === "near" ? "text-warning" : "text-destructive"}>
          {i > 0 && " · "}
          {l.label} {l.state === "reached" ? "used up" : l.used !== undefined ? percent(l.used) : "near"}
        </span>
      ))}
    </span>
  );
}

/** Above the message box, where the agent that answers next has a window used up or nearly: what that means for a message, plainly. */
export function LimitNotice({ agent, limit }: { agent: string; limit: AgentLimit }) {
  const reached = limit.state === "reached";
  return (
    <p className={`rounded-lg border px-3 py-2 text-meta text-foreground ${reached ? "border-destructive/30 bg-destructive/10" : "border-warning/30 bg-warning/10"}`} role="note" aria-label="Usage limit">
      {limitSentence(agent, limit)}
    </p>
  );
}

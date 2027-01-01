import { CircleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@platform/ui/button.tsx";
import { CopyButton } from "@platform/ui/copy.tsx";
import { MarkTile } from "@platform/ui/mark.tsx";
import { getJson, sendJson } from "@platform/ui/fetch.ts";
import type { AgentSetup } from "@platform/agent/protocol.ts";

/** Coding agents settings view: shows each coding agent on this machine with its status, copyable install/login CLI commands, and "Check again" refresh. */

/** Read-only query for coding agent status; refetches on mount, window focus, or manual refresh. */
export function useAgentSetup(on: boolean) {
  return useQuery({
    queryKey: ["agent-setup"],
    queryFn: () => getJson<{ agents: AgentSetup[] }>("/api/agent/setup?fresh").then((r) => r.agents),
    enabled: on,
    staleTime: 30_000,
  });
}

function stateOf(a: AgentSetup): { ready: boolean; words: string } {
  if (!a.installed) return { ready: false, words: "Not installed" };
  if (a.tooOld) return { ready: false, words: a.tooOld };
  const version = a.version || "installed";
  if (a.signedIn) return { ready: true, words: `${version} · Signed in${a.account ? ` (${a.account})` : ""}` };
  if (a.free) return { ready: true, words: `${version} · ${a.signedIn === false ? "No provider of yours yet" : "Installed"}` };
  if (a.signedIn === false) return { ready: false, words: `${version} · Not signed in` };
  return { ready: false, words: `${version} · Could not tell whether it is signed in` };
}

function CommandLine({ label, command }: { label: string; command: string }) {
  return (
    <div className="mt-1.5 pl-11">
      <p className="text-meta text-dim">{label}</p>
      <div className="mt-1 flex items-center gap-1.5 rounded-md border border-border bg-surface-3/60 px-2 py-1">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-foreground">{command}</code>
        <CopyButton text={command} className="shrink-0" title={`Copy ${label.toLowerCase()}`} />
      </div>
    </div>
  );
}

/** Above the message box when a coding agent is installed and not signed in. */
export function SignInNotice({ agent, onSignIn, action = "Send" }: { agent: AgentSetup; onSignIn: () => void; action?: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-meta text-foreground" role="note">
      <CircleAlertIcon className="size-4 shrink-0 text-warning" />
      <p className="min-w-0 flex-1">
        <span className="font-medium">{agent.name} is not signed in on this computer.</span> Sign in once, then {action} again: your message is still here.
      </p>
      <Button size="sm" variant="outline" onClick={onSignIn}>
        Sign in
      </Button>
    </div>
  );
}

export interface AgentSetupQuery {
  data?: AgentSetup[];
  isPending: boolean;
  isError: boolean;
  refetch: () => Promise<unknown>;
}

export function AgentsView({ setup, onRecheck, intro }: { setup: AgentSetupQuery; onRecheck?: () => void; intro: string }) {
  const [looking, setLooking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [error, setError] = useState<string | null>(null);
  const agents = setup.data ?? [];
  const change = async (body: Record<string, unknown>) => {
    setLooking(true);
    try {
      const res = await sendJson("/api/agent/setup", body);
      const answer = (await res.json()) as { error?: string };
      if (!res.ok) setError(answer.error ?? "The app's server did not take that.");
      else await setup.refetch();
    } catch {
      setError("The app's server did not answer. Try again in a moment.");
    } finally {
      setLooking(false);
    }
  };

  useEffect(() => {
    void setup.refetch();
  }, []);

  return (
    <>
      <p className="mt-1 text-body text-muted-foreground">{intro}</p>
      <ul className="mt-4 space-y-2" aria-label="Agents">
        {setup.isPending && <li className="px-3 py-2 text-meta text-muted-foreground">Looking at the agents on this computer…</li>}
        {setup.isError && (
          <li className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-meta text-foreground" role="alert">
            <span>Could not check coding agents on this computer.</span>
            <Button size="xs" variant="outline" onClick={() => void setup.refetch()}>
              Retry
            </Button>
          </li>
        )}
        {!setup.isError &&
          agents.map((a) => {
            const state = stateOf(a);
            return (
              <li key={a.id} className="rounded-lg border border-border px-3 py-2.5" aria-label={a.name}>
                <div className="flex items-center gap-3">
                  <MarkTile mark={a.mark} name={a.name} state={state.ready ? "ready" : a.installed ? "wants" : "absent"} said={state.words} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-medium text-body text-foreground">{a.name}</p>
                      {a.free && !a.signedIn && (
                        <span className="rounded-full border border-success/30 bg-success/10 px-2 py-0.5 font-medium text-[11px] text-success">
                          Free models included — no paid plan needed
                        </span>
                      )}
                    </div>
                    <p className="text-meta text-muted-foreground" data-testid="agent-state">
                      {state.words}
                    </p>
                  </div>
                </div>
                {a.free && !a.signedIn && <p className="mt-1.5 pl-11 text-meta text-muted-foreground">{a.free}</p>}
                {(!a.installed || a.tooOld) && a.installCmd && (
                  <>
                    <CommandLine label={a.tooOld ? "Update in a terminal" : !a.installed && a.loginCmd && !a.free ? "Step 1: Install in a terminal" : "Install in a terminal"} command={a.installCmd} />
                    {!a.installed && a.loginCmd && (
                      <p className="mt-1.5 pl-11 text-meta text-dim">
                        {a.free ? "Optional next step to sign in with your own provider:" : "Step 2: Then sign in:"}{" "}
                        <code className="font-mono text-[11px] text-muted-foreground">{a.loginCmd}</code>
                      </p>
                    )}
                  </>
                )}
                {a.installed && !a.tooOld && !a.signedIn && a.loginCmd && <CommandLine label="Sign in in a terminal" command={a.loginCmd} />}
                {a.custom && (
                  <div className="mt-1.5 flex justify-end">
                    <Button size="xs" variant="outline" disabled={looking} onClick={() => void change({ do: "remove", id: a.id })}>
                      Remove {a.name}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
      </ul>
      <form
        className="mt-4 rounded-lg border border-border px-3 py-2.5"
        aria-label="Add your own ACP agent"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          setAdding(true);
          void change({ do: "add", name, command })
            .then(() => {
              setName("");
              setCommand("");
            })
            .finally(() => setAdding(false));
        }}
      >
        <p className="font-medium text-body text-foreground">Your own ACP agent</p>
        <p className="mt-0.5 text-meta text-muted-foreground">Point it at a command that speaks the Agent Client Protocol: it gets the guide in the first message and its sign-in from the auth methods it names.</p>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 text-meta text-dim">
            Name
            <input className="mt-1 w-full rounded-md border border-border bg-surface-2 px-2 py-1 text-body text-foreground" value={name} onChange={(e) => setName(e.target.value)} placeholder="Optional" />
          </label>
          <label className="min-w-0 flex-[2] text-meta text-dim">
            Command
            <input className="mt-1 w-full rounded-md border border-border bg-surface-2 px-2 py-1 font-mono text-body text-foreground" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="my-agent --acp" required />
          </label>
          <Button size="sm" variant="outline" type="submit" disabled={adding || !command.trim()}>
            {adding ? "Adding…" : "Add agent"}
          </Button>
        </div>
        {error && (
          <p className="mt-1.5 text-meta text-destructive" role="alert">
            {error}
          </p>
        )}
      </form>
      <div className="mt-4 flex items-center gap-2">
        <p className="min-w-0 flex-1 text-meta text-dim">Already installed or signed in? Check again.</p>
        <Button
          size="sm"
          variant="outline"
          disabled={looking}
          onClick={() => {
            setLooking(true);
            void setup
              .refetch()
              .then(() => onRecheck?.())
              .finally(() => setLooking(false));
          }}
        >
          {looking ? "Checking…" : "Check again"}
        </Button>
      </div>
    </>
  );
}

/** A coding agent the turn would run on that is installed and not signed in, by picker id ("acp/claude"). */
export function unsignedOf(setup: AgentSetup[] | undefined, builder: string): AgentSetup | undefined {
  const a = setup?.find((x) => `acp/${x.id}` === builder);
  return a && a.installed && a.signedIn === false && !a.free ? a : undefined;
}

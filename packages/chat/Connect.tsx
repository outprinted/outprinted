import { useState } from "react";
import type { ToolState } from "@platform/agent/connect.ts";
import { listed } from "@platform/shared/fmt.ts";
import { Button } from "@platform/ui/button.tsx";
import { CopyButton } from "@platform/ui/copy.tsx";
import { MarkTile } from "@platform/ui/mark.tsx";
import { Problem } from "@platform/ui/problem.tsx";
import { SwitchRow } from "@platform/ui/switch.tsx";
import { DEFAULT_MCP_TOOLS, mcpAddress } from "./mcpInvite";

/** Door status fields read by the MCP connection section (`ConnectView`). */
export interface ConnectDoor {
  setup?: { tools: boolean };
  door?: { address: string; tools: ToolState[] };
  runs?: { title: string };
  left?: string;
  error?: string;
}

/**
 * Settings' MCP section: on the desktop app, shows the door for connecting
 * local coding agents and copying the MCP address; otherwise shows the MCP
 * server URL and a copyable setup message for coding agents (`mcpInvite.ts`).
 */
export function ConnectView({
  appName,
  door,
  change,
  setup,
  intro,
  forAgent,
}: {
  appName: string;
  door: ConnectDoor;
  change: (body: Record<string, unknown>) => Promise<ConnectDoor>;
  setup?: boolean;
  intro: (tools: string) => string;
  forAgent: (address: string) => string;
}) {
  const [error, setError] = useState<string | null>(null);
  const act = async (body: Record<string, unknown>) => {
    setError(null);
    const done = await change(body);
    setError(done.error ?? done.left ?? null);
    return done;
  };
  const tools = (door.door?.tools ?? []).map((t) => t.name).join(", ") || DEFAULT_MCP_TOOLS;
  const off = door.setup && !door.setup.tools;
  // Where the tools are looked for and written: the side the server runs on, where the desktop app may run on another.
  const here = door.runs ? `on ${door.runs.title}` : "on this computer";
  return (
    <>
      <p className="mt-1 text-body text-muted-foreground">{intro(tools)}</p>
      {setup && door.door ? (
        <Found door={door.door} on={!off} act={act} here={here} />
      ) : off ? (
        <div className="mt-3 flex items-center gap-3 rounded-lg border border-border px-3 py-2.5">
          <p className="min-w-0 flex-1 text-body text-foreground">Your own coding agents over MCP are switched off.</p>
          <Button size="sm" className="shrink-0" onClick={() => void act({ do: "setup", tools: true })}>
            Switch on
          </Button>
        </div>
      ) : door.door ? (
        <Door appName={appName} door={door.door} act={act} here={here} forAgent={forAgent} />
      ) : (
        <Address address={mcpAddress(window.location.origin)} forAgent={forAgent} />
      )}
      {error && <Problem>{error}</Problem>}
    </>
  );
}

/** On the setup screen: a switch for each tool found on this computer, toggled on to connect and off to disconnect. */
function Found({ door, on, act, here }: { door: NonNullable<ConnectDoor["door"]>; on: boolean; act: (body: Record<string, unknown>) => Promise<ConnectDoor>; here: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const found = door.tools.filter((t) => t.installed);
  const toggle = async (tool: string, connect: boolean) => {
    setBusy(tool);
    if (connect && !on && (await act({ do: "setup", tools: true })).error) return setBusy(null);
    await act({ do: connect ? "connect" : "disconnect", tool });
    setBusy(null);
  };
  if (!found.length) return <p className="mt-3 text-body text-foreground">None of {listed(door.tools.map((t) => t.name), "or")} is {here} yet. Connect one later in Settings, once it is installed, or point any other coding agent at the MCP address there.</p>;
  return (
    <div className="mt-2" role="group" aria-label={`Your coding agents ${here}`}>
      {found.map((t) => (
        <SwitchRow
          key={t.id}
          icon={<MarkTile mark={t.mark} name={t.name} state={t.connected && on ? "ready" : "idle"} said={t.connected && on ? "Connected" : "Installed"} />}
          label={t.name}
          hint={busy === t.id ? (t.connected ? "Disconnecting…" : "Connecting…") : t.connected && on ? `Connected · in ${t.file}` : `Connect writes ${t.file}`}
          on={t.connected && on}
          disabled={busy !== null}
          onChange={(connect) => void toggle(t.id, connect)}
        />
      ))}
    </div>
  );
}

/** The server's address, and the message for a coding agent that says how to add it. */
function Address({ address, forAgent }: { address: string; forAgent: (address: string) => string }) {
  return (
    <div className="mt-2">
      <div className="flex items-center gap-1 rounded-md border border-border bg-surface py-1 pr-1 pl-2.5">
        <span className="min-w-0 flex-1 font-mono text-foreground text-meta [overflow-wrap:anywhere]">{address}</span>
        <CopyButton text={address} title="Copy the MCP server's address" />
      </div>
      <CopyButton text={forAgent(address)} variant="default" size="default" className="mt-2 w-full sm:w-auto" title="Copy a message for your coding agent that says how to add this server">
        Copy for your agent
      </CopyButton>
      <p className="mt-1.5 text-dim text-meta">Paste it into your agent: it says how to add this server.</p>
    </div>
  );
}

/** The door for the person's own coding agents: the tools the app connects, and the address for any other. */
function Door({ appName, door, act, here, forAgent }: { appName: string; door: NonNullable<ConnectDoor["door"]>; act: (body: Record<string, unknown>) => Promise<ConnectDoor>; here: string; forAgent: (address: string) => string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (what: string, body: Record<string, unknown>) => {
    setBusy(what);
    const done = await act(body);
    setBusy(null);
    return done;
  };
  return (
    <section aria-label="Your coding agents" className="mt-4">
      <h3 className="font-medium text-dim text-meta">{here[0]!.toUpperCase() + here.slice(1)}</h3>
      <p className="mt-1 text-meta text-muted-foreground">Connect writes {appName}'s MCP address into the agent's settings; Disconnect takes out exactly that. Start the agent again, or open a new session, to pick it up.</p>
      <ul className="mt-2 space-y-2" aria-label="Coding agents">
        {door.tools.map((t) => (
          <li key={t.id} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2" aria-label={t.name}>
            <MarkTile mark={t.mark} name={t.name} state={t.connected ? "ready" : t.installed ? "idle" : "absent"} said={t.connected ? "Connected" : t.installed ? "Installed" : "Not installed"} />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-body text-foreground">{t.name}</p>
              <p className="truncate text-meta text-muted-foreground" title={t.file}>
                {t.connected ? `Connected · in ${t.file}` : t.installed ? `Installed · Connect writes ${t.file}` : `Not installed ${here}`}
              </p>
            </div>
            {t.installed && (
              <Button size="sm" variant={t.connected ? "outline" : "default"} className="shrink-0" disabled={busy !== null} onClick={() => void run(t.id, { do: t.connected ? "disconnect" : "connect", tool: t.id })}>
                {busy === t.id ? (t.connected ? "Disconnecting…" : "Connecting…") : t.connected ? "Disconnect" : "Connect"}
              </Button>
            )}
          </li>
        ))}
      </ul>

      <h3 className="mt-4 font-medium text-dim text-meta">Another coding agent</h3>
      <p className="mt-1 text-meta text-muted-foreground">Add a streamable HTTP MCP server at this address.</p>
      <Address address={door.address} forAgent={forAgent} />
    </section>
  );
}

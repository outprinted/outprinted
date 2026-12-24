import { delimiter, join, sep } from "node:path";

import { configured } from "@platform/agent/connect.ts";
import type { Agents, Came, CommandApp } from "@platform/command/command.ts";
import { appVersion } from "@platform/desktop/built.ts";
import { runtimePaths } from "@platform/desktop/home.ts";

import type { DoorAnswer } from "../../../src/shared/door.ts";

/**
 * The app's door for the person's own coding agents
 * (src/routes/api/mcp-door.ts), as the command asks it: the app alone writes
 * into their configurations and keeps what it wrote, so what the command
 * connects its Settings shows, and takes out again.
 */

async function ask(origin: string, what?: object): Promise<DoorAnswer> {
  const headers = { "content-type": "application/json" };
  const answer = await fetch(`${origin}/api/mcp-door`, what ? { method: "POST", headers, body: JSON.stringify(what) } : { headers });
  return (await answer.json()) as DoorAnswer;
}

type Tool = NonNullable<DoorAnswer["door"]>["tools"][number];

/** Each of the agents `named`, or of all that `are`, acted on in turn: what came of each in words, or why it could not be. */
async function each(origin: string, named: readonly string[], { are, none, act }: { readonly are: (tool: Tool) => boolean; readonly none: string; readonly act: (tool: Tool) => Promise<{ readonly said: string } | { readonly not: string }> }): Promise<Came> {
  const tools = (await ask(origin)).door?.tools ?? [];
  const ids = tools.map((tool) => tool.id).join(", ");
  const unknown = named.filter((name) => !tools.some((tool) => tool.id === name));
  if (unknown.length) return { said: [`There is no ${unknown.join(" or ")} here: it is one of ${ids}.`], failed: true };
  const those = tools.filter(named.length ? (tool) => named.includes(tool.id) : are);
  if (!those.length) return { said: [`${none} (${ids}).`], failed: false };
  const came = [];
  for (const tool of those) came.push({ tool, ...(await act(tool)) });
  return { said: came.map(({ tool, ...how }) => `${tool.name}: ${"said" in how ? how.said : how.not}`), failed: came.some((how) => "not" in how) };
}

/**
 * Whether one of the app's own agents runs the command: they find the app's
 * Python first on their PATH, in a folder beside its documents
 * (src/agent/agent.ts), and an agent hands its PATH on to a server it
 * starts, whatever else it keeps back.
 */
const inApp = (home: string): boolean => (process.env.PATH ?? "").split(delimiter).some((dir) => dir.startsWith(join(runtimePaths(home).documents, "agents") + sep));

/** A plugin's server and one of the agent's own configuration are two to an agent that tells them apart by what they run, and it would have every tool twice. */
export const elsewhere: CommandApp["elsewhere"] = (home, client, plugin) => inApp(home) || (plugin && client !== undefined && configured(client));

export const telemetry: CommandApp["telemetry"] = async (origin, asked) => (await ask(origin, asked && { do: "telemetry", ...asked })).telemetry;

export const starDue: CommandApp["starDue"] = async (origin) => {
  const { door, setup } = await ask(origin);
  if (!door || setup?.starAsked) return false;
  // An app from before it kept this answers without it.
  return (await ask(origin, { do: "setup", starAsked: true })).setup?.starAsked === true;
};

export const AGENTS: Agents = {
  letIn: async (origin, asked) => {
    const { setup } = await ask(origin);
    // A server outside the desktop app has no door to open.
    if (!setup || setup.tools) return true;
    if (setup.asked && !asked) return false;
    // The person chose their own agent, so the page its links open shows the part, and no Set up screen over it.
    const { setup: now } = await ask(origin, { do: "setup", tools: true, asked: true });
    return now?.tools === true;
  },
  connect: (origin, named) =>
    each(origin, named, {
      are: (tool) => tool.installed,
      none: "None of the coding agents it connects is on this computer",
      act: async (tool) => {
        const { error } = await ask(origin, { do: "connect", tool: tool.id, command: appVersion() });
        return error === undefined ? { said: `connected, in ${tool.file}` } : { not: error };
      },
    }),
  disconnect: (origin, named) =>
    each(origin, named, {
      are: (tool) => tool.connected,
      none: "It is connected to none of the coding agents it connects",
      act: async (tool) => {
        const { left, error } = await ask(origin, { do: "disconnect", tool: tool.id });
        return (left ?? error) === undefined ? { said: `taken out of ${tool.file}` } : { not: (left ?? error)! };
      },
    }),
};

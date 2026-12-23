import { createContext, useContext } from "react";
import type { KeptState } from "./Conversation";

/**
 * What the agent keeps around the workbench as the person moves between
 * documents (Conversation.tsx `useKept`): the coding agents' models and setup.
 * Kept apart from the conversation's code for Settings sections (page.tsx).
 * Nothing where the agent is off.
 */
export const Kept = createContext<KeptState | null>(null);

/** How many models answer across all installed coding agents. */
const models = (k: KeptState) => (k.catalog?.agents ?? []).reduce((n, p) => n + p.models.length, 0);

/** Coding agents: shown whenever the agent is on, even while the agents list is still loading. */
export const useAgentsShown = () => !!useContext(Kept);

/** It waits on the person where no coding agent has models ready to build in words. */
export function useAgentsWanted(): boolean {
  const k = useContext(Kept);
  return !!k?.catalog && models(k) === 0;
}

/** What the agent keeps, for a section drawn inside it. */
export const useKept = () => useContext(Kept)!;

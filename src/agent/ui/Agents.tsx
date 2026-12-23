import { AgentsView } from "@platform/chat/Agents.tsx";
import { brand } from "../../shared/built";
import { useKept } from "./kept";

/** Settings' Coding agents section wired to the workbench's shared agent state. */
export default function AgentsSection(_props: { setup?: boolean }) {
  const { setup, refetchModels } = useKept();
  return (
    <AgentsView
      setup={setup}
      onRecheck={refetchModels}
      intro={`What builds ${brand().name}'s parts in words on this computer: a coding agent you installed and signed in to in your terminal. Each agent runs with your own home, config, MCP servers, skills, and tools.`}
    />
  );
}

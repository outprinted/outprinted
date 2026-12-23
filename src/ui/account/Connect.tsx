import { ConnectView } from "@platform/chat/Connect.tsx";
import { brand } from "../../shared/built";
import { forAgent } from "./agents";
import { useDoor, useDoorChange } from "./door";

/** Settings' MCP section wired to `/api/mcp-door` and the app's setup copy. */
export function Connect({ setup }: { setup?: boolean }) {
  const door = useDoor().data;
  const change = useDoorChange();
  if (!door) return null;
  const name = brand().name;
  return (
    <ConnectView
      appName={name}
      door={door}
      change={change}
      setup={setup}
      intro={(tools) => `${name} is an MCP server: ${tools} and your other coding agents can connect to it from outside ${name} and build parts here, which you see on this page as they change.`}
      forAgent={forAgent}
    />
  );
}

import { BotIcon } from "lucide-react";
import { lazy } from "react";
import type { SettingsSection } from "../ui/account/settingsOpen";
import { useAgentsShown, useAgentsWanted } from "./ui/kept";

/** Settings sections for the in-app agent (`Coding agents`). */
export const AGENT_SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: "agents", label: "Coding agents", icon: BotIcon, group: "build", Section: lazy(() => import("./ui/Agents")), useShown: useAgentsShown, useWants: useAgentsWanted, setup: true },
];

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import sharp from "sharp";

import { desktopVersion, ROOT } from "../runtime/pins.ts";
import { ABOUT } from "./about.ts";
import { brand, homepage, icon, KEYWORDS, license, repo } from "./listed.ts";

/**
 * The app as a plugin of the person's coding agent, which installs it from
 * this repository: `.claude-plugin/marketplace.json` lists it, for Claude
 * Code and for Codex, `gemini-extension.json` exposes it to Gemini CLI, and
 * `plugin/` holds it, the files each agent reads side by side. All have the
 * agent run the app's command, at one version.
 *
 * `pnpm write:plugin` writes them from the brand. A release sets the version
 * in them, as it is what has an agent take the plugin's new files. The skill
 * and the README there are written by hand.
 */

const DESCRIPTION = `${ABOUT[0]!.toUpperCase()}${ABOUT.slice(1)}. It designs the part, shows it to you as it takes shape, checks that it will print, slices it, and sends it to a Bambu Lab printer.`;

/** What to ask for first, where an agent shows some: at most 128 characters each, as Codex takes them. */
const ASKED = [
  "Design a wall hook for my headphones, 40 mm deep, and check that it prints.",
  "Design a box with a snap-fit lid for a Raspberry Pi 5.",
  "Rebuild the broken part in this photo so I can print a new one.",
];

const ICON = "./icon.png";
/** The sides a directory asks an icon to have at least, in pixels. */
const ICON_PX = 512;

/** How long an agent waits for a call, in seconds, where it can be told: a build, or a slice of a large plate, can take minutes. */
const CALL_S = 900;
/** How long it waits for the command to start, which npm downloads the first time. */
const START_S = 60;

/** Each file of JSON the plugin has, by its path in the repository. */
export function pluginFiles(version: string): Readonly<Record<string, object>> {
  const { id, name } = brand;
  // The command knows by `--plugin` that the agent may have the app in its own configuration as well (door.ts `elsewhere`).
  const run = { command: "npx", args: ["-y", `${id}@${version}`, "mcp", "--plugin"] };
  const servers = (more: object = {}) => ({ mcpServers: { [id]: { ...run, ...more } } });
  const author = { name: brand.company ?? name, ...(homepage ? { url: homepage } : {}) };
  const manifest = { name: id, version, description: DESCRIPTION, author, ...(homepage ? { homepage } : {}), ...(repo ? { repository: repo } : {}), license, keywords: KEYWORDS };
  const pages = homepage && { privacy: `${homepage}/privacy`, terms: `${homepage}/terms` };
  return {
    ".claude-plugin/marketplace.json": {
      name: id,
      description: DESCRIPTION,
      owner: { name: author.name },
      interface: { displayName: name },
      plugins: [{ name: id, source: "./plugin", description: DESCRIPTION, category: "design" }],
    },
    "plugin/.claude-plugin/plugin.json": { ...manifest, displayName: name, icon: ICON, ...(pages ? { privacyPolicyUrl: pages.privacy, termsOfServiceUrl: pages.terms } : {}) },
    "plugin/.mcp.json": servers(),
    "plugin/.codex-plugin/plugin.json": {
      ...manifest,
      skills: "./skills/",
      mcpServers: "./codex.mcp.json",
      interface: {
        displayName: name,
        shortDescription: "Design parts and 3D print them",
        longDescription: DESCRIPTION,
        developerName: author.name,
        category: "Creativity",
        capabilities: ["Interactive", "Write"],
        ...(pages ? { websiteURL: homepage, privacyPolicyURL: pages.privacy, termsOfServiceURL: pages.terms } : {}),
        defaultPrompt: ASKED,
        composerIcon: ICON,
        logo: ICON,
      },
    },
    "plugin/codex.mcp.json": servers({ startup_timeout_sec: START_S, tool_timeout_sec: CALL_S }),
    "plugin/.antigravity-plugin/plugin.json": { ...manifest, displayName: name, logo: ICON, suggestedPrompts: ASKED },
    "plugin/mcp_config.json": servers({ timeoutSeconds: CALL_S }),
    "gemini-extension.json": { name: id, version, description: DESCRIPTION, ...servers({ timeout: CALL_S * 1000 }) },
  };
}

export const written = (file: object): string => `${JSON.stringify(file, null, 2)}\n`;

if (import.meta.main) {
  for (const [path, file] of Object.entries(pluginFiles(desktopVersion()))) {
    mkdirSync(dirname(join(ROOT, path)), { recursive: true });
    writeFileSync(join(ROOT, path), written(file));
  }
  writeFileSync(join(ROOT, "plugin", ICON), await sharp(icon, { density: (72 * ICON_PX) / 32 }).resize(ICON_PX, ICON_PX).png().toBuffer());
}

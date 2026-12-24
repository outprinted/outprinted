import type { ShellApp } from "@platform/desktop/app.ts";
import { phoneRoute } from "@platform/desktop/phone.ts";

import { SHEET } from "./phone.ts";

/**
 * What this app tells its desktop shell of itself beside its brand
 * (@platform/desktop/app.ts), which its two programs start the shell with:
 * a window opens on the part last open, or a link's, by
 * src/routes/api/desktop/home.ts; a phone opens a measuring sheet through
 * its own door (phone.ts); and a slicer's links open in the slicer.
 */
export const SHELL: ShellApp = {
  server: "engine",
  things: "parts",
  home: "/api/desktop/home",
  about: "/?settings=about",
  // The Set up switches (src/routes/api/mcp-door.ts) go with the person between this computer and WSL.
  carry: async (from, to) => {
    const headers = { "content-type": "application/json" };
    const { setup } = (await (await fetch(`${from}/api/mcp-door`, { headers, signal: AbortSignal.timeout(5_000) })).json()) as { setup?: { asked?: boolean; agent?: boolean; tools?: boolean; starAsked?: boolean } };
    if (!setup) return;
    await fetch(`${to}/api/mcp-door`, { method: "POST", headers, body: JSON.stringify({ do: "setup", agent: setup.agent, tools: setup.tools, ...(setup.asked ? { asked: true } : {}), ...(setup.starAsked ? { starAsked: true } : {}) }), signal: AbortSignal.timeout(5_000) });
  },
  // A project on the person's own computer may be eight times one on the web (src/store/files.ts).
  serverEnv: { APP_MAX_PROJECT_MB: "1024" },
  doors: [phoneRoute(SHEET)],
  protocols: ["bambustudio", "bambustudioopen", "bambu-connect", "orcaslicer"],
  categories: ["Graphics", "3DGraphics", "Engineering"],
};

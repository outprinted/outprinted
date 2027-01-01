import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where the coding agents' programs are on this computer besides the PATH:
 * the folders Settings' Coding agents looks in for one (agents.ts `which`), and
 * which the app's server asks of the agent for the person's own coding agents
 * (../connect.ts), so MCP and Coding agents
 * say the same of whether one is installed. Node's own modules alone: the
 * agent's server half answers with it as it registers, loading nothing more.
 */

const home = homedir();
const windows = process.platform === "win32";

/**
 * Where installers put the agents on each system besides the PATH, which an
 * app the system starts may lack. On Windows: npm's folder for the
 * person's global packages (`%APPDATA%\npm`, its launchers `claude.cmd` and
 * the like), WinGet's links and Scoop's shims. On macOS, whose apps Finder
 * starts on launchd's short PATH (the desktop app gives the server its login
 * shell's): Homebrew's two folders.
 */
export const SYSTEM_PLACES = windows
  ? [process.env.APPDATA && join(process.env.APPDATA, "npm"), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"), join(home, "scoop", "shims")].filter((p): p is string => !!p)
  : process.platform === "darwin"
    ? ["/opt/homebrew/bin", "/usr/local/bin"]
    : [];

/**
 * Where each agent's installer puts its program, under a home, which a
 * service's PATH may lack: Anthropic's and OpenAI's and Google's in
 * ~/.local/bin (Claude Code's older one in ~/.claude/local, OpenAI's and
 * Google's on Windows in a folder of the person's programs), opencode's in
 * ~/.opencode/bin. Settings' Coding agents looks there (`which`), and so do the
 * door's tools, for whether one is installed (`placesOf`).
 */
export const INSTALLED_IN: Record<string, (home: string) => string[]> = {
  claude: (h) => [join(h, ".local", "bin"), join(h, ".claude", "local")],
  codex: (h) => [join(h, ".local", "bin"), ...(windows && process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin")] : [])],
  opencode: (h) => [join(h, ".opencode", "bin")],
  agy: (h) => [join(h, ".local", "bin"), ...(windows && process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "agy", "bin")] : [])],
  hermes: (h) => [join(h, ".local", "bin"), ...(windows && process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "hermes", "bin")] : [])],
};

/** Where an agent's program may be besides the PATH, by its id, under `under`: its installer's folders and the system's (`which`'s); undefined for an id no agent has. */
export const placesOf = (id: string, under: string): string[] | undefined => INSTALLED_IN[id] && [...INSTALLED_IN[id](under), ...SYSTEM_PLACES];

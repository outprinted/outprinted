import * as NodeChildProcess from "node:child_process";

/**
 * The PATH the person's terminal has, for the server and the agents it
 * starts. An app macOS opens (Finder, the Dock, `open`) has launchd's PATH,
 * `/usr/bin:/bin:/usr/sbin:/sbin`, which lacks Homebrew's folders, npm's
 * and `~/.local/bin`, where Claude Code, Codex and opencode are; a Linux
 * desktop's menu may lack what a shell's profile adds. So the login shell
 * is asked (`$SHELL -ilc`), its answer between two marks, so what its
 * profile prints around it is left out, and the server is started once it
 * has answered: an earlier build read it without waiting, and its agents, which copy
 * the server's PATH once as it starts, ran on launchd's (Claude Code "not
 * installed" at every first launch). A shell that has not answered in 5 s is
 * given one more wait of 20 s, then launchctl's PATH on a Mac. Windows's
 * apps have the registry's PATH, as a terminal does, and are not asked.
 */

const MARK = "__PATH_FROM_THE_LOGIN_SHELL__";

/** Runs a shell's command and answers what it printed, or null where it did not end in time. */
type Run = (file: string, args: readonly string[], timeoutMs: number) => Promise<string | null>;

const run: Run = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    let out = "";
    let child: NodeChildProcess.ChildProcess;
    try {
      // New session so interactive login shells (`-ilc`) have no controlling tty and cannot stall on SIGTTIN/SIGTTOU.
      child = NodeChildProcess.spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], detached: true });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      resolve(null);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once("close", () => {
      clearTimeout(timer);
      resolve(out);
    });
  });

/** What the login shell said its PATH is, between the marks; undefined where it said nothing such. */
function between(said: string | null): string | undefined {
  if (said === null) return undefined;
  const start = said.indexOf(MARK);
  const end = said.indexOf(MARK, start + MARK.length);
  if (start < 0 || end < 0) return undefined;
  const path = said.slice(start + MARK.length, end).trim();
  return path === "" ? undefined : path;
}

/** The login shell's PATH, then this process's entries it lacks; this process's own where no shell answered. */
export async function loginPath(input: { platform: string; shell: string | undefined; path: string; run?: Run }): Promise<string> {
  if (input.platform === "win32") return input.path;
  const ask = input.run ?? run;
  const shell = input.shell || (input.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const command = `printf '%s' '${MARK}'; printf '%s' "$PATH"; printf '%s' '${MARK}'`;
  let found = between(await ask(shell, ["-ilc", command], 5_000)) ?? between(await ask(shell, ["-ilc", command], 20_000));
  if (found === undefined && input.platform === "darwin") {
    const said = await ask("/bin/launchctl", ["getenv", "PATH"], 2_000);
    found = said?.trim() || undefined;
  }
  if (found === undefined) return input.path;
  const entries = found.split(":").filter(Boolean);
  for (const own of input.path.split(":")) if (own && !entries.includes(own)) entries.push(own);
  return entries.join(":");
}

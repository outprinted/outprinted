import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { perProcess } from "@platform/shared/process.ts";
import type { AgentSetup } from "../protocol";
import { AGENTS, type AcpAgent, type AgentSetupSpec } from "./agents";
import { MARKS } from "./marks";
import { INSTALLED_IN } from "./places";
import { agentChildEnv, forgetListed, signedInBy } from "./session";

/**
 * Read-only status of the coding agents on this computer (Settings' Coding
 * agents): whether each is installed and its version, whether it is signed in,
 * and copyable install/login commands for the current platform. Never runs
 * installers or interactive logins.
 */

const checkOf = (agent: AcpAgent): AgentSetupSpec => agent.setup ?? {};

/** Platform-aware copyable install commands keyed by agent id. */
export function installCommands(platform: NodeJS.Platform = process.platform): Record<string, string> {
  const cmds: Record<string, string> = {};
  for (const a of AGENTS) {
    const cmd = platform === "win32" ? (a.setup?.install?.win ?? a.setup?.install?.posix) : a.setup?.install?.posix;
    if (cmd) cmds[a.id] = cmd;
  }
  return cmds;
}

/** Copyable login commands keyed by agent id, the same on every platform. */
export function loginCommands(): Record<string, string> {
  const cmds: Record<string, string> = {};
  for (const a of AGENTS) if (a.setup?.login) cmds[a.id] = a.setup.login;
  return cmds;
}

const runOf = (bin: string, args: string[]) => (/\.(js|mjs|cjs)$/i.test(bin) ? { command: process.execPath, args: [bin, ...args] } : { command: bin, args });

async function ask(bin: string, args: string[]): Promise<{ out: string; code: number | null }> {
  const run = runOf(bin, args);
  const env = await agentChildEnv(process.env);
  return new Promise((done) => {
    let out = "";
    const child = spawn(run.command, run.args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (out += d));
    child.once("error", () => (clearTimeout(timer), done({ out, code: null })));
    child.once("close", (code) => (clearTimeout(timer), done({ out, code })));
  });
}

const statuses = perProcess("agent-setup-status", () => new Map<string, Promise<AgentSetup>>());
const versions = perProcess("agent-setup-versions", () => new Map<string, Promise<string>>());
const lacks = perProcess("agent-setup-lacks", () => new Map<string, Promise<boolean>>());

function fileKey(bin: string): string {
  try {
    const s = statSync(bin);
    return `${bin}\n${s.size}\n${s.mtimeMs}`;
  } catch {
    return `${bin}\n${Date.now()}`;
  }
}

function versionOf(bin: string): Promise<string> {
  const key = fileKey(bin);
  let known = versions.get(key);
  if (!known) {
    known = ask(bin, ["--version"]).then((said) => /\d+\.\d+\.\d+[\w.-]*/.exec(said.out)?.[0] ?? "");
    versions.set(key, known);
  }
  return known;
}

function lacking(bin: string, check: AgentSetupSpec): Promise<boolean> {
  if (!check.needs?.length) return Promise.resolve(false);
  const key = fileKey(bin);
  let known = lacks.get(key);
  if (!known) {
    known = Promise.all(check.needs.map(({ args, said }) => ask(bin, args).then((r) => r.code !== null && !said.test(r.out)))).then((each) => each.some(Boolean));
    lacks.set(key, known);
  }
  return known;
}

function tooOldWords(agent: AcpAgent, version: string, bin: string): string {
  const which = `${agent.name}${version ? ` ${version}` : ""}`;
  const places = INSTALLED_IN[agent.id]?.(homedir());
  const inPlace = !places || places.some((dir) => dirname(bin) === dir);
  return `${which} is too old to run here: run the install command to update it.${inPlace ? "" : ` It is at ${bin}, found before where the installer puts its own: remove it once updated.`}`;
}

async function statusOf(agent: AcpAgent, installCmd: string, loginCmd: string): Promise<AgentSetup> {
  const check = checkOf(agent);
  const base = {
    id: agent.id,
    name: agent.name,
    ...(MARKS[agent.id] ? { mark: MARKS[agent.id] } : {}),
    installCmd,
    loginCmd,
    ...(check.free ? { free: check.free } : {}),
    ...(agent.custom ? { custom: true as const } : {}),
  };
  const bin = agent.find();
  if (!bin) return { ...base, installed: false, version: null, signedIn: null };
  const version = versionOf(bin);
  if (await lacking(bin, check)) return { ...base, installed: true, version: await version, signedIn: null, tooOld: tooOldWords(agent, await version, bin) };
  if (!check.status) return { ...base, installed: true, version: await version, ...(await signedInBy(agent, bin)) };
  const status = await ask(bin, check.status.args);
  return { ...base, installed: true, version: await version, ...check.status.read(status.out, status.code) };
}

const offering = (s: AgentSetup | undefined) => (s ? JSON.stringify([s.installed, s.version, s.signedIn, s.account]) : "");

/** Read-only status for every configured coding agent, cached per process unless `fresh` is true. */
export async function setupStatus(fresh = false): Promise<AgentSetup[]> {
  const install = installCommands();
  const login = loginCommands();
  return Promise.all(
    AGENTS.map(async (agent) => {
      let status = statuses.get(agent.id);
      if (!status || fresh) {
        const was = status;
        status = (async () => {
          const now = await statusOf(agent, install[agent.id] ?? "", login[agent.id] ?? "");
          const before = await was?.catch(() => undefined);
          if (before && offering(before) !== offering(now)) forgetListed(agent.id);
          return now;
        })();
        statuses.set(agent.id, status);
        status.catch(() => statuses.delete(agent.id));
      }
      return status;
    }),
  );
}

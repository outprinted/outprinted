// The contract with the runtime, version 1: a pack is a folder with runtime.json at its root, which says how the app
// starts its server and asks it. The pack is inside the app, of its version.

const CONTRACT = 1;

export interface RuntimeJson {
  readonly contract: 1;
  readonly version: string;
  /** `command[0]` is the program and the rest its arguments, paths relative to the pack. */
  readonly start: {
    readonly command: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  };
  readonly health: string;
  readonly mcp: string;
  readonly page: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPath = (v: unknown): v is string => typeof v === "string" && v.startsWith("/");

/**
 * The app's server as a pack's runtime.json says it, `command` its Node on the
 * built server: from the pack's folder, its root (`APP_ROOT`), in production,
 * with a stop drained within the grace the desktop gives it before the kill
 * (sidecar.ts `STOP_GRACE_MS`). The desktop sets the port, the address, the
 * documents' folder and what the app asks of its own (app.ts `serverEnv`)
 * itself.
 */
export const serverRuntime = (version: string, command: readonly string[], env: Readonly<Record<string, string>> = {}): RuntimeJson => ({
  contract: CONTRACT,
  version,
  start: { command, env: { APP_ROOT: ".", NODE_ENV: "production", SERVER_SHUTDOWN_TIMEOUT: "4", ...env } },
  health: "/api/health",
  mcp: "/api/mcp",
  page: "/",
});

export function parseRuntimeJson(value: unknown): RuntimeJson {
  const problems: string[] = [];
  const v = isRecord(value) ? value : {};
  if (v.contract !== CONTRACT) problems.push(`contract must be ${CONTRACT}`);
  if (typeof v.version !== "string" || v.version === "") problems.push("version is missing");
  const start = isRecord(v.start) ? v.start : {};
  const command = start.command;
  if (!Array.isArray(command) || command.length === 0 || !command.every((c) => typeof c === "string")) problems.push("start.command must be a list of strings");
  const env = start.env ?? {};
  if (!isRecord(env) || !Object.values(env).every((e) => typeof e === "string")) problems.push("start.env must map names to strings");
  for (const key of ["health", "mcp", "page"] as const) if (!isPath(v[key])) problems.push(`${key} must be a path starting with /`);
  if (problems.length > 0) throw new Error(`runtime.json: ${problems.join("; ")}`);
  return {
    contract: CONTRACT,
    version: v.version as string,
    start: { command: command as string[], env: env as Record<string, string> },
    health: v.health as string,
    mcp: v.mcp as string,
    page: v.page as string,
  };
}

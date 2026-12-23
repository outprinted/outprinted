import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A server's end with the program that started it (starter.ts), in a
 * process standing in for the server: it holds its event loop up as a job
 * waiting on the engine does, and listens for SIGTERM as the server's drain does
 * without ending it, so only its end with its starter ends it, within the
 * grace it is given (1 s here).
 */
const SERVER = `const { endsWithItsStarter } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "starter.ts")).href)});
endsWithItsStarter(1000);
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
console.log("up");`;

/** Started as the desktop's launcher starts the runtime: its stdin a pipe, a process group of its own. */
const started = (stdin: "pipe" | "inherit" = "pipe") => {
  const server = spawn(process.execPath, ["--input-type=module", "-e", SERVER], { stdio: [stdin, "pipe", "inherit"], detached: true });
  const up = new Promise<void>((done) => server.stdout!.once("data", () => done()));
  const ended = new Promise<number>((done) => server.once("exit", () => done(Date.now())));
  return { server, up, ended };
};

describe.skipIf(process.platform === "win32")("a server started with its stdin a pipe", () => {
  it("ends within its grace once the program that started it is killed outright, its pipe held elsewhere", { timeout: 15_000 }, async () => {
    // A launcher that starts it with the launcher's own stdin, which this process holds open, and is then killed.
    const launcher = spawn(process.execPath, ["--input-type=module", "-e", `const { spawn } = await import("node:child_process");
const server = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(SERVER)}], { stdio: ["inherit", "pipe", "inherit"], detached: true });
server.stdout.once("data", () => console.log(server.pid));
setInterval(() => {}, 1000);`], { stdio: ["pipe", "pipe", "inherit"] });
    const pid = Number(await new Promise<string>((done) => launcher.stdout!.once("data", (d: Buffer) => done(d.toString()))));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const killed = Date.now();
    launcher.kill("SIGKILL");
    while (alive() && Date.now() - killed < 8000) await new Promise((r) => setTimeout(r, 50));
    const lived = Date.now() - killed;
    if (alive()) process.kill(pid, "SIGKILL");
    launcher.stdin!.end();
    expect(lived).toBeLessThan(4000);
  });

  it("ends within its grace once asked by SIGTERM, whatever else holds it up", { timeout: 15_000 }, async () => {
    const { server, up, ended } = started();
    await up;
    const asked = Date.now();
    server.kill("SIGTERM");
    expect((await ended) - asked).toBeLessThan(4000);
  });
});

import { fstatSync } from "node:fs";

/**
 * Exits the server when its parent launcher dies (detected via reparenting on
 * Unix or stdin pipe EOF on Windows), allowing `grace` ms for SIGTERM drain.
 * No-op unless stdin is a pipe.
 */
export function endsWithItsStarter(grace = (Number.parseInt(process.env.SERVER_SHUTDOWN_TIMEOUT ?? "") || 5) * 1000 + 2000) {
  if (!stdinIsPipe()) return;
  const deadline = () => setTimeout(() => process.exit(0), grace).unref();
  // Where nothing drains at SIGTERM, end at once as the signal's default does.
  process.once("SIGTERM", () => (process.listenerCount("SIGTERM") === 0 ? process.exit(0) : deadline()));
  let asked = false;
  const stop = () => {
    if (asked) return;
    asked = true;
    process.emit("SIGTERM", "SIGTERM");
  };
  if (process.platform === "win32") {
    process.stdin.once("end", stop);
    process.stdin.resume();
    return;
  }
  const parent = process.ppid;
  const watching = setInterval(() => {
    if (process.ppid === parent) return;
    clearInterval(watching);
    stop();
  }, 1000);
  watching.unref();
}

/** A pipe's mode, as libuv says it of a Windows pipe too, where Node's `isFIFO` answers false whatever the mode; and a socket's, which a pipe Node starts a program with is on a Mac and Linux (a socket pair). */
const S_IFMT = 0o170000;
const S_IFIFO = 0o010000;
const S_IFSOCK = 0o140000;

/** Whether this process's stdin is a pipe a program holds: not a terminal, /dev/null or NUL. */
function stdinIsPipe(): boolean {
  try {
    const type = fstatSync(0).mode & S_IFMT;
    return type === S_IFIFO || type === S_IFSOCK;
  } catch {
    return false;
  }
}

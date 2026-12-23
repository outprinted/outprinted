import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * For tests only: the machine's processes, as `ps` lists them, which Linux's
 * procps and macOS's BSD ps answer alike with these columns, where the tests
 * of the engine read what a build or a job left running
 * (Linux's /proc is Linux's alone); on Windows, which has no `ps`, as its
 * CIM lists them (Win32_Process), where a process has no group and no state
 * of its own: each its own group, as a group's leader is, and running.
 */

/** A process as `ps` lists it: its pid, its parent's, its group, its state (its first letter: S sleeping, T stopped, Z ended and not yet reaped), when it started (to the second), and its command line, its arguments split where ps joined them with spaces. */
export interface Listed {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  started: string;
  args: string[];
}

/** A Windows command line's arguments, each as its quotes group it. */
const argsOf = (line: string): string[] => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);

function windowsNow(): Listed[] {
  const script = "Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId + \"`t\" + [string]$_.ParentProcessId + \"`t\" + [string]$_.CreationDate + \"`t\" + [string]$_.CommandLine }";
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", maxBuffer: 1 << 26, windowsHide: true });
  return out.split(/\r?\n/).flatMap((line) => {
    const [pid, ppid, started, command] = line.split("\t");
    if (!pid || command === undefined) return [];
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pid), state: "S", started, args: argsOf(command) }];
  });
}

/** Every process of the machine now. */
export function processesNow(): Listed[] {
  if (process.platform === "win32") return windowsNow();
  // -ww: the whole command line, however long; lstart is five words on both systems.
  const out = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,args="], { encoding: "utf8", maxBuffer: 1 << 26 });
  return out.split("\n").flatMap((line) => {
    const words = line.trim().split(/\s+/);
    if (words.length < 9) return [];
    const [pid, ppid, pgid, state, ...rest] = words;
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), state, started: rest.slice(0, 5).join(" "), args: rest.slice(5) }];
  });
}

/** The processes whose command line holds this argument. */
export const holding = (arg: string): Listed[] => processesNow().filter((p) => p.args.includes(arg));

/** A process by its pid; undefined once it is gone. */
export const processOf = (pid: number): Listed | undefined => processesNow().find((p) => p.pid === pid);

/** On macOS, each of these processes' state (its first letter: T stopped) and its time of the processor, ms, as one `ps` lists them, at one moment; one gone is not among them (ps then ends with 1, having listed the rest). */
export function statesOf(pids: number[]): Map<number, { state: string; ms: number }> {
  return new Map(
    spawnSync("ps", ["-o", "pid=,stat=,time=", "-p", pids.join(",")], { encoding: "utf8" })
      .stdout.split("\n")
      .flatMap((line) => {
        const [pid, state, time] = line.trim().split(/\s+/);
        return pid && time ? [[Number(pid), { state, ms: Math.round(time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) * 1000) }] as const] : [];
      }),
  );
}

/** A process's time of the processor, ms: its clock's ticks on Linux (/proc), ps's hundredths on macOS, the system's count on Windows. */
export function cpuOf(pid: number): number {
  if (process.platform === "win32") return Math.round(Number(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).TotalProcessorTime.TotalMilliseconds`], { encoding: "utf8", windowsHide: true }).trim()));
  if (process.platform !== "linux") {
    const seen = statesOf([pid]).get(pid);
    if (!seen) throw new Error(`no process ${pid}`);
    return seen.ms;
  }
  const f = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
  return (Number(f[11]) + Number(f[12])) * 10;
}

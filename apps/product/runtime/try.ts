import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { freePort } from "../../../scripts/port.ts";
import { alive, FIRST_START_MS, STOP_GRACE_MS } from "@platform/desktop/sidecar.ts";

/**
 * A runtime pack unpacked, tried as the desktop app starts it (pack.ts
 * `pnpm pack:runtime try <folder>`): its runtime.json's command run from
 * its folder with its environment, and the desktop's — a free loopback
 * port, a documents' folder and a home of its own — then asked what
 * the person's browser and the desktop's agents ask: health,
 * the page at the root with its files; an example opened, a
 * file written and the project built through MCP, its links at the
 * server's own address; a slice by the pack's slicer, for the printer assumed and again for one of another make, from the
 * profile it carries for that make; every other example built, a part of text and a model imported and a
 * PDF read, so
 * that what the pack leaves out of its toolchain (toolchain/<system>.txt) is seen to
 * be what no build asks for; and stopped as the desktop stops it, SIGTERM (to the server itself
 * in the sandbox, which bwrap would end with it) and a kill 5 s after, its
 * process group with it, with a page's socket open on the example, as the
 * person's browser holds one, which the server must close as it stops ("going away")
 * rather than wait on. On Linux, where bubblewrap
 * can make a sandbox (Ubuntu 24.04's AppArmor lets no user make its
 * namespaces: there it starts the pack as a Mac's), it runs on a machine of nothing else: the system's
 * folders, an empty /tmp and /dev/shm, and the pack read-only at a path it
 * was not made at, so nothing of a checkout or of this machine's installs
 * is reached. Windows has no process group, and a signal there is
 * TerminateProcess: the server is started with its stdin a pipe and asked
 * to stop by closing it, as the desktop asks it there, and it and every
 * process it had started (its process tree, taken as it stops) must end
 * within the 5 s; what is left is killed, its tree with it, and said.
 */

/** The examples the app's language lists: the first opened and built as a person's first part is, the rest built after. */
const EXAMPLES = (JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "..", "..", "src", "cad", "build123d", "examples", "examples.json"), "utf8")) as Array<{ id: string }>).map((e) => e.id);
const EXAMPLE = EXAMPLES[0]!;
/** A printer of another make than the one assumed, sliced for from its own profile, which the pack carries beside Bambu Lab's (scripts/orcaslicer/setup.sh PROFILES). */
const OTHER_MAKE = "Prusa MK4S 0.4 nozzle";
/** A part of text, in the fonts the pack carries: what no example has. */
const LETTERED = `from build123d import *\nfrom ocp_vscode import show\n\nplate = Box(60, 20, 3) + Pos(0, 0, 1.5) * extrude(Text("Pack", 10), 1.5)\nplate.label = "plate"\nshow(plate)\n`;
/** A PDF of one page with a line of text, which inspect_file reads via pypdfium2: its text, and a picture of the page. */
const PDF = (() => {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"];
  const text = "BT /F1 18 Tf 20 40 Td (Read by the pack) Tj ET";
  objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let pdf = "%PDF-1.4\n";
  const at = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
})();
/** A model to import: a 10 mm cube, as ASCII STL. */
const CUBE = (() => {
  const v = [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0], [0, 0, 10], [10, 0, 10], [10, 10, 10], [0, 10, 10]];
  const faces = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  return `solid cube\n${faces.map((f) => `facet normal 0 0 0\n outer loop\n${f.map((i) => `  vertex ${v[i]!.join(" ")}`).join("\n")}\n endloop\nendfacet`).join("\n")}\nendsolid cube\n`;
})();

const say = (line: string) => console.log(`try: ${line}`);

const WINDOWS = process.platform === "win32";
/** The system's own variables a Windows program is started with, which the desktop's own environment has: its folders, its temporary one. */
const WINDOWS_OWN = ["SystemRoot", "windir", "SystemDrive", "TEMP", "TMP", "ProgramData", "PATHEXT", "COMSPEC"];

/** Every process started by `pid` and by what it started, on Windows, as the system lists them now. */
function treeOf(pid: number): number[] {
  const listed = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], { encoding: "utf8", windowsHide: true });
  const children = new Map<number, number[]>();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const [child, parent] = line.trim().split(" ").map(Number);
    if (child && parent !== undefined) children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const out: number[] = [];
  const visit = (p: number) => {
    for (const c of children.get(p) ?? []) if (!out.includes(c)) out.push(c), visit(c);
  };
  visit(pid);
  return out;
}

/** What an MCP request answers, as JSON or as server-sent events. */
async function rpc(url: string, id: number, method: string, params: object): Promise<{ result?: { content?: Array<{ type: string; text: string }>; isError?: boolean; tools?: Array<{ name: string }> }; error?: unknown }> {
  const answer = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const text = await answer.text();
  return JSON.parse(/^(event|data):/m.test(text) ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : text);
}

/** A tool's words, or why it failed. */
async function tool(url: string, id: number, name: string, args: object): Promise<string> {
  const answer = await rpc(url, id, "tools/call", { name, arguments: args });
  const text = answer.result?.content?.find((c) => c.type === "text")?.text ?? JSON.stringify(answer);
  if (answer.error || answer.result?.isError) throw new Error(`${name} failed: ${text.slice(0, 400)}`);
  return text;
}

/** What the person's browser and the desktop's agents ask of the server at `origin`, each said as it holds; throws at the first that does not. The example's document. */
async function asked(origin: string): Promise<string> {
  const must = (ok: unknown, what: string) => {
    if (!ok) throw new Error(what);
    say(`ok: ${what}`);
  };
  const ask = (path: string, init: RequestInit = {}) => fetch(origin + path, init);
  const healthy = await ask("/api/health");
  must(healthy.status === 200, `GET /api/health answers 200 (${(await healthy.text()).slice(0, 200)})`);
  const shell = await (await ask("/")).text();
  const script = /<script type="module"[^>]* src="([^"]+)"/.exec(shell)?.[1];
  must(script?.startsWith("/assets/") && (await ask(script)).ok, `the page's script answers (${script})`);
  const sheet = /<link rel="stylesheet"[^>]* href="([^"]+)"/.exec(shell)?.[1] ?? "";
  const font = /url\(["']?([^"')]+\.woff2)/.exec(await (await ask(sheet)).text())?.[1] ?? "";
  const fontAt = new URL(font, origin + sheet);
  must((await ask(fontAt.pathname)).ok, `its stylesheet's typeface answers (${fontAt.pathname})`);
  const opened = (await (await ask("/api/examples", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: EXAMPLE }) })).json()) as { ok: boolean; id?: string; error?: string };
  must(opened.ok && opened.id, `the example ${EXAMPLE} opened (${opened.id ?? opened.error})`);
  const document = opened.id!;
  const mcp = `${origin}/api/mcp`;
  await rpc(mcp, 1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "pack-try", version: "1" } });
  const link = (JSON.parse(await tool(mcp, 2, "open_document", { id: document })) as { url: string }).url;
  must(link.startsWith(`${origin}/?session=`), `open_document links to the page at the server's own address (${link})`);
  const upload = async (dir: string, name: string, body: string) => {
    const form = new FormData();
    form.set("dir", dir);
    form.append("file", new Blob([body]), name);
    const res = await ask(`/api/session/${encodeURIComponent(document)}/files`, { method: "POST", body: form });
    must(res.ok, `uploaded ${dir ? `${dir}/` : ""}${name}`);
  };
  await upload("notes", "tried.md", `Built by the pack, ${new Date().toISOString()}.\n`);
  const report = await tool(mcp, 4, "build_project", { document, label: "built by the pack", views: ["isometric"] });
  must(/^(built version|no version was made)/.test(report), `build_project through /api/mcp: ${report.split("\n")[0]}`);
  const health = (await (await ask("/api/health")).json()) as { cannot?: string[] };
  must(!health.cannot?.length, `health says a part can be sliced${health.cannot?.length ? `, not: ${health.cannot.join("; ")}` : ""}`);
  /** Slices the document's print, and says the printer it is sliced for where every plate of it is. */
  const slicedFor = async () => {
    const res = await ask(`/api/session/${encodeURIComponent(document)}/print/slice`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const { slicing } = (await res.json()) as { slicing?: { printer?: string; plates?: Array<object | null> } };
    return slicing?.plates?.length && slicing.plates.every((p) => p && "sliced" in p) ? slicing.printer : undefined;
  };
  must(await slicedFor(), "the pack's slicer sliced it");
  const picked = await ask("/api/printer/chosen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: OTHER_MAKE }) });
  must(picked.ok, `the ${OTHER_MAKE} picked`);
  const other = await slicedFor();
  must(other === OTHER_MAKE, `the pack's slicer sliced it for the ${OTHER_MAKE} (${other ?? "not sliced"})`);
  let id = 10;
  for (const example of EXAMPLES.slice(1)) {
    const other = (await (await ask("/api/examples", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: example }) })).json()) as { ok: boolean; id?: string; error?: string };
    must(other.ok && other.id, `the example ${example} opened`);
    const built = await tool(mcp, id++, "build_project", { document: other.id!, label: "built by the pack" });
    // Opened, it was built as its first version, which a build of the same program makes again from what was kept.
    must(/ — ok$/.test(built.split("\n")[0]!), `the example ${example} built: ${built.split("\n")[0]}`);
  }
  const letteredRes = await ask(`/api/session/${encodeURIComponent(document)}/document`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "edit", edits: [{ op: "source", code: LETTERED }], label: "lettered by the pack" }) });
  const letteredBody = (await letteredRes.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  must(letteredRes.ok && letteredBody.ok, `a part of text built${letteredRes.ok && letteredBody.ok ? "" : ` (${letteredRes.status}: ${letteredBody.error ?? "unknown error"})`}`);
  await upload("", "cube.stl", CUBE);
  const imported = await tool(mcp, id++, "import_model", { document, path: "cube.stl" });
  must(/10(\.0+)? ?(×|x) ?10/.test(imported), `a model imported: ${imported.split("\n")[0]}`);
  await upload("assets", "page.pdf", PDF);
  const read = (await rpc(mcp, id++, "tools/call", { name: "inspect_file", arguments: { document, path: "assets/page.pdf" } })).result?.content ?? [];
  const said = read.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(" ").slice(0, 400);
  must(read.some((c) => c.type === "text" && c.text.includes("Read by the pack")) && read.some((c) => c.type === "image"), `a PDF read, its text and a picture of its page${read.some((c) => c.type === "image") ? "" : ` (inspect_file answered: ${said})`}`);
  return document;
}

/** The server's own process in the sandbox bwrap started, the first under it not bwrap's own: SIGTERM to bwrap's group ends bwrap, and the server with it, undrained. */
function serverInSandbox(pid: number): number | undefined {
  const children = (of: number) => {
    try {
      return readFileSync(`/proc/${of}/task/${of}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  for (const child of children(pid)) {
    if (readFileSync(`/proc/${child}/comm`, "utf8").trim() !== "bwrap") return child;
    const deeper = serverInSandbox(child);
    if (deeper) return deeper;
  }
  return undefined;
}

/** A page's SSE stream on the document, open, as the person's browser holds one: resolves `true` when closed cleanly on server shutdown, `false` on error. */
async function pageListening(origin: string, document: string): Promise<{ closed: Promise<boolean> }> {
  const res = await fetch(`${origin}/api/session/${encodeURIComponent(document)}/events`);
  if (!res.ok || !res.body) throw new Error(`a page's event stream on the example did not open (${res.status})`);
  const reader = res.body.getReader();
  const first = await reader.read();
  if (first.done) throw new Error("a page's event stream on the example closed before its first event");
  const closed = (async () => {
    try {
      while (!(await reader.read()).done) {
        // Drain until the server closes the stream on shutdown.
      }
      return true;
    } catch {
      return false;
    }
  })();
  return { closed };
}

/** The pack at `dir` tried: throws where it did not start, did not answer as the desktop asks, or did not stop. */
export async function tryPack(dir: string): Promise<void> {
  const runtime = JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8")) as { start: { command: string[]; env: Record<string, string> }; health: string };
  const scratch = mkdtempSync(join(tmpdir(), "pack-try-"));
  const port = await freePort();
  const bwrap = process.platform === "linux" && spawnSync("bwrap", ["--version"]).status === 0;
  // Installed is not enough: Ubuntu 24.04's AppArmor lets no user make the namespaces a sandbox is ("setting up uid map: Permission denied").
  const fresh = bwrap && spawnSync("bwrap", ["--unshare-pid", "--unshare-ipc", "--unshare-uts", "--ro-bind", "/", "/", "true"]).status === 0;
  if (bwrap && !fresh) say("bubblewrap cannot make a sandbox on this machine (its AppArmor lets no user make namespaces, as Ubuntu 24.04's): the pack is started as the desktop starts it");
  const at = fresh ? "/opt/pack" : dir;
  const home = fresh ? "/home/person" : join(scratch, "home");
  const docs = fresh ? "/data/docs" : join(scratch, "docs");
  // An engine's folder of its own, as the desktop names its own: on a Mac under /tmp, as its TMPDIR's path leaves the engine's socket there past the 104 bytes a Unix socket's may take.
  const engine = fresh ? "/home/person/engine" : process.platform === "darwin" ? mkdtempSync("/tmp/pack-engine-") : join(scratch, "engine");
  // A home of its own, which Windows names by USERPROFILE and its own folders under it, the system's folders on the PATH alone.
  const system = WINDOWS
    ? { ...Object.fromEntries(WINDOWS_OWN.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]]))), PATH: [`${process.env.SystemRoot}\\System32`, process.env.SystemRoot].join(";"), USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming") }
    : { PATH: "/usr/bin:/bin" };
  const env: Record<string, string> = { ...system, HOME: home, ...runtime.start.env, PORT: String(port), HOST: "127.0.0.1", APP_DOCS: docs, APP_ENGINE_FOLDER: engine };
  const [program, ...args] = runtime.start.command.map((c) => (c.includes("/") ? join(at, c) : c));
  const sandbox = ["--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", "--ro-bind", "/sys", "/sys", ...["bin", "lib", "lib64", "sbin"].flatMap((d) => ["--symlink", `usr/${d}`, `/${d}`]), "--proc", "/proc", "--dev", "/dev", ...["/tmp", "/dev/shm", "/home", "/opt", "/run", "/data"].flatMap((d) => ["--tmpfs", d]), "--ro-bind", dir, at, "--dir", home, "--dir", docs, "--chdir", at, "--clearenv", ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]), "--", program, ...args];
  say(`starting ${dir}${fresh ? ", in a sandbox of nothing but the system's folders" : ""}, on port ${port}`);
  const server = fresh ? spawn("bwrap", sandbox, { stdio: ["ignore", "pipe", "pipe"], detached: true }) : spawn(program, args, { cwd: dir, env, stdio: [WINDOWS ? "pipe" : "ignore", "pipe", "pipe"], detached: !WINDOWS, windowsHide: true });
  let said = "";
  for (const stream of [server.stdout, server.stderr]) stream?.on("data", (piece: Buffer) => void (said = (said + piece.toString()).slice(-4000)));
  const ended = new Promise<void>((done) => server.once("exit", () => done()));
  let gone = false;
  void ended.then(() => (gone = true));
  let failed: unknown;
  let page: { closed: Promise<boolean> } | undefined;
  try {
    const origin = `http://127.0.0.1:${port}`;
    const began = Date.now();
    for (;;) {
      if (gone) throw new Error(`the server ended as it started:\n${said}`);
      if (Date.now() - began > FIRST_START_MS) throw new Error(`the server did not answer ${runtime.health} in ${FIRST_START_MS / 1000} s, as long as the desktop gives a pack's first start:\n${said}`);
      const status = await fetch(origin + runtime.health).then((r) => r.status, () => 0);
      if (status === 200) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    say(`ready in ${Date.now() - began} ms`);
    page = await pageListening(origin, await asked(origin));
  } catch (e) {
    failed = e;
  } finally {
    // Its processes listed before it is asked to stop, and its time counted from the ask: a busy Windows takes seconds,
    // and once 37, to start the PowerShell that lists them, which the desktop's stop does not wait on.
    const tree = WINDOWS && !gone ? treeOf(server.pid!) : [];
    const stopping = Date.now();
    const asked = WINDOWS ? "its stdin closed" : "SIGTERM";
    if (!gone) {
      if (WINDOWS) server.stdin!.end();
      else if (fresh) process.kill(serverInSandbox(server.pid!) ?? -server.pid!, "SIGTERM");
      else process.kill(-server.pid!, "SIGTERM");
    }
    const kill = (pid: number) => (WINDOWS ? spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }) : process.kill(-pid, "SIGKILL"));
    const late = setTimeout(() => !gone && kill(server.pid!), STOP_GRACE_MS);
    await ended;
    clearTimeout(late);
    // What the server started ends after it: the engine on its pipe's end, its children with it.
    while (tree.some(alive) && Date.now() - stopping < STOP_GRACE_MS) await new Promise((r) => setTimeout(r, 100));
    const left = tree.filter(alive);
    for (const pid of left) kill(pid);
    const ms = Date.now() - stopping;
    // Retry cleanup briefly because the build daemon can outlive the server for a moment on shutdown and trigger ENOTEMPTY.
    const removal = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
    rmSync(scratch, removal);
    if (!fresh) rmSync(engine, removal);
    if (ms >= STOP_GRACE_MS && !left.length) failed ??= new Error(`the server did not stop within ${STOP_GRACE_MS / 1000} s of ${asked}, and was killed`);
    else if (left.length) failed ??= new Error(`${left.length} of the ${tree.length} processes the server started did not end within ${STOP_GRACE_MS / 1000} s of ${asked}, and were killed`);
    else say(`stopped ${ms} ms after ${asked}${WINDOWS ? `, the ${tree.length} processes it started with it` : ""}`);
    const clean = page && (await Promise.race([page.closed, new Promise<null>((done) => setTimeout(() => done(null), 1000))]));
    if (page && clean !== true) failed ??= new Error(`the page's event stream on the example was ${clean === null ? "left open" : "abruptly reset"} as the server stopped`);
    else if (page) say("the page's event stream on the example closed cleanly as the server stopped");
  }
  if (failed) throw failed;
}

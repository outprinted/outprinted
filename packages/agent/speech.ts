import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { perProcess } from "@platform/shared/process.ts";
import type { SpeechState } from "./protocol";

/**
 * Voice input's transcription, on the machine the server runs on: transcribe-cpp with one small
 * English model, fetched into the app's `folder` the first time someone dictates rather than shipped in every runtime
 * layer, since most people never will. Each file is pinned by its hash, so a fetch can only ever put down the bytes
 * reviewed here. The model runs in a child process: the engine is native code, and a crash in it must not take the
 * server, and the turns it is running, down with it.
 */

/** A file fetched once and checked against its pinned hash before anything reads it. */
interface Pinned {
  url: string;
  bytes: number;
  /** Subresource-integrity form, "<algorithm>-<base64>": npm's sha512, Hugging Face's sha256. */
  integrity: string;
}

const npm = (name: string, version: string, bytes: number, integrity: string): Pinned & { name: string } => ({
  name,
  url: `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`,
  bytes,
  integrity,
});

/** The engine's JavaScript and its FFI, the same on every system. */
const ENGINE = [
  npm("transcribe-cpp", "0.6.0", 63766, "sha512-tWm0W3i+Z6momq8xEV303TdD2tUCfg7OCeZBZ/C3X/8YmQVE7ncjYkwFtYNAuigrT7/uOQQp7NP5A76VKZn0HQ=="),
  npm("koffi", "3.5.0", 320234, "sha512-1csUJlk/M0evwpzrppEldrjExoNW+MHDOIfiunvNaWNL6bi9TlQxE/eUjKDSfKrW8Wy3QHjILd+1hYLh1dM5Lw=="),
];

/** Each system's native libraries: the FFI's and the engine's, as their packages' optional dependencies name them. */
const NATIVE: Record<string, ReturnType<typeof npm>[]> = {
  "linux-x64": [
    npm("@koromix/koffi-linux-x64", "3.5.0", 707383, "sha512-X7PbJvrqh9M6Z+lQsZB9Mr9YbOYlHVoUUdrS1wfXhAvXB3NYzPcqpoMHZMbdAbjoB8poW6/xCkZcOiPgjFEtNg=="),
    npm("@transcribe-cpp/linux-x64-cpu-vulkan", "0.6.0", 22884209, "sha512-e263U+LEvahKQS907B+/gKymIQf0Znl8VzkD2VpJlkzYCj1W6dIkzr7qZcoy/EmKgmEg2g0xqapTZ0OrudIbUA=="),
  ],
  "linux-arm64": [
    npm("@koromix/koffi-linux-arm64", "3.5.0", 711861, "sha512-uZp7bpbzcoPz5dYD4dsAlcxDDA7FWUCKWQBCuUa2/jME/gOvkkAg44QtyNeg4/aHqJkuOdM+yjowVFU69o7Oig=="),
    npm("@transcribe-cpp/linux-arm64-cpu-vulkan", "0.6.0", 18556425, "sha512-e5enhwuzJ9EdO9U/JrLCYunZ8cQm1065GCpI2g4LJ6zz7mSdTfSUegDpLlUX+ScKYUOtjNVT22boWkR8XOITdw=="),
  ],
  "darwin-arm64": [
    npm("@koromix/koffi-darwin-arm64", "3.5.0", 476748, "sha512-EGWvbal8+RnOKZeHSI1QNlTq6Ce+H0CTwKalN2Up7WmM+GkjQZMXc9nR7Ozj2cezgYko7Q5uP+FZD1XkE8e41w=="),
    npm("@transcribe-cpp/darwin-arm64-metal", "0.6.0", 2907098, "sha512-T0hXEe/osxe6WVkWGEwyQbCvWy78rJrvEa+iKuvPldSvuWocBFb97kfs7BB+h888kSLovL+ElW/lKuC5UIm6Uw=="),
  ],
  "darwin-x64": [
    npm("@koromix/koffi-darwin-x64", "3.5.0", 502897, "sha512-Fni2JGhIkzg5Zd9+R18fMeoSxDn70JxIPebv+F+TiWitPg8k/aF4POH0XO1GCjOdc9IVkulcP+s9fpiH8Is1yQ=="),
    npm("@transcribe-cpp/darwin-x64-cpu", "0.6.0", 1948842, "sha512-iv/oGJZbllafV7P9FI6q06WHlABl9Ut3B1q1+qGOLytaD6bQSdBqQTzxv0gDhsFxDh7PMh5+JL5pKPRH0tPM5w=="),
  ],
  "win32-x64": [
    npm("@koromix/koffi-win32-x64", "3.5.0", 447704, "sha512-eiQ6mC8nEPL9VzEk6PgvglH4CV/vEl0eSvkwGFg2XCTQeZ/9FpQBm5dB0kzCiiIfhfVdRrU4oHwi/AJRKHOUcg=="),
    npm("@transcribe-cpp/win32-x64-cpu-vulkan", "0.6.0", 18226725, "sha512-G9em/adZI7z/vvYcU1253b3qe2QaXvbKC9qqJCrAtXMFAEtAY/PFRdA64jIkiMETWamQ69FDDjhf9bfb9fQ51g=="),
  ],
};

/**
 * NVIDIA's Parakeet TDT-CTC 110M (CC BY 4.0), as handy-computer converted it: about 6% of
 * English words wrong at about 0.6 s of CPU for 30 s of speech, where its 730 MB sibling gets 4% wrong in 2 s.
 */
const MODEL: Pinned = {
  url: "https://huggingface.co/handy-computer/parakeet-tdt_ctc-110m-gguf/resolve/9d66d34f9e1594075c5dd72c90c0f4c321b29f21/parakeet-tdt_ctc-110m-Q8_0.gguf",
  bytes: 135373280,
  integrity: "sha256-fdRMdKMx14ik5fixaROz/rKc7SLPVhOq0OD2zTBRYpY=",
};

/** What the model is said as, where the page credits it. */
const CREDIT = "NVIDIA Parakeet TDT-CTC 110M (CC BY 4.0)";

/** The fetch under way and how far it has got, why the last one failed, and the child holding the model, per speech folder. */
interface LiveSpeech {
  fetching: Promise<void> | null;
  got: number;
  error: string | null;
  worker: Worker | null;
}

const byFolder = perProcess("speech", () => new Map<string, LiveSpeech>());

function liveFor(folder: string): LiveSpeech {
  const key = resolve(folder);
  let slot = byFolder.get(key);
  if (!slot) byFolder.set(key, (slot = { fetching: null, got: 0, error: null, worker: null }));
  return slot;
}

const system = `${process.platform}-${process.arch}`;
const native = NATIVE[system];
const fetched = native ? [...ENGINE, ...native] : [];
const total = fetched.reduce((n, f) => n + f.bytes, MODEL.bytes);

/** Where the pinned files are in the app's `folder`: named for their pins, so new ones fetch beside the old, which are removed once the new are whole. */
function pinnedIn(folder: string) {
  const here = join(folder, createHash("sha256").update([...fetched, MODEL].map((f) => f.integrity).join("\n")).digest("hex").slice(0, 12));
  return { here, model: join(here, "model.gguf"), engine: join(here, "node_modules", "transcribe-cpp", "dist", "index.js"), whole: join(here, ".whole") };
}

/** How voice input stands, its files kept in `folder`. */
export function speechState(folder: string): SpeechState {
  const model = CREDIT;
  if (!native) return { model, state: "unsupported", why: `the speech engine has no build for ${system}` };
  if (existsSync(pinnedIn(folder).whole)) return { model, state: "ready" };
  const live = liveFor(folder);
  if (live.fetching) return { model, state: "fetching", got: live.got, of: total };
  if (live.error) return { model, state: "failed", error: live.error };
  return { model, state: "absent", bytes: total };
}

/** How long a download may go without a byte before it is given up, ms. */
const STALLED_MS = 60_000;

/** Stream `file` to `to`, refusing it unless its size and hash match its pin. */
async function download(file: Pinned, to: string, live: LiveSpeech) {
  const dash = file.integrity.indexOf("-");
  const hash = createHash(file.integrity.slice(0, dash));
  const partial = `${to}.partial`;
  const stall = new AbortController();
  const quiet = setTimeout(() => stall.abort(new Error(`${file.url} stopped sending`)), STALLED_MS);
  let received = 0;
  try {
    const answer = await fetch(file.url, { signal: stall.signal });
    if (!answer.ok || !answer.body) throw new Error(`${file.url} answered ${answer.status}`);
    await pipeline(
      answer.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          quiet.refresh();
          received += chunk.length;
          if (received > file.bytes) {
            const err = new Error(`${file.url} exceeded its pinned size (${file.bytes} bytes)`);
            stall.abort(err);
            throw err;
          }
          hash.update(chunk);
          live.got += chunk.length;
          yield chunk;
        }
      },
      createWriteStream(partial),
    );
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  } finally {
    clearTimeout(quiet);
  }
  if (received !== file.bytes || hash.digest("base64") !== file.integrity.slice(dash + 1)) {
    rmSync(partial, { force: true });
    throw new Error(`${file.url} did not hash to its pin`);
  }
  renameSync(partial, to);
}

/** The system's own tar: every Linux and macOS, and Windows 10 and 11, have one, as the desktop app's store relies on. */
const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

async function fetchAll(folder: string, live: LiveSpeech) {
  const { here, model, whole } = pinnedIn(folder);
  rmSync(here, { recursive: true, force: true });
  mkdirSync(here, { recursive: true });
  for (const pkg of fetched) {
    const archive = join(here, `${pkg.name.replace("/", "+")}.tgz`);
    await download(pkg, archive, live);
    const into = join(here, "node_modules", ...pkg.name.split("/"));
    mkdirSync(into, { recursive: true });
    await promisify(execFile)(tar, ["-xzf", archive, "-C", into, "--strip-components=1"], { windowsHide: true });
    rmSync(archive);
  }
  await download(MODEL, model, live);
  writeFileSync(whole, "");
  // What older pins fetched; only now, so a failed fetch of the new ones never leaves less than was there.
  for (const old of readdirSync(folder)) {
    if (join(folder, old) === here) continue;
    try {
      rmSync(join(folder, old), { recursive: true, force: true });
    } catch {
      // Held open (Windows, a scanner): the next fetch removes it.
    }
  }
}

/** Start fetching the engine and model into `folder`, where they are not there yet; and start the model where they are, so it is warm by the time the person stops speaking. */
export function prepareSpeech(folder: string): SpeechState {
  const now = speechState(folder);
  if (now.state === "ready") void worker(folder).catch(() => {});
  if (now.state !== "absent" && now.state !== "failed") return now;
  const live = liveFor(folder);
  live.got = 0;
  live.error = null;
  live.fetching = fetchAll(folder, live)
    .catch((error: unknown) => {
      live.error = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      live.fetching = null;
    });
  return speechState(folder);
}

/** The child that holds the model, and the line its transcriptions wait in, one at a time. */
interface Worker {
  child: ChildProcess;
  started: Promise<void>;
  line: Promise<unknown>;
  active: number;
  idle?: NodeJS.Timeout;
}

/** How long the model is kept loaded after its last transcription, ms: about 200 MB is not held for a person who dictated once. */
const IDLE_MS = 10 * 60_000;

/**
 * The child's program. `--input-type=module -e` takes no file, so nothing extra need be shipped beside the server.
 * It ends itself when the server goes: an exit that runs native teardown while inference is in flight can crash,
 * so it exits with SIGKILL.
 */
const CHILD = `
const { TranscribeModel } = await import(process.argv[1]);
const model = await TranscribeModel.load(process.argv[2], { backend: "cpu" });
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
process.on("message", async ({ id, pcm }) => {
  try {
    process.send({ id, text: (await model.transcribe(pcm)).text });
  } catch (error) {
    process.send({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
process.send({ ready: true });
`;

function worker(folder: string): Promise<Worker> {
  const live = liveFor(folder);
  const current = live.worker;
  if (current) return current.started.then(() => current);
  const { engine, model } = pinnedIn(folder);
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD, pathToFileURL(engine).href, model], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    serialization: "advanced",
    windowsHide: true,
  });
  let said = "";
  child.stderr?.on("data", (chunk: Buffer) => (said = (said + chunk.toString()).slice(-2000)));
  const started = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("message", () => resolve());
    child.once("exit", (code) => reject(new Error(`the speech engine ended (${code}): ${said.trim() || "it said nothing"}`)));
  });
  const made: Worker = { child, started, line: started, active: 0 };
  live.worker = made;
  const clear = () => {
    clearTimeout(made.idle);
    if (live.worker === made) live.worker = null;
  };
  child.once("error", clear);
  child.once("exit", clear);
  rest(made);
  return started.then(() => made);
}

/** Unload the model once it has gone unused for `IDLE_MS`, counted from now. */
function rest(w: Worker) {
  clearTimeout(w.idle);
  if (w.active > 0 || w.child.exitCode !== null || w.child.signalCode !== null || w.child.killed) return;
  w.idle = setTimeout(() => w.child.kill(), IDLE_MS);
  w.idle.unref();
}

let asked = 0;

/** What was said in `pcm`, 16 kHz mono float samples, by the model kept in `folder`. */
export async function transcribe(folder: string, pcm: Float32Array): Promise<string> {
  const w = await worker(folder);
  // Not unloaded while this or any queued transcription is in flight; it rests again once all complete.
  w.active += 1;
  clearTimeout(w.idle);
  const id = ++asked;
  const turn = w.line.then(
    () =>
      new Promise<string>((resolve, reject) => {
        const heard = (m: { id?: number; text?: string; error?: string }) => {
          if (m.id !== id) return;
          done();
          if (m.error !== undefined) reject(new Error(m.error));
          else resolve(m.text ?? "");
        };
        const ended = () => {
          done();
          reject(new Error("the speech engine ended while transcribing"));
        };
        const done = () => {
          w.child.off("message", heard);
          w.child.off("exit", ended);
        };
        w.child.on("message", heard);
        w.child.once("exit", ended);
        w.child.send({ id, pcm }, (error) => {
          if (!error) return;
          done();
          reject(error);
        });
      }),
  );
  w.line = turn.catch(() => {});
  try {
    return await turn;
  } finally {
    w.active -= 1;
    rest(w);
  }
}

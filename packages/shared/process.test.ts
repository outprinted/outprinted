import { spawn } from "node:child_process";
import { once as event } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { abandonOnAbort, held, memo, once } from "./process";

/** A promise to settle by hand. */
function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (why: unknown) => void;
  const promise = new Promise<T>((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}

/** Every promise settled by hand meanwhile has run what waits on it. */
const settled = () => new Promise<void>((done) => setImmediate(done));

afterEach(() => vi.useRealTimers());

/**
 * What a slot keeps of what it made, by the rules process.ts's
 * header says: a rejection never, cleared by identity; a value as long as
 * `keep` says; an entry being made shared by every asker and never
 * evicted; and what `make` drops after it resolved, gone.
 */
describe("a memo", () => {
  it("shares a value while it is made, keeps what it came to, and keeps no rejection: the next ask makes it again", async () => {
    const kept = memo<string, Promise<number>>();
    const first = later<number>();
    const make = vi.fn(() => first.promise);
    expect(kept.get("a", make)).toBe(kept.get("a", make));
    first.reject(new Error("the box did not answer"));
    await expect(kept.get("a", make)).rejects.toThrow("the box did not answer");
    await settled();
    expect(await kept.get("a", async () => 2)).toBe(2);
    expect(await kept.get("a", async () => 3)).toBe(2);
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("forgets a rejection only where it is still what is kept: what was made after it stays", async () => {
    const kept = memo<string, Promise<number>>();
    const old = later<number>();
    void kept.get("a", () => old.promise).catch(() => undefined);
    kept.delete("a");
    const fresh = kept.get("a", async () => 2);
    old.reject(new Error("late"));
    await settled();
    expect(kept.get("a", async () => 3)).toBe(fresh);
  });

  it("keeps each value as long as `keep` says by what it came to: a failure of the machine a short time, none not at all, an answer for good", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kept = memo<string, Promise<string | null>>({ keep: (v) => (v === null ? 60_000 : v === "" ? 0 : Infinity) });
    await kept.get("down", async () => null);
    await kept.get("empty", async () => "");
    await kept.get("up", async () => "listed");
    expect(kept.peek("down")).toMatchObject({ until: Date.now() + 60_000, settled: { value: null } });
    expect(kept.peek("empty")).toBeUndefined();
    vi.setSystemTime(Date.now() + 60_000);
    expect(await kept.get("down", async () => "listed")).toBe("listed");
    expect(await kept.get("up", async () => "again")).toBe("listed");
  });

  it("keeps a value that is no promise by the same rules, and nothing of a make that throws", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const kept = memo<string, boolean>({ keep: (works) => (works ? Infinity : 60_000) });
    expect(() => kept.get("probe", () => { throw new Error("no"); })).toThrow("no");
    expect(kept.get("probe", () => false)).toBe(false);
    expect(kept.get("probe", () => true)).toBe(false);
    vi.setSystemTime(Date.now() + 60_000);
    expect(kept.get("probe", () => true)).toBe(true);
  });

  it("evicts past `most` the least recently asked of what is made, never one still being made", async () => {
    const kept = memo<string, Promise<string>>({ most: 2 });
    const making = later<string>();
    void kept.get("making", () => making.promise);
    await kept.get("a", async () => "a");
    await kept.get("b", async () => "b");
    expect([kept.peek("making")?.settled, kept.peek("a"), kept.peek("b")?.settled]).toEqual([undefined, undefined, { value: "b" }]);
    making.resolve("made");
    await settled();
    // Asked again, so b is now the least recently asked.
    void kept.get("making", async () => "again");
    await kept.get("c", async () => "c");
    expect([kept.peek("b"), kept.peek("making")?.settled, kept.peek("c")?.settled]).toEqual([undefined, { value: "made" }, { value: "c" }]);
  });

  it("keeps nothing of what `make` drops while it runs, and hands what it drops while still being made to those who asked meanwhile, and none after", async () => {
    const kept = memo<string, Promise<string>>();
    const first = kept.get("a", (drop) => (drop(), Promise.resolve("not kept")));
    expect(await first).toBe("not kept");
    expect(kept.peek("a")).toBeUndefined();
    const making = later<string>();
    let drop!: () => void;
    const asked = kept.get("a", (d) => ((drop = d), making.promise));
    const meanwhile = kept.get("a", async () => "another");
    drop();
    making.resolve("the box did not carry it through");
    expect([await asked, await meanwhile]).toEqual(["the box did not carry it through", "the box did not carry it through"]);
    expect(await kept.get("a", async () => "sliced")).toBe("sliced");
  });

  it("hands out a copy of what it keeps, which changes nothing kept", async () => {
    const kept = memo<string, Promise<string>>({ keep: () => 1000 });
    await kept.get("a", async () => "a");
    const seen = kept.peek("a")!;
    seen.until = 0;
    seen.settled = undefined;
    expect(kept.peek("a")).toMatchObject({ until: expect.any(Number), settled: { value: "a" } });
    expect(kept.peek("a")!.until).toBeGreaterThan(Date.now());
  });

  it("forgets what `make` drops once it has resolved, as a write the store refused, and nothing made after it", async () => {
    const kept = memo<string, Promise<string>>();
    const drops: Array<() => void> = [];
    await kept.get("a", async (drop) => (drops.push(drop), "written"));
    drops[0]();
    const again = kept.get("a", async (drop) => (drops.push(drop), "written again"));
    await again;
    drops[0]();
    expect(kept.get("a", async () => "third")).toBe(again);
  });
});

describe("a slot of one", () => {
  it("is a memo of one key: dropped only where `was` is still what it keeps", async () => {
    const kernel = once(async () => ({}));
    const one = kernel();
    expect(kernel()).toBe(one);
    kernel.drop(Promise.resolve({}));
    expect(kernel()).toBe(one);
    kernel.drop(one);
    expect(kernel()).not.toBe(one);
  });
});

describe("a place of the caller's own", () => {
  it("is let go of once what it holds rejects, or has been kept as long as `keep` says: not at all, a while, or for good", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const place: { view?: Promise<string | null> } = {};
    const put = (made: Promise<string | null>) => (place.view = held(made, (mine) => place.view === mine && delete place.view, (v) => (v === null ? 0 : v === "late" ? 60_000 : Infinity)));
    put(Promise.reject(new Error("timed out"))).catch(() => undefined);
    await settled();
    expect(place.view).toBeUndefined();
    put(Promise.resolve(null));
    await settled();
    expect(place.view).toBeUndefined();
    const late = put(Promise.resolve("late"));
    await settled();
    expect(place.view).toBe(late);
    vi.advanceTimersByTime(60_000);
    expect(place.view).toBeUndefined();
    put(Promise.resolve("mesh"));
    await settled();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(await place.view).toBe("mesh");
  });

  it("keeps what replaced it when what it held lets go", async () => {
    const place: { view?: Promise<string> } = {};
    const put = (made: Promise<string>) => (place.view = held(made, (mine) => place.view === mine && delete place.view));
    const old = later<string>();
    put(old.promise).catch(() => undefined);
    const fresh = put(Promise.resolve("fresh"));
    old.reject(new Error("late"));
    await settled();
    expect(place.view).toBe(fresh);
  });
});

describe("a wait on shared work", () => {
  it("stops one asker waiting without canceling the work for the others", async () => {
    const shared = later<string>();
    const mine = new AbortController();
    const waiting = abandonOnAbort(shared.promise, mine.signal);
    const other = abandonOnAbort(shared.promise, new AbortController().signal);
    mine.abort(new Error("stopped"));
    await expect(waiting).rejects.toThrow("stopped");
    shared.resolve("built");
    await expect(other).resolves.toBe("built");
  });
});

/**
 * A process asked to stop, with SIGTERM: what the module's `onStop` tells,
 * in a process of its own, which `drains` (a SIGTERM listener standing in
 * for the server's drain, which ends it 50 ms after) or not. What it said,
 * and how it ended.
 */
async function stopped(drains: boolean): Promise<{ said: string[]; code: number | null; signal: NodeJS.Signals | null }> {
  const script = `
    const { onStop } = await import(${JSON.stringify(new URL("./process.ts", import.meta.url).href)});
    if (process.argv[1] === "drains") process.on("SIGTERM", () => setTimeout(() => process.exit(0), 50));
    onStop(() => console.log("told the socket"));
    onStop(() => console.log("told the wait that was given up"))();
    console.log("ready");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, drains ? "drains" : "ends"], { stdio: ["ignore", "pipe", "inherit"] });
  const said: string[] = [];
  child.stdout.setEncoding("utf8").on("data", (piece: string) => {
    said.push(...piece.split("\n").filter(Boolean));
    if (said.includes("ready")) child.kill("SIGTERM");
  });
  const [code, signal] = (await event(child, "exit")) as [number | null, NodeJS.Signals | null];
  return { said: said.filter((line) => line !== "ready"), code, signal };
}

// Not on Windows, where a signal sent to a process is TerminateProcess, which nothing hears: the server's stop there is its stdin's end, which emits SIGTERM (src/server.ts).
describe.skipIf(process.platform === "win32")("a process asked to stop", () => {
  it("tells what still waits where the server drains, so the drain is not held", async () => {
    expect(await stopped(true)).toEqual({ said: ["told the socket"], code: 0, signal: null });
  });

  it("lets the signal end it where nothing drains", async () => {
    expect(await stopped(false)).toEqual({ said: [], code: null, signal: "SIGTERM" });
  });
});

import { expect, it } from "vitest";
import { brand } from "@platform/shared/built.ts";
import { type RuntimeStatus, unanswered } from "./runtime.ts";
import { readyNotice, stepOf, tooltip } from "./status.ts";

const name = brand().name;
/** The app's words for its server and what a person keeps in it (app.ts). */
const words = { server: "engine", things: "notes" };
const downloading = (received: number, total: number | null) => ({ phase: "downloading" as const, version: "1", received, total });

it("a first start's download is followed in the tooltip by its share, and its notice says what it fetches and that it is the first time only, never how long", () => {
  expect(tooltip(downloading(120e6, 314e6), false, words)).toBe(`${name}: getting ready, downloading the runtime, 38% of 314 MB`);
  expect(tooltip(downloading(120e6, null), false, words)).toBe(`${name}: getting ready, downloading the runtime (120 MB)`);
  const notice = readyNotice(downloading(1e6, 314e6), false, false, "win32", words);
  expect(notice).toEqual({ title: `${name} is getting ready`, body: "The first time only: about 310 MB to download and set up. Its page shows how far it is. Its icon is under ^ by the clock." });
  expect(readyNotice(downloading(0, null), false, false, "linux", words)).toBeUndefined();
  expect(readyNotice(downloading(5e6, null), false, true, "darwin", words)?.body).toBe("The first time only: its engine is set up. Open it from its icon to see how far it is.");
  expect(readyNotice({ phase: "first-start", version: "1", seconds: 3 }, false, false, "darwin", words)?.body).toBe("The first time only: its engine is set up. Its page shows how far it is.");
});

it("on Windows, where a new tray icon lands hidden under the taskbar's ^, the first start's notice says where it is", () => {
  expect(readyNotice({ phase: "first-start", version: "1", seconds: 3 }, false, false, "win32", words)?.body).toBe("The first time only: its engine is set up. Its page shows how far it is. Its icon is under ^ by the clock.");
});

it("a new version's wait says it is the new version's, and its first start alone says nothing", () => {
  expect(readyNotice(downloading(1e6, 11e6), true, false, "win32", words)?.title).toBe(`${name} is setting up the new version`);
  expect(readyNotice({ phase: "first-start", version: "2", seconds: 1 }, true, false, "linux", words)).toBeUndefined();
  expect(tooltip(downloading(11e6, 11e6), true, words)).toBe(`${name}: getting ready, downloading the new version, 100% of 11 MB`);
});

it("a server that missed its start's deadline is said not to have started, in what its health answered, where the page counted its seconds; and no one can be using it", () => {
  const missed = { phase: "first-start" as const, version: "2", seconds: 333, missed: { times: 1, why: "the program shows nothing" } };
  expect(stepOf(missed, true, words)).toEqual({ step: "The new version did not start: the program shows nothing. Starting it again (it failed once) and looking for an update that fixes it" });
  expect(tooltip(missed, true, words)).toBe(`${name}: the new version did not start, starting it again`);
  expect(stepOf({ phase: "starting", version: "2", missed: { times: 3 } }, true, words)).toEqual({ step: "It did not start. Starting it again (it failed 3 times) and looking for an update that fixes it" });
  expect([missed, { phase: "restarting", version: "2" }, { phase: "failed", error: "x" }].map((s) => unanswered(s as RuntimeStatus))).toEqual([true, true, true]);
  expect([{ ...missed, missed: undefined }, { phase: "starting", version: "2" }, { phase: "ready", version: "2" }].map((s) => unanswered(s as RuntimeStatus))).toEqual([false, false, false]);
});

it("an unpacking says its share where it is known, in the tooltip and as a page's step", () => {
  const unpacking = { phase: "unpacking" as const, version: "1", received: 62, total: 100 };
  expect(tooltip(unpacking, false, words)).toBe(`${name}: getting ready, unpacking the runtime, 62%`);
  expect(stepOf(unpacking, false, words)).toEqual({ step: "Unpacking the runtime", percent: 62 });
  expect(stepOf({ ...unpacking, total: null }, false, words)).toEqual({ step: "Unpacking the runtime" });
});

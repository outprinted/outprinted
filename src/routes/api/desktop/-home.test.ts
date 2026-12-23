import { afterEach, describe, expect, it, vi } from "vitest";
import { cube } from "../../../cad/build123d/programs.testing";
import { listDocuments } from "../../../document/session";
import { cannotRender } from "../../../engine/build/runner";
import { brand } from "../../../shared/built";
import { appLink } from "../../../shared/desktop";
import { documentStore } from "../../../store/store";
import { opened } from "../../../store/opened";
import { HANDLERS } from "./home";

/**
 * The page a window of the desktop app opens on (`/api/desktop/home`): the
 * part last opened or changed, else the one changed last, else the first
 * example, a link's published part's Open dialog over it. The leading "-"
 * keeps this file from being taken for a route.
 */
/** Where the home sends a window, with `link` as the shell hands one on. */
const home = async (link?: string) => {
  const answer = await HANDLERS.GET({ params: {}, request: new Request(`http://127.0.0.1:47123/api/desktop/home${link === undefined ? "" : `?${new URLSearchParams([["link", link]])}`}`) });
  expect(answer.status).toBe(302);
  return answer.headers.get("location");
};
/** A part kept with a program, last changed at `updatedAt`. */
const part = (id: string, updatedAt: number) => documentStore.save(id, { id, rev: 1, code: cube(5), updatedAt });

afterEach(() => void vi.unstubAllEnvs());

// First, while this file's documents folder is empty (src/testing/docs.setup.ts).
describe.skipIf(!!cannotRender())("the desktop's home with no part yet", () => {
  it("makes the first example, and opens it", async () => {
    vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:47125/desktop");
    expect(await listDocuments()).toEqual([]);
    const to = await home();
    expect(to).toMatch(/^\/\?session=wall-bracket-/);
    expect((await listDocuments()).map((p) => p.id)).toEqual([new URLSearchParams(to!.slice(2)).get("session")]);
  });
});

describe("the desktop's home", () => {
  it("is the app's first page elsewhere than the desktop, a link's part's Open dialog on it", async () => {
    expect(await home()).toBe("/");
    expect(await home(appLink(brand().id, "Shar3d2345"))).toBe("/?open=Shar3d2345");
  });

  it("opens the part last opened or changed while it is there, else the one changed last; a link's part's Open dialog over it, and a link that names none left out", async () => {
    vi.stubEnv("APP_DESKTOP", "http://127.0.0.1:47125/desktop");
    await part("home-older", Date.now() - 60_000);
    await part("home-newest", Date.now());
    const newest = [...(await listDocuments())].sort((a, b) => b.updatedAt - a.updatedAt)[0]!.id;
    expect(newest).toBe("home-newest");
    expect(await home()).toBe("/?session=home-newest");
    opened("home-older");
    expect(await home()).toBe("/?session=home-older");
    expect(await home(appLink(brand().id.toUpperCase(), "Shar3d2345"))).toBe("/?session=home-older&open=Shar3d2345");
    for (const link of [`${brand().id}://p/../../etc`, "https://example.com/p/Shar3d2345", `${brand().id}://x/Shar3d2345`]) expect(await home(link)).toBe("/?session=home-older");
    opened("home-gone");
    expect(await home()).toBe("/?session=home-newest");
  });
});

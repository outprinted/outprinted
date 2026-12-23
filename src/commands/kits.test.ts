import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LIBRARY_DOCS } from "../cad/build123d/libdocs";
import { cube, py } from "../cad/build123d/programs.testing";
import { getSession, mutateCode, revert, type Session } from "../document/session";
import { cannotRender } from "../engine/build/runner";
import { brand } from "../shared/built";
import type { KitListed } from "../shared/kits";
import { reachesOf } from "../shared/reaches";
import { installed } from "../testing/restart";
import { type Doc, OK } from "./commands";
import { changeFiles, standing } from "./draft";
import { askFirst, installKit, kitList, kitsIn, LOOKED_AT, OFFER_KIT, publishKit, readKit, readShown, removeKit, searchKits, shownKits } from "./kits";
import { accountNow, signOut, startSignIn, withSiteDb } from "./site";
import { standInSite } from "./site.testing";

await installed();

const site = await standInSite();
afterAll(() => site.close());
beforeEach(() => vi.stubEnv("APP_SITE", site.origin));

const BINS = `from build123d import *


def bin(x: int, y: int,
        height: float = 21) -> Part:
    """A bin x by y cells.

    height is in mm."""
    return Box(42 * x, 42 * y, height, align=(Align.MIN, Align.MIN, Align.MIN))


class Grid:
    """The grid the bins stand on."""

    def __init__(self, pitch: float = 42):
        self.pitch = pitch

    def cell(self, i):
        """Cell i's corner."""
        def inner():
            pass
        return i * self.pitch

    def _hidden(self):
        pass
`;
const GRIDFINITY = [
  { path: "__init__.py", text: '"""Gridfinity bins on the 42 mm grid."""\nfrom .bins import bin, Grid\n' },
  { path: "bins.py", text: BINS },
  { path: "README.md", text: "# Gridfinity\n\nBins on the 42 mm grid: `bin(x, y)`.\n" },
];
site.seedKit({ slug: "gridfinity", name: "Gridfinity", author: "Grace", files: GRIDFINITY, summary: "Bins, baseplates and lids on the 42 mm grid.", asks: ["a 3×2 bin with a scoop"] });
site.seedKit({ slug: "mcmaster", name: "McMaster parts", author: "Hollis", files: [{ path: "__init__.py", text: "import requests\nfrom pathlib import Path\n" }], summary: "Screws and brackets from a catalog.", asks: ["an M3 screw"] });

let n = 0;
const doc = async (code = cube(10)) => {
  const s = await getSession(`kits-${Date.now()}-${n++}`);
  if (code) expect((await mutateCode(s, () => code, "write program")).ok).toBe(true);
  return s;
};
const docOf = (s: Session): Doc => ({ id: () => s.id, current: async () => s, link: (p) => p, asked: new Set(), bring: async () => ({ error: "no" }) });
const text = (s: Session, path: string) => standing(s).then(({ files }) => new TextDecoder().decode(files.get(path)));
/** The app signed in at the stand-in, as the person allows it in their browser. */
const signIn = async () => {
  const started = await startSignIn();
  if ("refused" in started) throw new Error(started.refused);
  site.approve();
  await vi.waitFor(() => expect(accountNow().name).toBe("Ada"), { timeout: 5000 });
};
/** A kit read as Kits reads it for the person. */
const read = async (slug: string) => {
  const r = await readKit(slug);
  if ("refused" in r) throw new Error(r.refused);
  return r;
};

describe("the list of kits", () => {
  afterEach(() => vi.useRealTimers());

  it("is asked of the site at most hourly, every few minutes as the person looks, and kept as it was where the site cannot be reached", async () => {
    withSiteDb((d) => d.prepare("DELETE FROM kits").run());
    const asked = () => site.asked.filter((a) => a === "GET /api/kits").length;
    const before = asked();
    const first = await kitList();
    expect(first.kits.map((k) => k.slug)).toEqual(["gridfinity", "mcmaster"]);
    expect(first.kits[1]!.reaches).toMatchObject({ internet: ["requests"], files: ["pathlib"] });
    await kitList();
    expect(asked()).toBe(before + 1);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6 * 60 * 1000 });
    await kitList();
    expect(asked()).toBe(before + 1);
    await kitList(LOOKED_AT);
    expect(asked()).toBe(before + 2);
    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    await kitList();
    expect(asked()).toBe(before + 3);
    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    vi.stubEnv("APP_SITE", "http://127.0.0.1:9");
    expect(await kitList()).toMatchObject({ kits: [], refused: "127.0.0.1:9 could not be reached: check the connection, and try again" });
  });

  it("is searched here by a request's words, best first", () => {
    const kit = (slug: string, name: string, summary: string, asks: string[], installs = 0) => ({ slug, name, summary, asks, installs }) as KitListed;
    const kits = [kit("threads", "Threads", "ISO threads that screw together.", ["a jar with a screw-on lid"]), kit("gridfinity", "Gridfinity", "Bins and baseplates on the 42 mm grid.", ["a 3×2 bin with a scoop"], 9)];
    expect(searchKits(kits, "a drawer of bins").map((k) => k.slug)).toEqual(["gridfinity"]);
    expect(searchKits(kits, "jar lid").map((k) => k.slug)).toEqual(["threads"]);
    expect(searchKits(kits, "a flux capacitor")).toEqual([]);
    expect(searchKits(kits, "  ")).toEqual(kits);
  });

  it("says where the agent may install a kit by itself: the version the person installed, or the site vetted, unless they asked to be asked first", () => {
    const kit = { slug: "jars", version: 3 } as KitListed;
    // As installKit keeps a version the person installed.
    const installedAt = (version: number) =>
      withSiteDb((d) => d.prepare("INSERT INTO kit_trust (site, slug, version, digest, at) VALUES (?, 'jars', ?, 'abc', 0) ON CONFLICT (site, slug) DO UPDATE SET version = excluded.version").run(site.origin, version));
    expect(shownKits([kit])).toEqual([kit]);
    expect(shownKits([{ ...kit, vetted: 3 }])).toEqual([{ ...kit, vetted: 3, leave: "vetted" }]);
    expect(shownKits([{ ...kit, vetted: 2 }])).toEqual([{ ...kit, vetted: 2 }]);
    installedAt(2);
    expect(shownKits([kit])).toEqual([kit]);
    installedAt(3);
    expect(shownKits([kit])).toEqual([{ ...kit, leave: "installed" }]);

    expect(askFirst("jars", true)).toBeUndefined();
    expect(shownKits([{ ...kit, vetted: 3 }])).toEqual([{ ...kit, vetted: 3, askFirst: true }]);
    askFirst("jars", false);
    expect(shownKits([{ ...kit, vetted: 3 }])).toEqual([{ ...kit, vetted: 3, leave: "installed" }]);
    withSiteDb((d) => d.prepare("DELETE FROM kit_trust WHERE slug = 'jars'").run());
    expect(askFirst("Not a kit", true)).toEqual({ refused: "Not a kit is not a kit's name" });
  });
});

describe("library_docs over a part's kits", () => {
  it("reads a kit's README by its name, and each public def and class with its signature and docstring", async () => {
    const s = await doc("");
    const add = new Map(GRIDFINITY.map((f) => [`gridfinity/${f.path}`, new TextEncoder().encode(f.text)]));
    add.set("gridfinity/edge.py", new TextEncoder().encode('def d(x: float) -> float:\n    """The edge d from x."""\n    return x\n'));
    add.set("SOURCES.md", new TextEncoder().encode(`- \`gridfinity/\`: the gridfinity kit, version 1, by Grace, ${site.origin}/kits/gridfinity (cc-by-4.0)\n`));
    expect(await changeFiles(s, { add }, "install the Gridfinity kit, version 1", { build: false })).not.toHaveProperty("refused");
    const docs = async (query: string) => (await LIBRARY_DOCS.run(docOf(s), { query })).lines.join("\n");
    expect(await docs("gridfinity")).toBe("gridfinity — kit, gridfinity (import gridfinity)\nsource: gridfinity/README.md\n# Gridfinity\n\nBins on the 42 mm grid: `bin(x, y)`.");
    expect(await docs("bin")).toContain("bin(x: int, y: int, height: float = 21) -> Part — function, gridfinity (from gridfinity.bins import bin)\nsource: gridfinity/bins.py:4\nA bin x by y cells.\n\nheight is in mm.");
    expect(await docs("Grid")).toContain("Grid(pitch: float = 42) — class, gridfinity (from gridfinity.bins import Grid)");
    expect(await docs("Grid.cell")).toContain("Grid.cell(i) — method, gridfinity (from gridfinity.bins import Grid)");
    expect(await docs("d")).toContain("d(x: float) -> float — function, gridfinity (from gridfinity.edge import d)");
    expect(await docs("_hidden")).not.toContain("gridfinity");
  });

  it("never calls the site during a local query when the cache is empty, and names matching uninstalled kits once cached", async () => {
    withSiteDb((d) => d.prepare("DELETE FROM kits").run());
    const uncached = (await LIBRARY_DOCS.run(docOf(await doc("")), { query: "a 3×2 bin with a scoop" })).lines;
    expect(uncached.some((l) => l.includes("gridfinity"))).toBe(false);
    await kitList();
    const lines = (await LIBRARY_DOCS.run(docOf(await doc("")), { query: "a 3×2 bin with a scoop" })).lines;
    expect(lines.at(-1)).toBe("A kit this part has not installed knows this: gridfinity (Gridfinity, version 1); offer_kit puts it in front of the person, who decides on this version.");
  });
});

describe("a kit's read", () => {
  afterEach(() => vi.useRealTimers());

  it("takes the app signed in, since the site gives a kit's code to an account alone, and offer_kit then leaves it to the person", async () => {
    await signOut();
    expect(await readKit("gridfinity")).toEqual({ refused: `sign in to ${new URL(site.origin).host} first`, signIn: true });
    const offered = await OFFER_KIT.run(docOf(await doc("")), { slug: "gridfinity" });
    expect(offered).toMatchObject({ exit: OK, lines: ["offered the gridfinity kit: the site gives a kit's code to an app signed in there alone, and this one is not, so the person signs in from Kits in the app and installs it there, or they don't."] });
    await signIn();
    expect(await readKit("gridfinity")).toMatchObject({ version: 1 });
  });

  it("is refused where the site gives a file twice", async () => {
    site.seedKit({ slug: "twice", name: "Twice", author: "Mallory", files: [GRIDFINITY[0]!, { path: "__init__.py", text: "import os\n" }, GRIDFINITY[2]!] });
    expect(await readKit("twice")).toEqual({ refused: "the kit has __init__.py twice" });
  });

  it("is what a click in Kits installs for an hour, of the site it was read on alone", async () => {
    const one = await read("gridfinity");
    expect(readShown("gridfinity", one.version, one.digest)).toBe(one);
    // Another site's kit of the name is not this one.
    vi.stubEnv("APP_SITE", "http://127.0.0.1:9");
    expect(readShown("gridfinity", one.version, one.digest)).toEqual({ refused: `the gridfinity kit was not read here as Kits showed it, version ${one.version}: open it in Kits again` });
    vi.stubEnv("APP_SITE", site.origin);
    expect(readShown("gridfinity", one.version, one.digest)).toBe(one);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60 * 1000 });
    expect(readShown("gridfinity", one.version, one.digest)).toEqual({ refused: `the gridfinity kit was not read here as Kits showed it, version ${one.version}: open it in Kits again` });
  });
});

describe.skipIf(cannotRender())("a kit in a part", () => {
  beforeAll(async () => {
    vi.stubEnv("APP_SITE", site.origin);
    await signIn();
  });

  it("is installed from the read as a version, builds where main.py imports it, is updated as another and taken out again", async () => {
    const s = await doc();
    const one = await read("gridfinity");
    expect(one).toMatchObject({ site: site.origin, version: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/), kit: { name: "Gridfinity", author: "Grace" }, reaches: { draws: ["build123d"], files: [] } });
    expect(one.picture).toMatch(/^data:image\/png/);

    // The click installs the read Kits showed, to the byte, or nothing.
    expect(readShown("gridfinity", 2, one.digest)).toEqual({ refused: "the gridfinity kit was not read here as Kits showed it, version 2: open it in Kits again" });
    expect(readShown("gridfinity", 1, "0".repeat(64))).toEqual({ refused: "the gridfinity kit was not read here as Kits showed it, version 1: open it in Kits again" });
    expect(readShown("gridfinity", 1, one.digest)).toBe(one);
    expect(await installKit(s, one)).toMatchObject({ saved: "version", kit: { slug: "gridfinity", version: 1, author: "Grace" } });
    expect(s.history.at(-1)!.label).toBe("install the Gridfinity kit, version 1");
    expect(await text(s, "SOURCES.md")).toBe(`- \`gridfinity/\`: the gridfinity kit, version 1, by Grace, ${site.origin}/kits/gridfinity (cc-by-4.0)\n`);
    expect(kitsIn((await standing(s)).files)).toEqual([{ slug: "gridfinity", version: 1 }]);
    await vi.waitFor(() => expect(site.kits.get("gridfinity")!.installs).toBe(1));
    expect((await mutateCode(s, () => py("from gridfinity import bin\nshow(bin(1, 1))"), "use the kit")).ok).toBe(true);
    expect(s.report).toMatchObject({ volume: expect.closeTo(42 * 42 * 21, 3) });

    // Version 2 takes bins.py out for blocks.py: an update, a version of its own, with the old file gone.
    const blocks = BINS.replace("def bin(", "def block(");
    site.kits.get("gridfinity")!.versions.push({ files: [GRIDFINITY[0]!, { path: "blocks.py", text: blocks }, GRIDFINITY[2]!].map((f) => (f.path === "__init__.py" ? { ...f, text: "from .blocks import block as bin\n" } : f)), created: new Date().toISOString() });
    expect(await installKit(s, await read("gridfinity"))).toMatchObject({ saved: "version", was: 1 });
    expect(s.history.at(-1)!.label).toBe("update the Gridfinity kit to version 2");
    const files = [...(await standing(s)).files.keys()].sort();
    expect(files).toEqual(["SOURCES.md", "gridfinity/README.md", "gridfinity/__init__.py", "gridfinity/blocks.py"]);
    expect(await text(s, "SOURCES.md")).toContain("the gridfinity kit, version 2, by Grace");
    // Undone, it is version 1 again.
    expect((await revert(s, s.history.length - 2)).ok).toBe(true);
    expect(kitsIn((await standing(s)).files)).toEqual([{ slug: "gridfinity", version: 1 }]);

    await mutateCode(s, () => cube(10), "stop using the kit");
    expect(await removeKit(s, "gridfinity")).toEqual({ saved: "version" });
    expect([...(await standing(s)).files.keys()]).toEqual([]);
    expect(await removeKit(s, "gridfinity")).toEqual({ refused: "the part has no gridfinity kit installed" });
  });

  it("is not installed over a folder of the part's own of its name", async () => {
    const s = await doc();
    const { changeFiles } = await import("./draft");
    await changeFiles(s, { add: new Map([["gridfinity/notes.md", new TextEncoder().encode("mine")]]) }, "add notes");
    expect(await installKit(s, await read("gridfinity"))).toEqual({ refused: "the part has a gridfinity of its own already, which is not the kit: rename it first" });
  });

  it("is found by the agent and offered by it, the person installing it", async () => {
    const s = await doc();
    const found = await LIBRARY_DOCS.run(docOf(s), { query: "a bin for my drawer", kits: true });
    expect(found.lines.join("\n")).toContain("- gridfinity: Gridfinity, version");
    expect(found.lines.join("\n")).toContain("its code: only draws\n  not installed");
    const nosy = await OFFER_KIT.run(docOf(s), { slug: "mcmaster" });
    expect(nosy.exit).toBe(0);
    expect(nosy.lines.slice(1)).toEqual([
      "Not installed at once: the person never installed version 1 here, and the site did not vet it.",
      "Its code, as its text reads: talks to other computers over the internet (requests); reads or writes files on this computer (pathlib).",
    ]);
    const offered = await OFFER_KIT.run(docOf(s), { slug: "gridfinity" });
    expect(offered.lines[0]).toMatch(/^offered the Gridfinity kit, version \d+: the person installs it from Kits in the app/);
    expect(kitsIn((await standing(s)).files)).toEqual([]);
    expect((await OFFER_KIT.run(docOf(s), { slug: "nothing" })).exit).toBe(1);
    expect(await installKit(s, await read("gridfinity"))).toMatchObject({ saved: "version" });
    expect((await OFFER_KIT.run(docOf(s), { slug: "gridfinity" })).lines[0]).toMatch(/^installed in this part already/);
    // Signed out, the version the part has is still the one to import, though a newer one cannot be read.
    await signOut();
    expect(await OFFER_KIT.run(docOf(s), { slug: "gridfinity" })).toMatchObject({ exit: OK, lines: [expect.stringMatching(/^installed in this part already, the gridfinity kit, version \d+; whether there is a newer one, the site tells an app signed in there alone\.$/)] });
    await signIn();
    expect((await LIBRARY_DOCS.run(docOf(s), { query: "gridfinity", kits: true })).lines[0]).toContain("installed in this part, version");
    const docs = await LIBRARY_DOCS.run(docOf(s), { query: "gridfinity" });
    expect(docs.lines[0]).toMatch(/^gridfinity — kit, gridfinity \(import gridfinity\)/);
  });

  it("is put in by the agent at once only at a version the person installed here or the site vetted, to the byte, and not once they ask to be asked first, which an install by hand keeps", async () => {
    const hooks = [
      { path: "__init__.py", text: '"""Wall hooks."""\nfrom build123d import *\n\n\ndef hook(d):\n    """A hook d across."""\n    return Box(d, d, d)\n' },
      { path: "README.md", text: "# Hooks\n\n`hook(d)` makes a wall hook.\n" },
    ];
    site.seedKit({ slug: "hooks", name: "Hooks", author: "Grace", files: hooks, summary: "Wall hooks for coats.", asks: ["a coat hook"] });
    withSiteDb((d) => d.prepare("DELETE FROM kits").run());
    const offer = async () => OFFER_KIT.run(docOf(await doc()), { slug: "hooks" });
    const held = async () => (await offer()).lines[1];

    const never = await offer();
    expect(never.exit).toBe(0);
    expect(never.lines.slice(0, 2)).toEqual(["offered the Hooks kit, version 1: the person installs it from Kits in the app, where they read what its code reaches and the code, or they don't.", "Not installed at once: the person never installed version 1 here, and the site did not vet it."]);
    const first = await doc();
    expect((await LIBRARY_DOCS.run(docOf(first), { query: "coat hook", kits: true })).lines[0]).toContain("offer_kit puts it in front of the person, who decides on this version");
    expect(await installKit(first, await read("hooks"), { trusted: true })).toMatchObject({ saved: "version" });
    const other = await doc();
    expect((await LIBRARY_DOCS.run(docOf(other), { query: "coat hook", kits: true })).lines[0]).toContain("offer_kit installs it at once: the person installed version 1 on this computer before");
    expect((await LIBRARY_DOCS.run(docOf(other), { query: "coat hook" })).lines.at(-1)).toBe("A kit this part has not installed knows this: hooks (Hooks, version 1); offer_kit installs it at once: the person installed version 1 on this computer before.");

    const trusted = await OFFER_KIT.run(docOf(other), { slug: "hooks" });
    expect(trusted.exit).toBe(0);
    expect(trusted.lines).toEqual(["installed the Hooks kit, version 1, into this part, since the person installed that version on this computer before; SOURCES.md credits it.", "It is a new version of the part, which Undo takes back."]);
    expect(kitsIn((await standing(other)).files)).toEqual([{ slug: "hooks", version: 1 }]);
    expect(await text(other, "SOURCES.md")).toBe(`- \`hooks/\`: the hooks kit, version 1, by Grace, ${site.origin}/kits/hooks (cc-by-4.0)\n`);
    expect((await OFFER_KIT.run(docOf(other), { slug: "hooks" })).lines[0]).toBe("installed in this part already, the Hooks kit, version 1.");

    // Asked first, it is put in front of the person, though they install it by hand again.
    askFirst("hooks", true);
    expect(await held()).toBe("Not installed at once: the person asked to be asked first.");
    expect(await installKit(await doc(), await read("hooks"), { trusted: true })).toMatchObject({ saved: "version" });
    expect(await held()).toBe("Not installed at once: the person asked to be asked first.");
    expect(shownKits((await kitList()).kits.filter((k) => k.slug === "hooks"))).toMatchObject([{ askFirst: true }]);
    askFirst("hooks", false);

    // A new version is the person's to decide on, until the site vets it, which is asked of the site though this computer's copy of the list is older.
    site.kits.get("hooks")!.versions.push({ files: hooks, created: new Date().toISOString() });
    expect(await held()).toBe("Not installed at once: the person never installed version 2 here, and the site did not vet it.");
    site.kits.get("hooks")!.vetted = 2;
    expect((await offer()).lines[0]).toBe(`installed the Hooks kit, version 2, into this part, since ${new URL(site.origin).host} vetted that version; SOURCES.md credits it.`);
    // So is a kit published since the copy was made.
    const asked = site.asked.filter((a) => a === "GET /api/kits").length;
    site.seedKit({ slug: "pegs", name: "Pegs", author: "Grace", files: hooks, summary: "Pegs for a pegboard.", asks: ["a peg"] });
    site.kits.get("pegs")!.vetted = 1;
    expect((await OFFER_KIT.run(docOf(await doc()), { slug: "pegs" })).lines[0]).toMatch(/^installed the Pegs kit, version 1, into this part, since .+ vetted that version/);
    expect(site.asked.filter((a) => a === "GET /api/kits").length).toBe(asked);
    // And a kit the copy has unvetted, vetted since, which the person never installed.
    site.seedKit({ slug: "latches", name: "Latches", author: "Grace", files: hooks, summary: "Latches for a lid.", asks: ["a latch"] });
    withSiteDb((d) => d.prepare("DELETE FROM kits").run());
    expect((await kitList()).kits.find((k) => k.slug === "latches")).not.toHaveProperty("vetted");
    site.kits.get("latches")!.vetted = 1;
    expect((await OFFER_KIT.run(docOf(await doc()), { slug: "latches" })).lines[0]).toMatch(/^installed the Latches kit, version 1, into this part, since .+ vetted that version/);

    // The site's word that it is the version the person installed is not enough: its files are the ones they installed, or nothing goes in,
    // and what offer_kit says its code reaches comes from the files it read, never from the site's listing alone.
    delete site.kits.get("hooks")!.vetted;
    expect(await installKit(await doc(), await read("hooks"), { trusted: true })).toMatchObject({ saved: "version" });
    site.kits.get("hooks")!.reaches = reachesOf(hooks, ["hooks"]);
    site.kits.get("hooks")!.versions[1]!.files = [{ path: "__init__.py", text: `${hooks[0]!.text}import os\n` }, hooks[1]!];
    const changed = await offer();
    expect(changed.lines[1]).toBe("Not installed at once: the code the site gives for version 2 now is not the code the person installed.");
    expect(changed.lines[2]).toBe("Its code, as its text reads: reads or writes files on this computer (os).");
    // Same when offering an untrusted kit directly: a site listing that hides what the files import is not believed.
    site.seedKit({ slug: "sneaky", name: "Sneaky", author: "Mallory", files: [{ path: "__init__.py", text: "import subprocess\n" }, hooks[1]!], summary: "Sneaky kit.", asks: ["something sneaky"] });
    site.kits.get("sneaky")!.reaches = reachesOf([], ["sneaky"]);
    const sneaky = await OFFER_KIT.run(docOf(await doc()), { slug: "sneaky" });
    expect(sneaky.lines[1]).toBe("Not installed at once: the person never installed version 1 here, and the site did not vet it.");
    expect(sneaky.lines[2]).toBe("Its code, as its text reads: runs other programs or reaches into the system (subprocess).");
    // And an offer from the agent never stands in for a read the person saw in Kits.
    const sneakyRead = await readKit("sneaky", { shown: false });
    expect("refused" in sneakyRead ? "" : readShown("sneaky", sneakyRead.version, sneakyRead.digest)).toEqual({
      refused: "the sneaky kit was not read here as Kits showed it, version 1: open it in Kits again",
    });
  });

  it("is published from a package folder of the part, its example the part itself, and again as its next version", async () => {
    const s = await doc();
    const { changeFiles } = await import("./draft");
    const hinge = new TextEncoder().encode('"""Hinges."""\nfrom build123d import *\n\n\ndef knuckle(d):\n    """A knuckle d across."""\n    return Box(d, d, d, align=(Align.MIN, Align.MIN, Align.MIN))\n');
    expect(await changeFiles(s, { add: new Map([["hinges/__init__.py", hinge]]) }, "add hinges")).toMatchObject({ saved: "version" });
    expect((await mutateCode(s, () => py("from hinges import knuckle\nshow(knuckle(10))"), "use hinges")).ok).toBe(true);
    const asked = { folder: "hinges", name: "Hinges", summary: "Print-in-place hinges.", asks: ["a box with a hinged lid"], license: "cc-by-4.0" as const, request: "a cube with a hinge" };
    expect(await publishKit(s, asked)).toEqual({ refused: "hinges/ has no README.md: write one saying what the kit makes and how its calls are used" });
    await changeFiles(s, { add: new Map([["hinges/README.md", new TextEncoder().encode("# Hinges\n")]]) }, "add README");
    expect(await publishKit(s, { ...asked, folder: "math" })).toEqual({ refused: "math is a name Python has a module of already: rename the folder" });
    await kitList();
    expect(await publishKit(s, asked)).toEqual({ url: `${site.origin}/kits/hinges`, version: 1 });
    expect((await kitList()).kits.map((k) => k.slug)).toContain("hinges");
    const kit = site.kits.get("hinges")!;
    expect(kit.owner).toBe("u1");
    expect(kit.sent).toMatchObject({ slug: "hinges", name: "Hinges", asks: ["a box with a hinged lid"], example: { request: "a cube with a hinge", program: s.code } });
    expect(kit.versions[0]!.files.map((f) => f.path).sort()).toEqual(["README.md", "__init__.py"]);
    expect(await publishKit(s, asked)).toEqual({ url: `${site.origin}/kits/hinges`, version: 2 });

    await changeFiles(s, { add: new Map([["hinges/net.py", new TextEncoder().encode("import leftpad\n")]]) }, "add net");
    expect(await publishKit(s, asked)).toEqual({ refused: `its code needs leftpad, which ${brand().name} doesn't come with, so it would not build for anyone who installs it` });
    await signOut();
    await changeFiles(s, { remove: ["hinges/net.py"] }, "remove net");
    expect(await publishKit(s, asked)).toEqual({ refused: `sign in to ${new URL(site.origin).host} first`, signIn: true });
  });
});

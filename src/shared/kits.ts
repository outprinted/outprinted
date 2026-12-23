import type { License } from "./published";
import type { Reaches } from "./reaches";

/**
 * A kit: a Python package that knows one kind of part (Gridfinity bins,
 * threads, hinges), published to the site and installed into a part by
 * copying its files beside main.py, where the build's runner already
 * imports from (build123d/runner.py puts the project's folder on sys.path).
 * What the app sends and reads (src/commands/kits.ts) and the site's Worker
 * keeps and serves are both read here.
 */

const SLUG = "[a-z][a-z0-9_]{1,39}";

/** A kit's name in Python, its folder in a part and the last part of its page's address: lowercase letters, digits and underscores, starting with a letter. */
export const KIT_SLUG = new RegExp(`^${SLUG}$`);

/** What a kit's files may be: text the agent and the page can read, nothing to run but Python. */
export const KIT_FILE = /\.(py|md|txt|json|csv|svg|toml)$|(^|\/)LICENSE$/;

/** The most a kit's files may be, together, and how many there may be. */
export const KIT_MOST = 1024 * 1024;
export const KIT_FILES_MOST = 200;

/** How many requests a kit may suggest, and the longest one. */
export const KIT_ASKS_MOST = 3;
export const KIT_ASK_LONGEST = 160;
export const KIT_SUMMARY_LONGEST = 300;
export const KIT_NAME_LONGEST = 60;

/** What a kit's publisher says of it, as kit.json in the upload. */
export interface KitSent {
  format: 1;
  slug: string;
  /** Its name as people read it ("Gridfinity"). */
  name: string;
  /** One or two sentences: what it makes. */
  summary: string;
  /** Requests a person could make with it ("a 3×2 bin with a scoop"), shown on its card and offered by the agent. */
  asks: string[];
  license: License;
  /** A part made with it, shown on its page: the request and the program the model wrote with the kit. */
  example: { request: string; program: string };
}

/** A kit as the site lists it, and as the app keeps its copy of the list to search on this computer. */
export interface KitListed {
  slug: string;
  name: string;
  summary: string;
  asks: string[];
  license: License;
  /** The name its publisher goes by on the site. */
  author: string;
  /** The newest version: 1, 2, 3, ... */
  version: number;
  /** What the newest version's code reaches, as the site read it. */
  reaches: Reaches;
  /** How many times it was installed. */
  installs: number;
  /** When its newest version was published, ISO 8601. */
  updated: string;
  /** The version whose code the site's owner read and vouches for, which the agent may install without asking while it is the newest. */
  vetted?: number;
}

/** A kit as the app's Kits lists it: whether the agent may install its newest version by itself and why, and whether the person asked to be asked first where it otherwise could. */
export interface KitShown extends KitListed {
  leave?: "installed" | "vetted";
  askFirst?: true;
}

/** A kit's files at one version, as the site hands them to an app that installs it: paths from the kit's own folder. */
export interface KitFiles {
  slug: string;
  version: number;
  files: Array<{ path: string; text: string }>;
}

/** A kit as a part has it installed, in its SOURCES.md and the app's record: which version of whose kit, from where. */
export interface KitInstalled {
  slug: string;
  version: number;
  author: string;
  license: License;
  /** Its page on the site. */
  page: string;
}

/** A kit's name as a sentence says it, "the Gridfinity kit" but "the Jar kit", not "the Jar kit kit". */
export const kitNamed = (name: string) => (/\bkit$/i.test(name.trim()) ? name.trim() : `${name.trim()} kit`);

/** Where a kit's page is, under the site's origin. */
export const kitPage = (site: string, slug: string) => `${site}/kits/${slug}`;

/** The line SOURCES.md credits an installed kit with; the app finds an installed kit's version again by it. */
export const kitCredit = (k: KitInstalled) => `- \`${k.slug}/\`: the ${k.slug} kit, version ${k.version}, by ${k.author}, ${k.page} (${k.license})`;

/** The installed kits SOURCES.md credits, read back from the lines `kitCredit` writes. */
export function kitsCredited(sources: string): Array<{ slug: string; version: number }> {
  return [...sources.matchAll(new RegExp(`^- \`(${SLUG})/\`: the \\1 kit, version (\\d+), `, "gm"))].map((m) => ({ slug: m[1]!, version: Number(m[2]) }));
}

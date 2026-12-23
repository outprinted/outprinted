import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * What an app is called and how it looks, as people and machines meet it:
 * the brand.json of its folder, so another app is another folder rather
 * than a change to the code. Every build of the app writes it in as
 * `__APP_BRAND__`, which the code reads where it needs it.
 */
export interface Brand {
  /** The app's name, as people read it. */
  name: string;
  /** The name as machines take it, one word of lower-case letters and digits: its folders, its link scheme, its servers' and its stored choices' names. */
  id: string;
  /** The domain the app is on, where it has one: its site, its downloads, where its reports go. */
  domain?: string;
  /** Who publishes the app, where a system names one: the company in the Windows programs' details. */
  company?: string;
  /** The app's own public repository, where it has one: its source, its releases, its issues, the plugin its people's coding agents install. */
  readonly repo?: string;
  /** The mark beside the name, drawn in the accent's color (currentColor): its SVG's viewBox and what is inside it. */
  logo: { viewBox: string; body: string };
}

/** An SVG file as its viewBox and what is inside it, the way a page draws a logo inline. */
const SVG = /^\s*(?:<\?xml[^>]*\?>\s*)?<svg\b([^>]*)>([\s\S]*)<\/svg>\s*$/;

/**
 * An app's brand, its folder's brand.json: its name, its id, the domain it
 * is on, who publishes it, its repository, and its two drawings, the logo
 * beside the name and the tab's icon, each an SVG
 * file named from the folder. A name that is no text, an id that is not one
 * such word, a drawing that is not there and a logo that is no SVG with a
 * viewBox are refused, naming the key.
 */
export function brandOf(app: string): { brand: Brand; icon: Buffer } {
  const at = join(app, "brand.json");
  let named: { name?: unknown; id?: unknown; domain?: unknown; company?: unknown; repo?: unknown; logo?: unknown; icon?: unknown };
  try {
    named = JSON.parse(readFileSync(at, "utf8"));
  } catch {
    throw new Error(`${at}: no brand: an app's folder says what it is called and how it looks in a brand.json`);
  }
  const name = typeof named.name === "string" ? named.name.trim() : "";
  if (!name) throw new Error(`${at}: name: ${JSON.stringify(named.name)} is no name to show`);
  const id = named.id;
  if (typeof id !== "string" || !/^[a-z][a-z0-9]*$/.test(id)) throw new Error(`${at}: id: ${JSON.stringify(id)} is not one word of lower-case letters and digits, a letter first, which the app's servers, its addresses and the machine's names are named by`);
  const domain = named.domain;
  if (domain !== undefined && (typeof domain !== "string" || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain))) throw new Error(`${at}: domain: ${JSON.stringify(domain)} is no domain name`);
  const company = named.company;
  if (company !== undefined && (typeof company !== "string" || !company.trim())) throw new Error(`${at}: company: ${JSON.stringify(company)} is no name to show`);
  const repo = named.repo;
  if (repo !== undefined && (typeof repo !== "string" || !/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))) throw new Error(`${at}: repo: ${JSON.stringify(repo)} is not a public HTTPS repository URL`);
  const file = (key: "logo" | "icon"): { file: string; bytes: Buffer } => {
    const path = typeof named[key] === "string" ? resolve(app, named[key] as string) : undefined;
    try {
      return { file: path!, bytes: readFileSync(path!) };
    } catch {
      throw new Error(`${at}: ${key}: no file at ${path ?? "(none named)"}`);
    }
  };
  const logo = file("logo");
  const svg = SVG.exec(logo.bytes.toString("utf8"));
  const viewBox = svg && /\bviewBox="([^"]*)"/.exec(svg[1])?.[1];
  if (!svg || !viewBox) throw new Error(`${at}: logo: ${logo.file} is not an SVG with a viewBox`);
  return {
    brand: {
      name,
      id,
      ...(domain ? { domain } : {}),
      ...(typeof company === "string" ? { company: company.trim() } : {}),
      ...(repo ? { repo } : {}),
      logo: { viewBox, body: svg[2].trim() },
    },
    icon: file("icon").bytes,
  };
}

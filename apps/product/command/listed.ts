import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { brandOf } from "@platform/shared/brand.ts";

import { ROOT } from "../runtime/pins.ts";

/** What the app's command and its plugin say of the app wherever they are listed: on npm (build.ts), and in each coding agent's plugins (plugin.ts). */

export const { brand, icon } = brandOf(resolve(import.meta.dirname, ".."));

export const { license, engines } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { license: string; engines: { node: string } };

export const KEYWORDS: readonly string[] = [
  "3d-printing",
  "cad",
  "parametric-cad",
  "text-to-cad",
  "ai-cad",
  "build123d",
  "orcaslicer",
  "bambu-lab",
  "mcp",
  "mcp-server",
  "stl",
  "3mf",
  "step",
  "slicer",
  "local-first",
  "claude-3d-builds",
];

export const homepage = brand.domain && `https://${brand.domain}`;
export const { repo } = brand;

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { desktopVersion, ROOT } from "../runtime/pins.ts";
import { brand } from "./listed.ts";
import { pluginFiles, written } from "./plugin.ts";

/** The plugin as it lies in the repository, where coding agents install it from. */

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

it("is what the brand and this version say, beside a skill, a README and an icon", () => {
  const files = pluginFiles(desktopVersion());
  for (const [path, file] of Object.entries(files)) expect(read(path), `${path}: pnpm write:plugin writes it`).toBe(written(file));
  const there = readdirSync(join(ROOT, "plugin"), { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [join(e.parentPath, e.name).slice(ROOT.length + 1).replaceAll("\\", "/")] : []));
  expect(there.filter((path) => !(path in files)).sort()).toEqual(["plugin/README.md", "plugin/icon.png", `plugin/skills/${brand.id}/SKILL.md`]);
});

it("has an icon a directory takes: a square PNG of 512 pixels or more", () => {
  const icon = readFileSync(join(ROOT, "plugin", "icon.png"));
  expect(icon.subarray(1, 4).toString()).toBe("PNG");
  expect([icon.readUInt32BE(16), icon.readUInt32BE(20)]).toEqual([512, 512]);
});

it("has a skill an agent can load: named as its folder, and described in no more than agents read", () => {
  const [, head] = /^---\n([\s\S]*?)\n---\n/.exec(read(`plugin/skills/${brand.id}/SKILL.md`))!;
  const [name, description, ...more] = head!.split("\n");
  expect(name).toBe(`name: ${brand.id}`);
  expect(description).toMatch(/^description: [^:]{100,1000}$/);
  expect(more).toEqual([]);
});

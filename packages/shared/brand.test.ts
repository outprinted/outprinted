import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { brandOf } from "./brand.ts";

/** An app's folder of its own, with its brand.json and the files beside it. */
function app(brand: unknown, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "app-brand-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, "brand.json"), JSON.stringify(brand));
  return dir;
}

describe("an app's brand.json", () => {
  it("reads another app folder's brand and drawings", () => {
    const logo = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">\n  <rect width="8" height="8"/>\n</svg>\n';
    const { brand, icon } = brandOf(app({ name: "Acme CAD 2", id: "acmecad2", repo: "https://github.com/example/app", logo: "mark.svg", icon: "tab.svg" }, { "mark.svg": logo, "tab.svg": "<svg>tab</svg>" }));
    expect(brand).toEqual({ name: "Acme CAD 2", id: "acmecad2", repo: "https://github.com/example/app", logo: { viewBox: "0 0 8 8", body: '<rect width="8" height="8"/>' } });
    expect(icon.toString("utf8")).toBe("<svg>tab</svg>");
  });

  it("refuses invalid brand.json fields and missing drawings, naming the key", () => {
    expect(() => brandOf(mkdtempSync(join(tmpdir(), "app-brand-")))).toThrow(/brand\.json: no brand/);
    const svg = { "tab.svg": '<svg viewBox="0 0 8 8"><rect/></svg>' };
    expect(() => brandOf(app({ name: "A", id: "a", logo: "mark.png", icon: "tab.svg" }, { ...svg, "mark.png": "\x89PNG" }))).toThrow(/brand\.json: logo: .*mark\.png is not an SVG with a viewBox$/);
    expect(() => brandOf(app({ name: "A", id: "a", logo: "mark.svg", icon: "tab.svg" }, { ...svg, "mark.svg": '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>' }))).toThrow(/brand\.json: logo: /);
    expect(() => brandOf(app({ name: "A", id: "a", logo: "tab.svg", icon: "gone.svg" }, svg))).toThrow(/brand\.json: icon: no file at .*gone\.svg$/);
    expect(() => brandOf(app({ name: " ", id: "a", logo: "tab.svg", icon: "tab.svg" }, svg))).toThrow(/brand\.json: name: /);
    for (const id of [undefined, "", "Acme", "acme-cad", "2d", 42]) expect(() => brandOf(app({ name: "A", id, logo: "tab.svg", icon: "tab.svg" }, svg))).toThrow(/brand\.json: id: /);
    for (const domain of ["https://example.com", "Example.com", "example", "app.example.com/", 42]) expect(() => brandOf(app({ name: "A", id: "a", domain, logo: "tab.svg", icon: "tab.svg" }, svg))).toThrow(/brand\.json: domain: /);
    for (const company of ["", " ", 42]) expect(() => brandOf(app({ name: "A", id: "a", company, logo: "tab.svg", icon: "tab.svg" }, svg))).toThrow(/brand\.json: company: /);
    for (const repo of ["http://github.com/org/repo", "https://github.com/org", "https://github.com/org/repo/", "https://github.com/org/repo/extra", "github.com/org/repo", 42]) {
      expect(() => brandOf(app({ name: "A", id: "a", repo, logo: "tab.svg", icon: "tab.svg" }, svg))).toThrow(/brand\.json: repo: /);
    }
  });
});

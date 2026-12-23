import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { brandOf } from "@platform/shared/brand.ts";
import { builtConstants, isApp } from "./imports";

/** A file of the checkout that Node reads with a line more, where a test names one. */
const reading = vi.hoisted(() => ({ changed: undefined as string | undefined }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
    const read = (fs.readFileSync as (...a: unknown[]) => string | Buffer)(path, ...rest);
    // By its path with `/` between its names, as Windows's paths have `\`.
    return reading.changed && String(path).replaceAll("\\", "/").endsWith(reading.changed) ? Buffer.concat([Buffer.from(read), Buffer.from("\n")]) : read;
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});

const APP = join(import.meta.dirname, "..", "apps", "product");

describe("the brand the build writes in (an app's brand.json)", () => {
  it("reads the app's brand.json, logo SVG, tab icon, and build constants", () => {
    const { brand, icon } = brandOf(APP);
    const named = JSON.parse(readFileSync(join(APP, "brand.json"), "utf8")) as { name: string; id: string; domain: string; company: string; repo?: string; logo: string; icon: string };
    const logo = readFileSync(join(APP, named.logo), "utf8");
    expect(brand).toEqual({
      name: named.name,
      id: named.id,
      domain: named.domain,
      company: named.company,
      ...(named.repo ? { repo: named.repo } : {}),
      logo: { viewBox: expect.any(String), body: expect.any(String) },
    });
    expect([logo.includes(`viewBox="${brand.logo.viewBox}"`), logo.includes(brand.logo.body)]).toEqual([true, true]);
    expect(icon.equals(readFileSync(join(APP, named.icon)))).toBe(true);
    expect(builtConstants(APP)).toEqual({ __APP_ENGINE__: expect.stringMatching(/^[0-9a-f]{12}$/), __APP_BRAND__: brand });
  });
});

describe("an app's folder", () => {
  it("is one that holds a brand.json", () => {
    expect([isApp(APP), isApp(join(APP, "..", ".."))]).toEqual([true, false]);
  });
});

describe("the geometry code the engine keeps its answers by (__APP_ENGINE__)", () => {
  const engineCode = async (changed?: string) => {
    reading.changed = changed;
    try {
      vi.resetModules();
      return (await import("./imports")).builtConstants(APP).__APP_ENGINE__;
    } finally {
      reading.changed = undefined;
    }
  };

  it.each(["engine/core/picture.cpp", "engine/cad/measure.cpp", "agpl/main.cpp"])("changes with %s alone, the C++ of the engine or agpl, so an answer the engine made before is not read", async (file) => {
    const before = await engineCode();
    expect(await engineCode()).toBe(before);
    expect(await engineCode(file)).not.toBe(before);
  });
});

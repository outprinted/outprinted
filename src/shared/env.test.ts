import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostAnswered } from "@platform/shared/hosts.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Desktop user-level .env loading: `~/.<id>/.env` beside APP_DOCS is loaded
 * without overriding variables already set, so the hosts it names are answered.
 */

const dirs: string[] = [];
const originalDocs = process.env.APP_DOCS;
const originalRoot = process.env.APP_ROOT;
const originalHosts = process.env.APP_HOSTS;

function restoreEnv(key: "APP_DOCS" | "APP_ROOT" | "APP_HOSTS", value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  restoreEnv("APP_DOCS", originalDocs);
  restoreEnv("APP_ROOT", originalRoot);
  restoreEnv("APP_HOSTS", originalHosts);
  vi.resetModules();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("desktop user-level .env loading", () => {
  it("loads APP_HOSTS from the parent folder of APP_DOCS when ROOT has no .env", async () => {
    const base = mkdtempSync(join(tmpdir(), "cad-env-test-"));
    dirs.push(base);
    const rootDir = join(base, "store", "native", "v1");
    const docsDir = join(base, "documents");
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(base, ".env"), "APP_HOSTS=machine.tailnet.ts.net,.ts.net\n", "utf8");

    process.env.APP_ROOT = rootDir;
    process.env.APP_DOCS = docsDir;
    delete process.env.APP_HOSTS;

    vi.resetModules();
    await import("./env");

    expect(process.env.APP_HOSTS).toBe("machine.tailnet.ts.net,.ts.net");
    expect(hostAnswered("machine.tailnet.ts.net:47123")).toBe(true);
    expect(hostAnswered("phone.tailnet.ts.net")).toBe(true);
    expect(hostAnswered("evil.example")).toBe(false);
  });

  it("lets ROOT/.env and existing process env win over the parent of APP_DOCS", async () => {
    const base = mkdtempSync(join(tmpdir(), "cad-env-precedence-"));
    dirs.push(base);
    const rootDir = join(base, "store", "native", "v1");
    const docsDir = join(base, "documents");
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(rootDir, ".env"), "APP_HOSTS=from-root.example\n", "utf8");
    writeFileSync(join(base, ".env"), "APP_HOSTS=from-user.example\n", "utf8");

    process.env.APP_ROOT = rootDir;
    process.env.APP_DOCS = docsDir;
    delete process.env.APP_HOSTS;

    vi.resetModules();
    await import("./env");
    expect(process.env.APP_HOSTS).toBe("from-root.example");

    process.env.APP_HOSTS = "from-process.example";
    vi.resetModules();
    await import("./env");
    expect(process.env.APP_HOSTS).toBe("from-process.example");
  });
});

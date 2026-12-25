import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * What the release publishes over the network is asked again where it fails
 * (retry.sh), and the source archives' upload may run twice
 * (publish-sources.sh): against a stand-in `gh`, which answers each
 * call by the next line of `answers` and keeps what it was asked in `asked`.
 */
const ROOT = join(import.meta.dirname, "..", "..");
const DROPPED = "echo 'error connecting to api.github.com' >&2; exit 1";
const NO_RELEASE = "printf 'HTTP/2.0 404 Not Found\\r\\n\\r\\n{}'; exit 1";
const A_RELEASE = "printf 'HTTP/2.0 200 OK\\r\\n\\r\\n{}'";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "retry-"));
  mkdirSync(join(dir, "source"));
  writeFileSync(join(dir, "source", "SHA256SUMS"), "");
  writeFileSync(join(dir, "asked"), "");
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash\necho "$*" >> "${dir}/asked"\neval "$(sed -n "$(wc -l < "${dir}/asked")p" "${dir}/answers")"\n`);
  chmodSync(join(dir, "gh"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function published(answers: string[], cwd = ROOT) {
  writeFileSync(join(dir, "answers"), answers.join("\n"));
  const ran = spawnSync("bash", [join(ROOT, "scripts/release/retry.sh"), "bash", join(ROOT, "scripts/release/publish-sources.sh"), "v1.2.3", join(dir, "source")], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, RETRY_PAUSE: "0" },
  });
  return { status: ran.status, said: ran.stdout + ran.stderr, asked: readFileSync(join(dir, "asked"), "utf8").trim().split("\n") };
}

describe("a release's source archives", () => {
  it("are published though GitHub was not reached at first", () => {
    const { status, asked } = published([DROPPED, DROPPED, NO_RELEASE, "true"]);
    expect(status).toBe(0);
    expect(asked.map((a) => a.split(" ")[0])).toEqual(["api", "api", "api", "release"]);
    expect(asked.at(-1)?.split(" ").slice(0, 2).join(" ")).toBe("release create");
  });

  it("replace those of a release already made, as where its upload was cut off", () => {
    const { status, asked } = published([NO_RELEASE, DROPPED, A_RELEASE, "true"]);
    expect(status).toBe(0);
    expect(asked.filter((a) => a.startsWith("release")).map((a) => a.split(" ").slice(0, 2).join(" "))).toEqual(["release create", "release upload"]);
  });

  it("require an existing tag when published onto the app's own repository", () => {
    mkdirSync(join(dir, "apps", "product"), { recursive: true });
    writeFileSync(join(dir, "apps", "product", "brand.json"), JSON.stringify({ repo: "https://github.com/example/app" }));
    const { status, asked } = published([NO_RELEASE, "true"], dir);
    expect(status).toBe(0);
    expect(asked.at(-1)).toContain("--verify-tag");
    expect(asked.at(-1)).toContain("--repo example/app");
  });

  it("fail the release, with what GitHub said, where it is never reached", () => {
    const { status, said, asked } = published(Array<string>(5).fill(DROPPED));
    expect(status).toBe(1);
    expect(asked).toHaveLength(5);
    expect(said).toContain("error connecting to api.github.com");
  });
});

it("retry.sh ends with the command's own status", () => {
  const ran = spawnSync("bash", ["scripts/release/retry.sh", "bash", "-c", "exit 7"], { cwd: ROOT, env: { ...process.env, RETRY_PAUSE: "0" } });
  expect(ran.status).toBe(7);
});

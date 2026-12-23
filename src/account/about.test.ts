import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { brand } from "../shared/built";
import { ABOUT } from "./about";

/**
 * `/api/about` as Settings' About reads it: brand name, version, site links for
 * terms/privacy/notices, repository, and live desktop launcher status when `APP_DESKTOP` is set.
 */

interface Answer {
  name: string;
  version: string;
  desktop?: { app?: string; system?: string; runs?: string };
  links?: { terms: string; privacy: string; notices: string };
  source?: string;
}

describe("the About page's answer", () => {
  it("omits desktop fields outside the desktop app and returns the site's legal and notice links and the repository", async () => {
    vi.stubEnv("APP_DESKTOP", "");
    try {
      const about = (await (await ABOUT.GET()).json()) as Answer & Record<string, unknown>;
      const { name, domain, repo } = brand();
      expect(about.name).toBe(name);
      expect(typeof about.version).toBe("string");
      expect(about.desktop).toBeUndefined();
      expect(about.links).toEqual(
        domain
          ? {
              terms: `https://${domain}/terms`,
              privacy: `https://${domain}/privacy`,
              notices: `https://${domain}/notices`,
            }
          : undefined,
      );
      expect(about.source).toBe(repo);
      expect(about.legal).toBeUndefined();
      expect(about.notices).toBeUndefined();
      expect(about.agpl).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads current desktop launcher status, asked again as it changes", async () => {
    let app = "0.3.1";
    const launcher = createServer((request, response) => {
      response.writeHead(request.url === "/desktop?key=k" ? 200 : 401, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          app,
          system: "linux-x64",
          runs: { on: "wsl", title: "WSL (Ubuntu)", places: [{ id: "win", title: "Windows" }, { id: "wsl", title: "WSL (Ubuntu)" }] },
        }),
      );
    });
    await new Promise<void>((resolve) => launcher.listen(0, "127.0.0.1", resolve));
    try {
      vi.stubEnv("APP_DESKTOP", `http://127.0.0.1:${(launcher.address() as AddressInfo).port}/desktop?key=k`);
      const first = (await (await ABOUT.GET()).json()) as Answer;
      expect(first.desktop).toEqual({
        app: "0.3.1",
        system: "linux-x64",
        runs: "WSL (Ubuntu)",
      });
      app = "0.3.2";
      expect(((await (await ABOUT.GET()).json()) as Answer).desktop?.app).toBe("0.3.2");
    } finally {
      vi.unstubAllEnvs();
      launcher.close();
    }
  });
});

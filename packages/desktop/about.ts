import { brand } from "@platform/shared/built.ts";
import { json } from "@platform/shared/response.ts";
import type { DesktopApp } from "./client.ts";
import type { AboutInfo } from "./protocol.ts";

/**
 * `/api/about` handler factory: returns brand name, built version/commit,
 * live desktop launcher status when running inside the desktop shell, site
 * legal/notice links when the brand defines a domain, and its repository.
 */
export function aboutRoute(opts: { version: () => string | undefined; desktop: () => Promise<DesktopApp | undefined> }) {
  return {
    GET: async () => {
      const { name, domain, repo } = brand();
      const d = await opts.desktop();
      const body: AboutInfo = {
        name,
        version: opts.version() ?? "",
        ...(d
          ? {
              desktop: {
                app: d.app,
                system: d.system,
                ...(d.runs && d.runs.places.length > 1 ? { runs: d.runs.title } : {}),
              },
            }
          : {}),
        ...(domain
          ? {
              links: {
                terms: `https://${domain}/terms`,
                privacy: `https://${domain}/privacy`,
                notices: `https://${domain}/notices`,
              },
            }
          : {}),
        ...(repo ? { source: repo } : {}),
      };
      return json(body);
    },
  };
}

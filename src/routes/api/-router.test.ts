import { describe, expect, it } from "vitest";
import { handleApi } from "./router";

/**
 * `/api/*` router path decoding: malformed percent-encoding in document or
 * parameter path segments returns HTTP 400 rather than throwing `URIError`.
 */
describe("api router path decoding", () => {
  it("returns 400 on malformed percent-encoding in the document id or dynamic segment", async () => {
    for (const path of ["/api/session/%E0%A4%A/mesh", "/api/session/%E0%A4%A/events", "/api/session/doc-1/mesh/%ZZ", "/api/session/doc-1/media/%ZZ", "/api/kits/%ZZ"]) {
      const response = await handleApi(new Request(`http://127.0.0.1:47123${path}`));
      expect(response.status, path).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "malformed percent-encoding in path" });
    }
  });
});

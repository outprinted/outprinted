import { describe, expect, it } from "vitest";
import { claim } from "./limits";

function slot(work: Parameters<typeof claim>[0]): () => void {
  const c = claim(work);
  if (!("release" in c)) throw new Error(`no ${work} slot free`);
  return c.release;
}

describe("the concurrency ceiling", () => {
  it("hands out slots up to the limit and then 429s", () => {
    const a = slot("check");
    const b = slot("check");
    const c = claim("check");
    expect("response" in c).toBe(true);
    if ("response" in c) {
      expect(c.response.status).toBe(429);
      expect(c.response.headers.get("retry-after")).toBe("5");
    }
    a();
    slot("check")();
    b();
  });

  it("counts each kind of work separately, and releases only once", () => {
    const s = slot("check");
    const t = slot("check");
    expect("response" in claim("check")).toBe(true);
    slot("render")();
    t();
    t();
    // Two releases gave back one slot, not two.
    const again = slot("check");
    expect("response" in claim("check")).toBe(true);
    again();
    s();
  });
});

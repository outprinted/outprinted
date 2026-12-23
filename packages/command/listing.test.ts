import { describe, expect, it } from "vitest";
import { aListing } from "./app.testing.ts";
import { type Ask, listingOf, takeListing } from "./listing.ts";

/** What a server says of itself, asked of it and kept: which sessions it opens, and which files are such a listing. */

const SAID = aListing("1.0.0", ["measure"]);

/** A server that says what `SAID` has, and opens sessions of `versions`, another asked of it answered with the first. */
const server =
  (versions: readonly string[]): Ask =>
  async ({ method, params }) => {
    if (method === "initialize") return { ...SAID.session[method], protocolVersion: versions.includes(params?.protocolVersion as string) ? params!.protocolVersion : versions[0] };
    const answers = params?._meta ? SAID.alone : SAID.session;
    return answers[method]!;
  };

describe("a server's listing", () => {
  it("is what it answers in each way of asking, with the sessions it opens as they are asked for", async () => {
    expect(await takeListing(server(["2025-11-25", "2025-06-18"]), { version: "1.0.0", origin: SAID.origin })).toEqual(SAID);
    expect((await takeListing(server(["2025-03-26"]), { version: "1.0.0", origin: SAID.origin })).sessions).toEqual(["2025-03-26"]);
    await expect(takeListing(server(["2020-01-01"]), { version: "1.0.0", origin: SAID.origin })).rejects.toThrow(/opens a session of none of/);
  });

  it("is read again from where it was kept, and nothing else is taken for one", () => {
    expect(listingOf(JSON.parse(JSON.stringify(SAID)) as Record<string, unknown>)).toEqual(SAID);
    const { "tools/list": _, ...session } = SAID.session;
    for (const other of [{}, { ...SAID, version: 1 }, { ...SAID, sessions: [] }, { ...SAID, session }, { ...SAID, alone: null }]) expect(listingOf(other as Record<string, unknown>)).toBeUndefined();
  });
});

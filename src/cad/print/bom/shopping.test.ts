import { describe, expect, it } from "vitest";
import { deleteDocument, getSession, mutateCode, setTitle } from "../../../document/session";
import { cannotRender } from "../../../engine/build/runner";
import { installed } from "../../../testing/restart";
import { block, py } from "../../build123d/programs.testing";
import { dropStock, readInventory } from "../inventory/store";
import { hasListing, orderShoppingItem, pickListing, receiveShoppingItem, setListingVerdict, setPurchase, shoppingSummary } from "./shopping";

await installed();

describe.skipIf(cannotRender())("cross-project shopping rollup", () => {
  it("aggregates pending parts across documents, marks buy projects ordered, and clears them when received into inventory", async () => {
    const tag = `shop-${Date.now()}`;
    const magnet = `Disc magnet 5 × 3 mm ${tag}`;
    const insert = `M3 Heat-set Insert ${tag}`;
    const s1 = await getSession(`${tag}-1`);
    const s2 = await getSession(`${tag}-2`);
    try {
      await setTitle(s1, "Planetary Gearbox");
      await setTitle(s2, "Magnetic Lid Box");
      await mutateCode(
        s1,
        () => py(`for _ in range(2):\n    echo(bom=${JSON.stringify(magnet)}, url="https://shop.example/mag", price=0.5)\necho(bom=${JSON.stringify(insert)})\nshow(${block(12)})`),
        "write gearbox",
      );
      await mutateCode(
        s2,
        () => py(`echo(bom=${JSON.stringify(magnet)})\nshow(${block(10)})`),
        "write lid box",
      );
      await setPurchase(s1, magnet, "shipping");

      const before = await shoppingSummary();
      const magRow = before.items.find((i) => i.name === magnet);
      const insRow = before.items.find((i) => i.name === insert);
      expect(magRow).toMatchObject({ name: magnet, totalCount: 3, status: "buy", url: "https://shop.example/mag", price: 0.5 });
      expect(magRow?.projects).toHaveLength(2);
      expect(magRow?.projects.find((p) => p.id === s1.id)?.status).toBe("shipping");
      expect(magRow?.projects.find((p) => p.id === s2.id)?.status).toBe("buy");
      expect(insRow).toMatchObject({ name: insert, totalCount: 1, status: "buy" });
      expect(before.toSpendUsd).toBeGreaterThanOrEqual(0.5);
      expect(before.unpricedToBuyCount).toBeGreaterThanOrEqual(1);

      // Mark ordered transitions only the "buy" project for magnet to "shipping".
      const ordered = await orderShoppingItem(magnet, [s1.id, s2.id]);
      const orderedMag = ordered.items.find((i) => i.name === magnet);
      expect(orderedMag?.status).toBe("shipping");
      expect(orderedMag?.projects.every((p) => p.status === "shipping")).toBe(true);

      const after = await receiveShoppingItem(magnet, 3, [s1.id, s2.id]);
      expect(after.items.find((i) => i.name === magnet)).toBeUndefined();
      const inv = (await readInventory()).find((i) => i.name === magnet);
      expect(inv?.amount).toEqual({ n: 3 });
      if (inv) await dropStock(inv.id);
    } finally {
      await deleteDocument(s1.id);
      await deleteDocument(s2.id);
    }
  });

  it("keeps price and pack paired per active listing across projects and validates listing picks", async () => {
    const tag = `pack-${Date.now()}`;
    const screwName = `M4x16 SHCS ${tag}`;
    const s1 = await getSession(`${tag}-1`);
    const s2 = await getSession(`${tag}-2`);
    try {
      await setTitle(s1, "Pack Project");
      await setTitle(s2, "Unit Project");
      await mutateCode(
        s1,
        () =>
          py(`base = ${block(20)}
s = fastener(
    "shcs",
    "M4",
    16,
    [Pos(0, 0, 0), Pos(6, 0, 0)],
    label=${JSON.stringify(screwName)},
    price=6.99,
    pack=100,
    listings=[
        {"id": "bulk", "market": "Amazon", "url": "https://amazon.example/bulk", "price": 6.99, "pack": 100},
        {"id": "single", "market": "Local", "url": "https://local.example/each", "price": 0.25},
    ],
)
show(Compound(children=[base, s]))`),
        "write pack project",
      );
      await mutateCode(
        s2,
        () =>
          py(`base = ${block(20)}
s = fastener("shcs", "M4", 16, Pos(0, 0, 0), label=${JSON.stringify(screwName)})
show(Compound(children=[base, s]))`),
        "write unpriced project",
      );

      expect(hasListing(s1, screwName, "single")).toBe(true);
      expect(hasListing(s1, screwName, "nonexistent")).toBe(false);

      // Picking the per-unit listing must NOT inherit the primary 100-pack size.
      await pickListing(s1, screwName, "single");
      await setListingVerdict(s1, screwName, "single", "approved");
      const summary = await shoppingSummary();
      const row = summary.items.find((i) => i.name === screwName);
      expect(row).toMatchObject({ name: screwName, totalCount: 3, price: 0.25 });
      expect(row?.pack).toBeUndefined();
    } finally {
      await deleteDocument(s1.id);
      await deleteDocument(s2.id);
    }
  });
});

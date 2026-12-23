import { afterEach, describe, expect, it } from "vitest";
import { changeSetup } from "../../store/setup";
import { readKv } from "../../store/store";
import { filamentProfileNow, PRINTER_CHOSEN, printerNow, resolvedBambuSendMode } from "./chosen";

const pickOf = (body: unknown) => PRINTER_CHOSEN.POST({ request: new Request("http://app.test/api/printer/chosen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });

afterEach(() => void changeSetup(({ printer: _, filamentProfile: _f, bambuSendMode: _m, ...rest }) => rest));

describe("the person's printer", () => {
  it("is the default, assumed, until they pick one; then theirs, kept beside the documents for every browser", async () => {
    expect(printerNow()).toMatchObject({ printer: { name: "Bambu Lab A1 0.4 nozzle" }, assumed: true });
    expect(await (await PRINTER_CHOSEN.GET()).json()).toEqual({ picked: null, assumed: "Bambu Lab A1 0.4 nozzle" });

    const picked = await pickOf({ name: "Bambu Lab P1S 0.4 nozzle" });
    expect(await picked.json()).toEqual({ picked: { name: "Bambu Lab P1S 0.4 nozzle" }, assumed: "Bambu Lab A1 0.4 nozzle" });
    const now = printerNow();
    expect(now).toMatchObject({ printer: { make: "Bambu Lab", model: "P1S", bed: [256, 256, 250] } });
    expect(now && "assumed" in now).toBe(false);
    expect(JSON.parse(readKv("setup")!).printer).toEqual({ name: "Bambu Lab P1S 0.4 nozzle" });
  });

  it("is another printer by its bed alone, where the list has not got it", async () => {
    const picked = await pickOf({ bed: [180, 180, 180] });
    expect(await picked.json()).toEqual({ picked: { bed: [180, 180, 180] }, assumed: "Bambu Lab A1 0.4 nozzle" });
    expect(printerNow()).toEqual({ printer: { name: "Another printer", bed: [180, 180, 180] } });
    // A bed of a typing slip, or of none, is refused, and the pick stays.
    for (const bed of [[18, 180, 180], [180, 180], [180, 180, 1e6], ["180", 180, 180]]) expect((await pickOf({ bed })).status).toBe(400);
    expect(printerNow()).toEqual({ printer: { name: "Another printer", bed: [180, 180, 180] } });
  });

  it("is refused where it is none of the list, and nothing changes", async () => {
    const refused = await pickOf({ name: "Bambu Lab X9 0.4 nozzle" });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, expect.stringMatching(/^name is one of "Bambu Lab A1 0\.4 nozzle", /)]);
    expect((await pickOf(null)).status).toBe(400);
    expect(printerNow()).toMatchObject({ printer: { name: "Bambu Lab A1 0.4 nozzle" }, assumed: true });
  });

  it("stores and clears the Bambu filament profile preference (generic, bambu, auto)", async () => {
    expect(filamentProfileNow()).toBe("auto");
    const generic = await pickOf({ filamentProfile: "generic" });
    expect(generic.status).toBe(200);
    expect(await generic.json()).toEqual({ picked: null, assumed: "Bambu Lab A1 0.4 nozzle", filamentProfile: "generic" });
    expect(filamentProfileNow()).toBe("generic");
    expect(JSON.parse(readKv("setup")!).filamentProfile).toBe("generic");

    const backAuto = await pickOf({ filamentProfile: "auto" });
    expect(backAuto.status).toBe(200);
    expect(await backAuto.json()).toEqual({ picked: null, assumed: "Bambu Lab A1 0.4 nozzle" });
    expect(filamentProfileNow()).toBe("auto");

    expect((await pickOf({ filamentProfile: "silk" })).status).toBe(400);
  });

  it("stores and clears the Bambu print delivery mode (connect, lan, auto)", async () => {
    expect(resolvedBambuSendMode(true)).toBe("connect");
    expect(resolvedBambuSendMode(false)).toBe("lan");

    const lan = await pickOf({ bambuSendMode: "lan" });
    expect(lan.status).toBe(200);
    expect(await lan.json()).toEqual({ picked: null, assumed: "Bambu Lab A1 0.4 nozzle", bambuSendMode: "lan" });
    expect(resolvedBambuSendMode(true)).toBe("lan");

    const connect = await pickOf({ bambuSendMode: "connect" });
    expect(connect.status).toBe(200);
    expect(await connect.json()).toEqual({ picked: null, assumed: "Bambu Lab A1 0.4 nozzle", bambuSendMode: "connect" });
    expect(resolvedBambuSendMode(true)).toBe("connect");
    expect(resolvedBambuSendMode(false)).toBe("lan");

    const backAuto = await pickOf({ bambuSendMode: "auto" });
    expect(backAuto.status).toBe(200);
    expect(await backAuto.json()).toEqual({ picked: null, assumed: "Bambu Lab A1 0.4 nozzle" });
    expect(resolvedBambuSendMode(true)).toBe("connect");

    expect((await pickOf({ bambuSendMode: "cloud" })).status).toBe(400);
  });
});

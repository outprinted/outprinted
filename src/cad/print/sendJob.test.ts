import { existsSync, readFileSync, rmSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vitest";
import { getSession, mutateCode } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { installed } from "../../testing/restart";
import { block, py } from "../build123d/programs.testing";
import { bambuConnectStatus } from "./bambu/connect";
import { PRINT_OBJECTS, SEND } from "./routes";
import { dismissPrintJob, getPrintJob, listPrintJobs, SEND_PRINT } from "./sendJob";
import { wholeSlice } from "./jobs.testing";
import { cannotSlice, sliceOf } from "./slice";
import { changeSetup } from "../../store/setup";

/**
 * Unit and integration checks for `send_print` schema and the
 * `/api/session/$id/print/send` confirmation boundary, including Bambu Connect
 * staging and `.gcode.3mf` handoff.
 */

await installed();

describe("send_print command and confirmation route", () => {
  it("accepts single-spool and multi-spool arguments cleanly in its schema", () => {
    expect(SEND_PRINT.schema.parse({ spool: "1" })).toEqual({ plate: 1, spool: "1" });
    expect(SEND_PRINT.schema.parse({ plate: 2, spools: ["1", "A2"], bed_leveling: false, timelapse: true })).toEqual({
      plate: 2,
      spools: ["1", "A2"],
      bed_leveling: false,
      timelapse: true,
    });
    expect(() => SEND_PRINT.schema.parse({ plate: 0 })).toThrow();
  });

  it("returns undefined/empty for unknown staged print jobs and 404 on dismiss", () => {
    expect(getPrintJob("missing-doc", "missing-id")).toBeUndefined();
    expect(listPrintJobs("missing-doc")).toEqual([]);
    expect(dismissPrintJob("missing-doc", "missing-id")).toEqual({ error: "no such staged print job", status: 404 });
  });

  it("lists empty jobs on GET without id and requires id on DELETE", async () => {
    const noopOpen = async () => {
      throw new Error("should not open");
    };
    const listRes = await SEND.GET({
      request: new Request("http://127.0.0.1/api/session/doc-1/print/send"),
      params: { id: "doc-1" },
      open: noopOpen,
    });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ ok: true, jobs: [], runs: [] });

    const delRes = await SEND.DELETE({
      request: new Request("http://127.0.0.1/api/session/doc-1/print/send"),
      params: { id: "doc-1" },
      open: noopOpen,
    });
    expect(delRes.status).toBe(400);
  });
});

describe.skipIf(cannotRender() || !!cannotSlice())("Bambu Connect end-to-end staging and handoff", () => {
  it("stages and exports a sliced .gcode.3mf for Bambu Connect on supported OSes, or refuses cleanly on native Linux", async () => {
    const s = await getSession(`send-connect-${Date.now()}`);
    await mutateCode(s, () => py(`show(${block(15)})`), "build small test cube");

    const stageRes = await SEND.POST({
      request: new Request(`http://127.0.0.1/api/session/${s.id}/print/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plate: 1, mode: "connect" }),
      }),
      params: { id: s.id },
      open: async () => s,
    });

    if (!bambuConnectStatus().supported) {
      expect(stageRes.status).toBe(400);
      const errBody = (await stageRes.json()) as { ok: boolean; error: string };
      expect(errBody.ok).toBe(false);
      expect(errBody.error).toContain("Developer Mode");
      return;
    }

    expect(stageRes.status).toBe(200);
    const staged = (await stageRes.json()) as { ok: boolean; job: { id: string; mode: string; status: string } };
    expect(staged.ok).toBe(true);
    expect(staged.job.mode).toBe("connect");
    expect(staged.job.status).toBe("draft");

    // Confirmation without x-print-confirm header is rejected.
    const unconfirmed = await SEND.POST({
      request: new Request(`http://127.0.0.1/api/session/${s.id}/print/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ draftId: staged.job.id, mode: "connect" }),
      }),
      params: { id: s.id },
      open: async () => s,
    });
    expect(unconfirmed.status).toBe(400);

    // Explicit confirmation slices plate 1 into a .gcode.3mf and returns the bambu-connect:// URI.
    const confirmRes = await SEND.POST({
      request: new Request(`http://127.0.0.1/api/session/${s.id}/print/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-print-confirm": "1" },
        body: JSON.stringify({ draftId: staged.job.id, mode: "connect" }),
      }),
      params: { id: s.id },
      open: async () => s,
    });
    expect(confirmRes.status).toBe(200);
    const confirmed = (await confirmRes.json()) as {
      ok: boolean;
      job: { status: string; mode: string; connectUrl?: string; connectPath?: string };
    };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.job.status).toBe("opened");
    expect(confirmed.job.mode).toBe("connect");
    expect(confirmed.job.connectUrl).toMatch(/^bambu-connect:\/\/import-file\?path=.+&version=1\.0\.0$/);
    expect(confirmed.job.connectPath).toBeTruthy();

    // Verify the staged .gcode.3mf exists and is a valid ZIP containing Metadata/plate_1.gcode.
    const localFile = confirmed.job.connectPath!.replace(/^C:\\Users\\/i, "/mnt/c/Users/").replace(/\\/g, "/");
    onTestFinished(() => rmSync(localFile, { force: true }));
    expect(existsSync(localFile)).toBe(true);
    const bytes = readFileSync(localFile);
    expect(bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    expect(bytes.includes(Buffer.from("Metadata/plate_1.gcode"))).toBe(true);
  });

  it("slices dual-nozzle H2D, H2D Pro, and X2D profiles cleanly in OrcaSlicer and lists plate objects", async () => {
    const s = await getSession(`dual-nozzle-${Date.now()}`);
    await mutateCode(s, () => py(`show(${block(12)})`), "build cube for dual-nozzle check");
    onTestFinished(() => {
      changeSetup(({ printer: _, ...rest }) => rest);
    });

    for (const name of ["Bambu Lab H2D 0.4 nozzle", "Bambu Lab H2D Pro 0.4 nozzle", "Bambu Lab X2D 0.4 nozzle"]) {
      changeSetup((prev) => ({ ...prev, printer: { name } }));
      expect(wholeSlice(await sliceOf(s)).printer).toBe(name);
    }

    const objsRes = await PRINT_OBJECTS.GET({
      request: new Request(`http://127.0.0.1/api/session/${s.id}/print/objects?plate=1`),
      params: { id: s.id },
      open: async () => s,
    });
    expect(objsRes.status).toBe(200);
    const objs = (await objsRes.json()) as { ok: boolean; objects: Array<{ id: number; name: string }> };
    expect(objs.ok).toBe(true);
    expect(Array.isArray(objs.objects)).toBe(true);
  }, 60_000);
});

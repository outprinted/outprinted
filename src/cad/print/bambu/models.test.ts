import { describe, expect, it } from "vitest";
import {
  bambuModelSpecFromSerial,
  bambuProjectFileUrl,
  bambuRemotePath,
  buildProjectAmsFields,
} from "./models";

/** Unit tests for Bambu Lab hardware registry, URL/upload routing, and `ams_mapping2` encoding. */

describe("bambu models registry", () => {
  it("resolves single-nozzle, dual-nozzle, and next-gen serial prefixes", () => {
    expect(bambuModelSpecFromSerial("03919D000001")?.model).toBe("Bambu Lab A1");
    expect(bambuModelSpecFromSerial("09300A000001")).toMatchObject({ model: "Bambu Lab H2S", nozzles: 1, usesAmsMapping2: true, uploadDir: "/" });
    expect(bambuModelSpecFromSerial("09400A000001")).toMatchObject({ model: "Bambu Lab H2D", nozzles: 2, usesAmsMapping2: true, dualExternalTrays: true, uploadDir: "/" });
    expect(bambuModelSpecFromSerial("23900A000001")).toMatchObject({ model: "Bambu Lab H2D Pro", nozzles: 2, dualExternalTrays: true });
    expect(bambuModelSpecFromSerial("22E00A000001")).toMatchObject({ model: "Bambu Lab P2S", usesAmsMapping2: true, uploadDir: "/cache", cameraTransport: "rtsps-322" });
    expect(bambuModelSpecFromSerial("26A00A000001")?.model).toBe("Bambu Lab A2L");
    expect(bambuModelSpecFromSerial("31B00A000001")).toMatchObject({ model: "Bambu Lab H2C", nozzles: 2 });
    expect(bambuModelSpecFromSerial("20P00A000001")).toMatchObject({ model: "Bambu Lab X2D", nozzles: 2 });
    expect(bambuModelSpecFromSerial("32X00A000001")).toMatchObject({ model: "Bambu Lab H3C", hasAms3h: true });
  });

  it("picks model-appropriate upload directories and project_file URL schemes", () => {
    expect(bambuRemotePath("03919D0001", "part_p1.gcode.3mf")).toBe("/cache/part_p1.gcode.3mf");
    expect(bambuProjectFileUrl("03919D0001", "/cache/part_p1.gcode.3mf")).toBe("ftp:///cache/part_p1.gcode.3mf");
    expect(bambuProjectFileUrl("00M00A0001", "/cache/part_p1.gcode.3mf")).toBe("file:///sdcard/cache/part_p1.gcode.3mf");
    expect(bambuRemotePath("09300A0001", "part_p1.gcode.3mf")).toBe("/part_p1.gcode.3mf");
    expect(bambuProjectFileUrl("09300A0001", "/part_p1.gcode.3mf")).toBe("ftp:///part_p1.gcode.3mf");
  });

  it("encodes regular AMS, AMS-HT, AMS-3H, unused, and dual external trays into ams_mapping2", () => {
    const fields = buildProjectAmsFields("32X00A000001", [-1, 0, 6, 28, 36, 128, 254, 255]);
    expect(fields.use_ams).toBe(true);
    expect(fields.ams_mapping2).toEqual([
      { ams_id: 255, slot_id: 255 },
      { ams_id: 0, slot_id: 0 },
      { ams_id: 1, slot_id: 2 },
      { ams_id: 32, slot_id: 0 },
      { ams_id: 32, slot_id: 8 },
      { ams_id: 128, slot_id: 0 },
      { ams_id: 254, slot_id: 0 },
      { ams_id: 255, slot_id: 0 },
    ]);
  });

  it("includes ams_mapping2 on H2/P2S/H2D even for external trays, and omits it on A1/P1S", () => {
    expect(buildProjectAmsFields("03919D0001", [1, -1])).toEqual({ use_ams: true, ams_mapping: [1, -1] });
    expect(buildProjectAmsFields("03919D0001", [254])).toEqual({ use_ams: false });
    expect(buildProjectAmsFields("09400A0001", [254, 255])).toEqual({
      use_ams: false,
      ams_mapping: [254, 255],
      ams_mapping2: [
        { ams_id: 254, slot_id: 0 },
        { ams_id: 255, slot_id: 0 },
      ],
    });
  });
});

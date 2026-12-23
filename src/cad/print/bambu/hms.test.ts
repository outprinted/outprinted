import { describe, expect, it } from "vitest";
import { decodeHmsEntry, decodeHmsList, formatHmsSummary, HMS_MQTT_VERIFY_FAILED } from "./hms";

/** Unit tests for Bambu HMS error code formatting, table decoding, and unknown-code fallback. */

describe("bambu HMS decoder", () => {
  it("decodes authorization control refusal and known filament/AMS/thermal faults", () => {
    const verify = decodeHmsEntry(0x05000500, 0x00010007);
    expect(verify.code.replace(/-/g, "_")).toBe(HMS_MQTT_VERIFY_FAILED);
    expect(verify).toMatchObject({ code: "0500-0500-0001-0007", severity: "fatal", module: "System & Security" });
    expect(verify.message).toMatch(/Authorization Control/i);

    // Secondary AMS unit 0702 inherits 0700 lookup text while keeping its module label.
    const amsRunout = decodeHmsEntry(0x07022000, 0x00020001);
    expect(amsRunout).toMatchObject({ code: "0702-2000-0002-0001", severity: "serious", module: "AMS 3" });
    expect(amsRunout.message).toMatch(/run out/i);
  });

  it("falls back cleanly to module and severity for unrecognized codes and deduplicates lists", () => {
    const unknown = decodeHmsEntry(0x03009999, 0x000100aa);
    expect(unknown).toEqual({
      code: "0300-9999-0001-00AA",
      severity: "fatal",
      module: "Motion & Heating",
      message: "Motion & Heating fatal alert (0300-9999-0001-00AA)",
    });

    const list = decodeHmsList([
      { attr: 0x05000500, code: 0x00010007 },
      { attr: 0x05000500, code: 0x00010007 },
      { attr: "bad", code: 1 },
    ]);
    expect(list).toHaveLength(1);
    expect(formatHmsSummary(list)).toContain("0500-0500-0001-0007:");
  });
});

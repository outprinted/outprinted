import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { bambuModelSpecFromSerial } from "./models";
import { detectAuthControlRequired, inspectSliced3mf, validatePreflightAgainstPrinter } from "./preflight";

/** Unit tests for `.gcode.3mf` offline inspection, G-code temperature scanning, and live preflight checks. */

/** Build a minimal valid ZIP archive containing the given entries for tests. */
function makeZip(files: Record<string, string>, compress = true): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(content, "utf8");
    const data = compress ? deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + data.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cdBuf, eocd]));
}

describe("bambu preflight inspection", () => {
  it("detects Authorization Control from raw fun bit 29", () => {
    expect(detectAuthControlRequired({ fun: "20000000" })).toBe(true);
    expect(detectAuthControlRequired({ fun: "1fffffff" })).toBe(false);
    expect(detectAuthControlRequired({ fun: "30040000" })).toBe(true);
    expect(detectAuthControlRequired({})).toBe(false);
  });

  it("extracts nozzle/bed metadata, skip-object IDs, and G-code temp peaks from a sliced 3MF", () => {
    const zip = makeZip({
      "Metadata/project_settings.config": JSON.stringify({
        nozzle_diameter: ["0.4", "0.4"],
        nozzle_type: "hardened_steel",
        nozzle_volume_type: "high_flow",
        curr_bed_type: "Textured PEI Plate",
        filament_type: ["PLA", "PETG"],
      }),
      "Metadata/plate_1.json": JSON.stringify({
        bed_type: "textured_plate",
        filament_map: [0, 1],
        physical_extruder_map: [0, 1],
        bbox_objects: [
          { id: 101, name: "Bracket" },
          { id: 102, name: "Cover" },
          { id: 999, name: "WipeTower" },
        ],
      }),
      "Metadata/plate_1.gcode": "; header\nM140 S65\nM109 S245 ; PETG\nM141 S45\nM104 S0\n",
    });

    const info = inspectSliced3mf(zip);
    expect(info).toEqual({
      nozzleDiameters: [0.4, 0.4],
      nozzleTypes: ["hardened_steel"],
      nozzleFlows: ["high_flow"],
      bedType: "textured_plate",
      materials: ["PLA", "PETG"],
      objects: [
        { id: 101, name: "Bracket" },
        { id: 102, name: "Cover" },
      ],
      filamentNozzleIndices: [0, 1],
      maxNozzleTemp: 245,
      maxBedTemp: 65,
      maxChamberTemp: 45,
    });
    const smoothZip = makeZip({
      "Metadata/project_settings.config": JSON.stringify({ curr_bed_type: "Smooth PEI Plate" }),
      "Metadata/plate_1.gcode": "; M109 S999\nM104 S215\nM190 S60",
    });
    expect(inspectSliced3mf(smoothZip)).toMatchObject({
      bedType: "hot_plate",
      maxNozzleTemp: 215,
      maxBedTemp: 60,
    });
  });

  it("flags nozzle diameter/flow mismatches and temperature ceiling breaches against live telemetry", () => {
    const inspection = {
      nozzleDiameters: [0.4],
      nozzleTypes: ["hardened_steel"],
      nozzleFlows: ["high_flow"],
      bedType: "textured_plate",
      materials: ["PLA"],
      maxNozzleTemp: 315,
      maxBedTemp: 90,
      maxChamberTemp: 45,
    };
    const a1mini = bambuModelSpecFromSerial("03000A00001")!;
    const check = validatePreflightAgainstPrinter(
      inspection,
      {
        fun: "20000000",
        nozzle_diameter: "0.2",
        nozzle_type: "stainless_steel",
        nozzle_volume_type: "standard",
        bed_type: "cool_plate",
      },
      a1mini,
    );
    expect(check.authControlRequired).toBe(true);
    expect(check.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/0\.4 mm nozzle.*0\.2 mm/i),
        expect.stringMatching(/nozzle material mismatch/i),
        expect.stringMatching(/high-flow/i),
        expect.stringMatching(/315°C nozzle temp/i),
        expect.stringMatching(/90°C bed temp/i),
      ]),
    );
    expect(check.warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/active chamber heating/i),
        expect.stringMatching(/build plate mismatch/i),
      ]),
    );
  });
});

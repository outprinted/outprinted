import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { changeFiles, openWorkspace } from "../../commands/draft";
import { getSession } from "../../document/session";
import { cannotRender } from "../../engine/build/runner";
import { filesOf } from "../../store/project";
import { installed } from "../../testing/restart";
import { py } from "../build123d/programs.testing";
import type { CadReport } from "../shared";
import { triangles } from "../state";
import { importModel, modelSource, useModel } from "./convert";
import { importJobs } from "./jobs";
import { describeKicadBoard, generateKicadModule, parseKicadPcb, resolveKicadModels } from "./kicad";

await installed();

/**
 * KiCad `.kicad_pcb` parsing, Tier 2 STEP resolution, generated build123d
 * assembly geometry, and full enclosure / import_model / compare_model
 * integration tests.
 */

const FIXTURES = join(import.meta.dirname, "..", "..", "engine", "fixtures");
const enc = (s: string) => new TextEncoder().encode(s);
const stepBytes = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));

const TEMP = mkdtempSync(join(tmpdir(), "cad-kicad-test-"));
afterAll(() => rmSync(TEMP, { recursive: true, force: true }));

let docSeq = 0;
const doc = () => `kicad-${Date.now()}-${docSeq++}`;

describe("KiCad S-expression parser and board extractor", () => {
  it("refuses malformed inputs, depth bombs, and boards missing Edge.Cuts", () => {
    expect(parseKicadPcb(enc("(not_a_pcb 1 2)"))).toEqual({ error: expect.stringMatching(/missing kicad_pcb/) });
    expect(parseKicadPcb(enc("(kicad_pcb (general)"))).toEqual({ error: expect.stringMatching(/unclosed '\('/) });
    expect(parseKicadPcb(enc("(kicad_pcb))"))).toEqual({ error: expect.stringMatching(/unexpected '\)'/) });
    expect(parseKicadPcb(enc('(kicad_pcb "unterminated)'))).toEqual({ error: expect.stringMatching(/unterminated string/) });
    expect(parseKicadPcb(enc(`${"(".repeat(140)}x${")".repeat(140)}`))).toEqual({ error: expect.stringMatching(/nesting depth/) });
    expect(parseKicadPcb(enc("(kicad_pcb (general (thickness 1.6)))"))).toEqual({ error: expect.stringMatching(/no closed board outline/) });
  });

  it("parses gr_rect, centers coordinates, flips Y, and reads mask color", () => {
    const pcb = `(kicad_pcb (version 20240108)
      (general (thickness 1.2))
      (setup (stackup (layer "F.Mask" (type "Top Solder Mask") (color "Blue"))))
      (gr_rect (start 100 50) (end 160 90) (layer "Edge.Cuts"))
    )`;
    const board = parseKicadPcb(enc(pcb));
    if ("error" in board) throw new Error(board.error);
    expect(board.thickness).toBe(1.2);
    expect(board.color).toBe("#1a4b8c");
    expect(board.size).toEqual([60, 40]);
    expect(board.min).toEqual([-30, -20]);
    expect(board.max).toEqual([30, 20]);
    expect(board.loops).toHaveLength(1);
    expect(board.loops[0]?.hole).toBe(false);
  });

  it("parses gr_circle, legacy KiCad 5 arcs, Bezier curves, and welds small Edge.Cuts gaps", () => {
    const circleBoard = parseKicadPcb(enc('(kicad_pcb (gr_circle (center 50 50) (end 70 50) (layer "Edge.Cuts")))'));
    if ("error" in circleBoard) throw new Error(circleBoard.error);
    expect(circleBoard.size).toEqual([40, 40]);
    expect(circleBoard.loops[0]).toMatchObject({ kind: "circle", cx: 0, cy: 0, r: 20, hole: false });

    // Rounded rectangle using KiCad 6+ arcs with 0.02 mm gaps + internal Bezier cutout.
    const rounded = `(kicad_pcb
      (gr_line (start 5 0) (end 45.01 0) (layer "Edge.Cuts"))
      (gr_arc (start 45 0) (mid 48.54 1.46) (end 50 5) (layer "Edge.Cuts"))
      (gr_line (start 50 5.02) (end 50 25) (layer "Edge.Cuts"))
      (gr_line (start 50 25) (end 0 25) (layer "Edge.Cuts"))
      (gr_line (start 0 25) (end 0 5) (layer "Edge.Cuts"))
      (gr_arc (start 0 5) (mid 1.46 1.46) (end 5 0) (layer "Edge.Cuts"))
      (gr_rect (start 15 8) (end 35 18) (layer "Edge.Cuts"))
    )`;
    const rb = parseKicadPcb(enc(rounded));
    if ("error" in rb) throw new Error(rb.error);
    expect(rb.size[0]).toBeCloseTo(50, 1);
    expect(rb.size[1]).toBeCloseTo(25, 1);
    expect(rb.loops.filter((l) => !l.hole)).toHaveLength(1);
    expect(rb.loops.filter((l) => l.hole)).toHaveLength(1);

    // Legacy KiCad 5 (angle 90) arc + gr_curve closed board.
    const legacy = `(kicad_pcb
      (gr_line (start 10 0) (end 30 0) (layer "Edge.Cuts"))
      (gr_arc (start 30 10) (end 30 0) (angle 90) (layer "Edge.Cuts"))
      (gr_line (start 40 10) (end 40 20) (layer "Edge.Cuts"))
      (gr_curve (pts (xy 40 20) (xy 30 25) (xy 20 25) (xy 10 20)) (layer "Edge.Cuts"))
      (gr_line (start 10 20) (end 10 0) (layer "Edge.Cuts"))
    )`;
    const lb = parseKicadPcb(enc(legacy));
    if ("error" in lb) throw new Error(lb.error);
    expect(lb.loops.filter((l) => !l.hole)).toHaveLength(1);
  });

  it("extracts footprint cutouts, mounting holes, oval slots, and absolute pad rotations", () => {
    const pcb = `(kicad_pcb
      (general (thickness 1.6))
      (gr_rect (start 0 0) (end 80 40) (layer "Edge.Cuts"))
      (footprint "MountingHole:MountingHole_2.7mm_M2.5" (layer "F.Cu") (at 4 4)
        (property "Reference" "H1")
        (pad "1" np_thru_hole circle (at 0 0) (size 2.7 2.7) (drill 2.7))
      )
      (module "Connector_USB:USB_C" (layer "B.Cu") (at 40 36 90)
        (fp_text reference "J1")
        (fp_text value "USB-C")
        (fp_rect (start -2 -3) (end 2 3) (layer "Edge.Cuts"))
        (fp_line (start -5 -4) (end 5 -4) (layer "B.CrtYd"))
        (fp_line (start 5 4) (end -5 4) (layer "B.CrtYd"))
        (pad "S1" thru_hole oval (at 4 0 45) (size 2 4) (drill oval 1.2 2.4 (offset 0.5 0)))
        (model "\${KICAD8_3DMODEL_DIR}/Connector_USB/USB_C.wrl"
          (offset (xyz 0 0 0.2))
          (rotate (xyz 0 0 90))
        )
      )
    )`;
    const board = parseKicadPcb(enc(pcb));
    if ("error" in board) throw new Error(board.error);
    // Board centered at (40, 20) in Y-down => CAD center (0, 0), H1 at (4, 4) => (-36, +16).
    expect(board.mountingHoles).toHaveLength(1);
    expect(board.mountingHoles[0]).toMatchObject({ ref: "H1", x: -36, y: 16, diameter: 2.7, plated: false, mounting: true });
    // Oval slot + footprint Edge.Cuts cutout extracted.
    expect(board.holes).toHaveLength(2);
    expect(board.holes[1]).toMatchObject({ diameter: 2.4, width: 1.2, angle: 135 });
    expect(board.loops.filter((l) => l.hole)).toHaveLength(1);
    // MountingHole skipped; USB_C on bottom extracted with KiCad 5 fp_text.
    expect(board.components).toHaveLength(1);
    expect(board.components[0]).toMatchObject({ ref: "J1", value: "USB-C", side: "bottom", x: 0, y: -16, angle: 90 });
    expect(board.components[0]?.models[0]?.offset).toEqual([0, 0, 0.2]);
  });

  it("uses 0 deg default for omitted pad angles, ignores drill offset for hole centers, and skips MountingHole vias", () => {
    const pcb = `(kicad_pcb
      (gr_rect (start 0 0) (end 40 40) (layer "Edge.Cuts"))
      (footprint "MountingHole:MountingHole_3.2mm_M3_Pad_Via" (at 10 10)
        (property "Reference" "H1")
        (pad "1" thru_hole circle (at 0 0) (size 6 6) (drill 3.2))
        (pad "" thru_hole circle (at 2 0) (size 0.8 0.8) (drill 0.5))
        (pad "" thru_hole circle (at -2 0) (size 0.8 0.8) (drill 0.5))
      )
      (footprint "Connector:SlotNoPadAngle" (at 20 20 90)
        (property "Reference" "J1")
        (pad "1" thru_hole oval (at 0 0) (size 2 5) (drill oval 1 4 (offset 1 0)))
      )
    )`;
    const board = parseKicadPcb(enc(pcb));
    if ("error" in board) throw new Error(board.error);
    expect(board.mountingHoles).toHaveLength(1);
    expect(board.mountingHoles[0]).toMatchObject({ ref: "H1", diameter: 3.2, plated: true });
    expect(board.holes).toHaveLength(2);
    // Footprint rotated 90 deg but pad angle omitted => board-frame angle 0; dy=4 > dx=1 => slotAngle 90, centered at (0, 0).
    expect(board.holes[1]).toMatchObject({ x: 0, y: 0, diameter: 4, width: 1, angle: 90 });
  });

  it("detects circular Edge.Cuts mounting holes, computes exact rotated arc bounds, keeps cutout islands, and skips non-mechanical forms", () => {
    const deg = (a: number, r = 25, cx = 50, cy = 50): [number, number] => [cx + r * Math.cos((a * Math.PI) / 180), cy + r * Math.sin((a * Math.PI) / 180)];
    const [a0x, a0y] = deg(30);
    const [amx, amy] = deg(120);
    const [a1x, a1y] = deg(210);
    const [bmx, bmy] = deg(300);
    const roundPcb = `(kicad_pcb
      (gr_arc (start ${a0x} ${a0y}) (mid ${amx} ${amy}) (end ${a1x} ${a1y}) (layer "Edge.Cuts"))
      (gr_arc (start ${a1x} ${a1y}) (mid ${bmx} ${bmy}) (end ${a0x} ${a0y}) (layer "Edge.Cuts"))
      (gr_circle (center 35 50) (end 36.6 50) (layer "Edge.Cuts"))
      (gr_circle (center 65 50) (end 66.6 50) (layer "Edge.Cuts"))
    )`;
    const rb = parseKicadPcb(enc(roundPcb));
    if ("error" in rb) throw new Error(rb.error);
    expect(rb.size).toEqual([50, 50]);
    expect(rb.mountingHoles).toHaveLength(2);
    expect(rb.mountingHoles.map((h) => h.ref)).toEqual(["EdgeCut", "EdgeCut"]);
    const rbSummary = describeKicadBoard(rb, { componentModels: new Map(), copiedFiles: new Map(), stepCount: 0, courtyardCount: 0, missingModels: [], skippedByBudget: 0 }, { placing: "r.py", module: "r" });
    expect(rbSummary[0]).not.toContain("internal cutout");
    expect(rbSummary.join("\n")).toContain("2 × Ø3.2 mm (NPTH): EdgeCut");

    const routed = Array.from({ length: 200 }, (_, i) => `(segment (start ${i} 0) (end ${i} 1) (width 0.25) (layer "F.Cu") (net 1))`).join("\n");
    const islandPcb = `(kicad_pcb
      (setup (stackup (layer "F.Mask" (color "#1f6f3fcc"))))
      (gr_rect (start 0 0) (end 100 100) (layer "Edge.Cuts"))
      (gr_rect (start 20 20) (end 80 80) (layer "Edge.Cuts"))
      (gr_rect (start 35 35) (end 65 65) (layer "Edge.Cuts"))
      (gr_text "(ignored text)" (at 10 10) (layer "F.SilkS"))
      (zone (net 1) (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10))))
      ${routed}
    )`;
    const ib = parseKicadPcb(enc(islandPcb));
    if ("error" in ib) throw new Error(ib.error);
    expect(ib.color).toBe("#1f6f3f");
    expect(ib.loops.map((l) => [l.depth, l.hole])).toEqual([
      [0, false],
      [1, true],
      [2, false],
    ]);
  });
});

describe("KiCad Tier 2 STEP model resolution", () => {
  it("resolves project STEP files, .wrl sibling .step files, deduplicates by SHA-256, enforces budget and path safety", () => {
    const libDir = join(TEMP, "kicad-3d");
    const altLibDir = join(TEMP, "kicad-3d-alt");
    mkdirSync(join(libDir, "Connector_USB.3dshapes"), { recursive: true });
    mkdirSync(join(libDir, "Resistor_SMD.3dshapes"), { recursive: true });
    mkdirSync(join(altLibDir, "Alt_USB.3dshapes"), { recursive: true });
    copyFileSync(join(FIXTURES, "bracket.step"), join(libDir, "Connector_USB.3dshapes", "USB_C.step"));
    copyFileSync(join(FIXTURES, "nested.step"), join(libDir, "Resistor_SMD.3dshapes", "R_0603.step"));
    const altUsb = readFileSync(join(FIXTURES, "bracket.step"), "utf8").replace("END-ISO-10303-21;", "/* alt */\nEND-ISO-10303-21;");
    writeFileSync(join(altLibDir, "Alt_USB.3dshapes", "USB_C.step"), altUsb);
    // Custom variable name in kicad_common.json should also be discovered as a directory root.
    const cfgHome = join(TEMP, "xdg-cfg");
    mkdirSync(join(cfgHome, "kicad", "9.0"), { recursive: true });
    writeFileSync(join(cfgHome, "kicad", "9.0", "kicad_common.json"), JSON.stringify({ environment: { vars: { MY_ALT_PARTS: altLibDir } } }));
    // Non-STEP spoofed file and an outside file that traversal must never touch.
    writeFileSync(join(libDir, "Connector_USB.3dshapes", "Fake.step"), "NOT A STEP FILE");
    const outsideFile = join(TEMP, "secret.step");
    copyFileSync(join(FIXTURES, "bracket.step"), outsideFile);

    const bracketBytes = stepBytes("bracket.step");
    const nestedBytes = stepBytes("nested.step");

    const pcb = `(kicad_pcb
      (gr_rect (start 0 0) (end 50 50) (layer "Edge.Cuts"))
      (footprint "Custom:Display" (at 25 25)
        (property "Reference" "DISP1")
        (fp_line (start -12 -10) (end 12 10) (layer "F.CrtYd"))
        (model "\${KIPRJMOD}/3dmodels/oled.step")
      )
      (footprint "Connector_USB:USB_C" (at 25 48)
        (property "Reference" "J1")
        (fp_line (start -5 -4) (end 5 4) (layer "F.CrtYd"))
        (model "\${KICAD8_3DMODEL_DIR}/Connector_USB.3dshapes/USB_C.wrl")
      )
      (footprint "Connector_USB:Alt_USB_C" (at 30 48)
        (property "Reference" "J2")
        (fp_line (start -5 -4) (end 5 4) (layer "F.CrtYd"))
        (model "\${MY_ALT_PARTS}/Alt_USB.3dshapes/USB_C.step")
      )
      (footprint "Resistor_SMD:R_0603" (at 10 10)
        (property "Reference" "R1")
        (fp_line (start -1 -0.5) (end 1 0.5) (layer "F.CrtYd"))
        (model "Resistor_SMD.3dshapes/R_0603.step")
      )
      (footprint "Resistor_SMD:R_0603" (at 15 10)
        (property "Reference" "R2")
        (fp_line (start -1 -0.5) (end 1 0.5) (layer "F.CrtYd"))
        (model "\${KICAD8_3DMODEL_DIR}/Resistor_SMD.3dshapes/R_0603.step")
      )
      (footprint "Bad:Spoof" (at 35 10)
        (property "Reference" "X1")
        (fp_line (start -2 -2) (end 2 2) (layer "F.CrtYd"))
        (model "\${KICAD8_3DMODEL_DIR}/Connector_USB.3dshapes/Fake.step")
      )
      (footprint "Bad:Traversal" (at 40 10)
        (property "Reference" "X2")
        (fp_line (start -2 -2) (end 2 2) (layer "F.CrtYd"))
        (model "\${KICAD8_3DMODEL_DIR}/../secret.step")
      )
    )`;
    const board = parseKicadPcb(enc(pcb));
    if ("error" in board) throw new Error(board.error);

    const projectFiles = new Map<string, Uint8Array>([
      ["assets/3dmodels/oled.step", bracketBytes],
      // Stale generated files under assets/board_kicad_pcb/ must be ignored on re-import.
      ["assets/board_kicad_pcb/USB_C_00000000.step", bracketBytes],
    ]);
    // Unlimited budget: DISP1 (project), J1 (.wrl -> .step), J2 (custom var + non-colliding hash), R1 (bare KiCad 4 relative) & R2 (deduped).
    const full = resolveKicadModels(board, {
      pcbPath: "assets/board.kicad_pcb",
      moduleName: "board_kicad_pcb",
      projectFiles,
      libraryDirs: [libDir],
      env: { XDG_CONFIG_HOME: cfgHome },
    });
    expect(full.stepCount).toBe(5);
    expect(full.courtyardCount).toBe(2);
    // Two distinct USB_C.step models get distinct hash-suffixed filenames directly under assets/board_kicad_pcb/.
    const copiedKeys = [...full.copiedFiles.keys()].sort();
    expect(copiedKeys).toHaveLength(3);
    expect(copiedKeys.every((k) => k.startsWith("assets/board_kicad_pcb/") && !k.includes("/models/"))).toBe(true);
    expect(copiedKeys.filter((k) => k.includes("/USB_C_"))).toHaveLength(2);
    expect(copiedKeys.filter((k) => k.includes("/R_0603_"))).toHaveLength(1);
    expect(full.componentModels.get(0)?.[0]?.relPath).toBe("3dmodels/oled.step");
    expect(full.missingModels.some((m) => m.includes("secret.step"))).toBe(true);
    expect(full.missingModels.some((m) => m.includes("Fake.step"))).toBe(true);

    // Tight budget allowing only J1 (largest host model) and skipping others without counting them as missing.
    const tight = resolveKicadModels(board, {
      pcbPath: "assets/board.kicad_pcb",
      moduleName: "board_kicad_pcb",
      projectFiles,
      libraryDirs: [libDir],
      env: {},
      maxCopyBytes: bracketBytes.length + Math.min(100, nestedBytes.length - 1),
    });
    expect(tight.stepCount).toBe(2); // DISP1 (project) + J1 (host)
    expect(tight.skippedByBudget).toBeGreaterThanOrEqual(1);
    expect([...tight.copiedFiles.keys()]).toHaveLength(1);
    expect(tight.missingModels).not.toContain("Resistor_SMD.3dshapes/R_0603.step");

    const summary = describeKicadBoard(board, full, { placing: "assets/board_kicad_pcb.py", module: "board_kicad_pcb" }).join("\n");
    expect(summary).toContain("5 with exact 3D STEP models");
    expect(summary).toContain("Copied 3 host 3D STEP files into assets/board_kicad_pcb/.");
    expect(summary).toContain("Missing 3D models");
    const generated = generateKicadModule(board, full, { file: "board.kicad_pcb", module: "board_kicad_pcb" });
    expect(generated).toContain("BOARD_SIZE = (50, 50)");
    expect(generated).toContain("def board_kicad_pcb_board():");
  });
});

describe.skipIf(cannotRender())("KiCad PCB end-to-end CAD builds and MCP tools", () => {
  it("imports, inspects, builds, marks bought hardware, and compares a KiCad PCB with top and bottom STEP models", { timeout: 180_000 }, async () => {
    const pcb = `(kicad_pcb (version 20240108)
      (general (thickness 1.6))
      (setup (stackup (layer "F.Mask" (type "Top Solder Mask") (color "Green"))))
      (gr_line (start 3 0) (end 57 0) (layer "Edge.Cuts"))
      (gr_arc (start 57 0) (mid 59.12 0.88) (end 60 3) (layer "Edge.Cuts"))
      (gr_line (start 60 3) (end 60 37) (layer "Edge.Cuts"))
      (gr_arc (start 60 37) (mid 59.12 39.12) (end 57 40) (layer "Edge.Cuts"))
      (gr_line (start 57 40) (end 3 40) (layer "Edge.Cuts"))
      (gr_arc (start 3 40) (mid 0.88 39.12) (end 0 37) (layer "Edge.Cuts"))
      (gr_line (start 0 37) (end 0 3) (layer "Edge.Cuts"))
      (gr_arc (start 0 3) (mid 0.88 0.88) (end 3 0) (layer "Edge.Cuts"))

      (footprint "MountingHole:M2.5" (layer "F.Cu") (at 4 4) (property "Reference" "H1") (pad "1" np_thru_hole circle (at 0 0) (size 2.7 2.7) (drill 2.7)))
      (footprint "MountingHole:M2.5" (layer "F.Cu") (at 56 4) (property "Reference" "H2") (pad "1" np_thru_hole circle (at 0 0) (size 2.7 2.7) (drill 2.7)))
      (footprint "MountingHole:M2.5" (layer "F.Cu") (at 4 36) (property "Reference" "H3") (pad "1" np_thru_hole circle (at 0 0) (size 2.7 2.7) (drill 2.7)))
      (footprint "MountingHole:M2.5" (layer "F.Cu") (at 56 36) (property "Reference" "H4") (pad "1" np_thru_hole circle (at 0 0) (size 2.7 2.7) (drill 2.7)))

      (footprint "Connector:TopPart" (layer "F.Cu") (at 30 10)
        (property "Reference" "J1")
        (fp_rect (start -4 -3) (end 4 3) (layer "F.CrtYd"))
        (fp_rect (start -1 -1) (end 1 1) (layer "Edge.Cuts"))
        (pad "1" thru_hole oval (at 0 12 0) (size 3 6) (drill oval 2 4))
        (model "\${KIPRJMOD}/3dmodels/top.step" (offset (xyz 0 0 0.5)) (rotate (xyz 0 0 90)))
      )
      (footprint "Connector:BottomPart" (layer "B.Cu") (at 30 30)
        (property "Reference" "J2")
        (fp_rect (start -4 -3) (end 4 3) (layer "B.CrtYd"))
        (model "\${KIPRJMOD}/3dmodels/bottom.step" (offset (xyz 0 0 0.4)))
      )
      (footprint "Switch:Button" (layer "F.Cu") (at 15 20)
        (property "Reference" "SW1")
        (property "Value" "RESET")
        (fp_rect (start -3 -3) (end 3 3) (layer "F.CrtYd"))
      )
    )`;

    // 1. importModel generates module, summary, inspection, and PNG picture; top STEP > 1.6, bottom STEP < 0.
    const s = await getSession(doc());
    const topStep = stepBytes("bracket.step");
    await changeFiles(
      s,
      {
        add: new Map<string, Uint8Array>([
          ["assets/board.kicad_pcb", enc(pcb)],
          ["assets/3dmodels/top.step", topStep],
          ["assets/3dmodels/bottom.step", topStep],
        ]),
      },
      "add kicad files",
    );

    const imported = await importModel(s, "assets/board.kicad_pcb", {});
    if ("refused" in imported) throw new Error(imported.refused);
    expect(imported.format).toBe("kicad");
    expect(imported.placing).toBe("assets/board_kicad_pcb.py");
    expect(imported.picture?.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(imported.kicadSummary?.join("\n")).toContain("60 × 40 × 1.6 mm");
    expect(imported.kicadSummary?.join("\n")).toContain("4 × Ø2.7 mm (NPTH)");
    expect(imported.kicadSummary?.join("\n")).toContain("2 with exact 3D STEP models, 1 as approximate-height courtyard boxes");
    const bodies = imported.inspection!.bodies;
    expect(bodies.map((b) => b.name)).toEqual(expect.arrayContaining(["pcb", "J1", "J2", "SW1"]));
    const j1 = bodies.find((b) => b.name === "J1")!;
    const j2 = bodies.find((b) => b.name === "J2")!;
    expect(j1.min[2]).toBeGreaterThanOrEqual(2.0);
    expect(j2.max[2]).toBeLessThanOrEqual(-0.3);

    // 2. compare_model source against the PCB builds cleanly.
    const src = await modelSource(s, "assets/board.kicad_pcb");
    if (!src || "refused" in src) throw new Error(src?.refused ?? "no source");
    expect(src).toBeTruthy();

    // 3. Enclosure main.py using BOARD_SIZE / MOUNTING_HOLES + bought = "after", have = True excludes PCB from print volume.
    const enclosure = `from build123d import *
from ocp_vscode import show
from assets.board_kicad_pcb import *

base = Box(BOARD_SIZE[0] + 6, BOARD_SIZE[1] + 6, 3, align=(Align.CENTER, Align.CENTER, Align.MIN))
base = Pos(0, 0, -5) * base
for h in MOUNTING_HOLES:
    base += Pos(h["x"], h["y"], -2) * Cylinder(2.5, 2, align=(Align.CENTER, Align.CENTER, Align.MIN))
base.label = "tray"

pcb = board_kicad_pcb()
pcb.bought = "after"
pcb.have = True

show(Compound(children=[base, pcb], label="enclosure"))
`;
    const built = await changeFiles(s, { edit: () => enclosure }, "build enclosure", { build: true });
    expect(built).toMatchObject({ saved: "version" });
    if ("refused" in built || built.error) throw new Error("refused" in built ? built.refused : built.error);
    const rep = s.report as CadReport;
    // Printed tray volume ~ 66 * 46 * 3 = 9108 mm³ + 4 standoffs ~ 157 mm³ (~9265 mm³), without PCB substrate/components.
    expect(rep.volume).toBeGreaterThan(9100);
    expect(rep.volume).toBeLessThan(9600);
    expect((await filesOf(s.filesId)).has("assets/board_kicad_pcb.py")).toBe(true);

    // 4. useModel on a fresh document imports board_kicad_pcb() in one step, and compare_model matches it.
    const s2 = await getSession(doc());
    await changeFiles(s2, { add: new Map([["assets/mini.kicad_pcb", enc(pcb)]]) }, "add mini");
    const used = await useModel(s2, "assets/mini.kicad_pcb");
    expect(used).toMatchObject({ saved: "version" });
    expect(s2.code).toBe(
      py("# mini.kicad_pcb as imported\nshow_object(mini_kicad_pcb())").replace("from ocp_vscode import show\n", "from ocp_vscode import show, show_object\nfrom assets.mini_kicad_pcb import *\n"),
    );
    expect(s2.report?.ok).toBe(true);
    const src2 = await modelSource(s2, "assets/mini.kicad_pcb");
    if (!src2 || "refused" in src2) throw new Error(src2?.refused ?? "no source");
    const cmp = await importJobs.inBox("compare", triangles(s2.shown!), src2, "kicad", { pictures: { width: 280 } });
    expect("error" in cmp).toBe(false);
    if (!("error" in cmp)) expect(cmp.comparison.match).toBe(true);
  });

  it("scales multi-part nested assemblies accurately, keeps islands inside cutouts, and reads disk-only workspace KiCad files", { timeout: 180_000 }, async () => {
    const nested = stepBytes("nested.step");
    const s = await getSession(doc());
    const ws = await openWorkspace(s);
    mkdirSync(join(ws, "3dmodels"), { recursive: true });
    writeFileSync(join(ws, "3dmodels", "nested.step"), nested);
    const nestedSolids = await modelSource(s, "3dmodels/nested.step");
    if (!nestedSolids || "refused" in nestedSolids) throw new Error(nestedSolids?.refused ?? "no nested source");
    const rawRead = await importJobs.inBox("model", nestedSolids, "step", "cad", { reads: true });
    if ("error" in rawRead) throw new Error(rawRead.error);
    const baseSpan = [0, 1, 2].map((k) => rawRead.max[k]! - rawRead.min[k]!);

    const scalePcb = `(kicad_pcb (version 20240108)
      (general (thickness 1.6))
      (gr_rect (start 0 0) (end 40 40) (layer "Edge.Cuts"))
      (gr_rect (start 10 10) (end 30 30) (layer "Edge.Cuts"))
      (gr_rect (start 15 15) (end 25 25) (layer "Edge.Cuts"))
      (footprint "Test:Uniform" (layer "F.Cu") (at 10 20)
        (property "Reference" "U_UNI")
        (fp_rect (start -2 -2) (end 2 2) (layer "F.CrtYd"))
        (model "\${KIPRJMOD}/3dmodels/nested.step" (scale (xyz 2 2 2)))
      )
      (footprint "Test:NonUniform" (layer "B.Cu") (at 30 20)
        (property "Reference" "U_NON")
        (fp_rect (start -2 -2) (end 2 2) (layer "B.CrtYd"))
        (model "\${KIPRJMOD}/3dmodels/nested.step" (scale (xyz 1 2 0.5)))
      )
    )`;

    // Place PCB directly in the disk workspace (unbuilt / not yet saved to draft/version).
    writeFileSync(join(ws, "disk_only.kicad_pcb"), scalePcb);

    const imported = await importModel(s, "disk_only.kicad_pcb", {});
    if ("refused" in imported) throw new Error(imported.refused);
    expect(imported.kicadSummary?.join("\n")).toContain("2 with exact 3D STEP models");

    const pcbBodies = imported.inspection!.bodies.filter((b) => b.name === "pcb" || b.name.startsWith("pcb/"));
    const pcbVol = pcbBodies.reduce((sum, b) => sum + b.volume, 0);
    // Outer (40x40=1600) - cutout (20x20=400) + island (10x10=100) = 1300 mm^2 * 1.6 = 2080 mm^3.
    expect(pcbVol).toBeCloseTo(2080, 0);

    const spanOf = (prefix: string) => {
      const bs = imported.inspection!.bodies.filter((b) => b.name === prefix || b.name.startsWith(`${prefix}/`));
      expect(bs.length).toBeGreaterThan(0);
      return [0, 1, 2].map((k) => Math.max(...bs.map((b) => b.max[k]!)) - Math.min(...bs.map((b) => b.min[k]!)));
    };

    const uniSpan = spanOf("U_UNI");
    expect(uniSpan[0]!).toBeCloseTo(baseSpan[0]! * 2, 1);
    expect(uniSpan[1]!).toBeCloseTo(baseSpan[1]! * 2, 1);
    expect(uniSpan[2]!).toBeCloseTo(baseSpan[2]! * 2, 1);

    // Bottom X-flip rotates around X (Y -> -Y, Z -> -Z), preserving X, Y, Z span magnitudes for (1, 2, 0.5).
    const nonSpan = spanOf("U_NON");
    expect(nonSpan[0]!).toBeCloseTo(baseSpan[0]! * 1, 1);
    expect(nonSpan[1]!).toBeCloseTo(baseSpan[1]! * 2, 1);
    expect(nonSpan[2]!).toBeCloseTo(baseSpan[2]! * 0.5, 1);

    const srcDisk = await modelSource(s, "disk_only.kicad_pcb");
    if (!srcDisk || "refused" in srcDisk) throw new Error(srcDisk?.refused ?? "no disk modelSource");
    expect(srcDisk).toBeTruthy();
  });
});

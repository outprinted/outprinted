#!/usr/bin/env python3
"""Closed-Form Analytical Validation & Regression Test Suite for structural FEA (Netgen + NGSolve P2)."""
import base64
import json
import math
import os
import resource
import subprocess
import sys
import tempfile
import unittest

import numpy as np

THIS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(THIS_DIR, "..", ".."))
BUILD123D_PY = os.path.join(REPO_ROOT, ".cache", "build123d", "python", "bin", "python3")
FEA_SITE = os.path.join(REPO_ROOT, ".cache", "fea", "site-packages")
FEA_PY = BUILD123D_PY

if os.path.isdir(FEA_SITE) and FEA_SITE not in sys.path:
    sys.path.insert(0, FEA_SITE)
sys.path.insert(0, THIS_DIR)
import worker as fea_worker  # noqa: E402


_GEN_TEST_STEPS = r"""
import os, sys
from build123d import *

out = sys.argv[1]
os.makedirs(out, exist_ok=True)

# 1. Cantilever beam 100 x 10 x 10 mm
export_step(Box(100, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN)), os.path.join(out, "beam.step"))

# 2. Thin plane-stress 180-deg curved hook (R_i=15, R_o=25, b=2 mm, legs to x=25)
with BuildPart() as bp_hook:
    with BuildSketch(Plane.XY):
        with BuildLine():
            Line((25, 15), (0, 15))
            ThreePointArc((0, 15), (-15, 0), (0, -15))
            Line((0, -15), (25, -15))
            Line((25, -15), (25, -25))
            Line((25, -25), (0, -25))
            ThreePointArc((0, -25), (-25, 0), (0, 25))
            Line((0, 25), (25, 25))
            Line((25, 25), (25, 15))
        make_face()
    extrude(amount=2)
export_step(bp_hook.part, os.path.join(out, "curved_hook.step"))

# 3. Quarter-annulus thick-walled pressurized cylinder (R_i=10, R_o=20, H=10, x>=0, y>=0)
cyl = Cylinder(20, 10, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(10, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
qbox = Box(25, 25, 12, align=(Align.MIN, Align.MIN, Align.MIN))
qcyl = cyl & (Pos(0, 0, -1) * qbox)
export_step(qcyl, os.path.join(out, "lame_quarter.step"))

# 4. Exact built-in wall bracket (examples/wall-bracket.py)
height, depth, width, thickness = 70, 60, 50, 5
hole_inset, hole_from_top = 10, 20
CLEARANCE, HEAD = 4.5, 8.6
hole_y = width / 2 - hole_inset
hole_z = height - hole_from_top
wall = Box(thickness, width, height, align=(Align.MIN, Align.CENTER, Align.MIN))
arm = Box(depth, width, thickness, align=(Align.MIN, Align.CENTER, Align.MIN))
gusset = Rot(90, 0, 0) * extrude(
    Polygon([(thickness, 0), (depth * 0.8, 0), (thickness, height * 0.8)]),
    thickness / 2,
    both=True,
)
bracket = wall + arm + gusset
screw = Cylinder(CLEARANCE / 2, thickness * 3) + Pos(0, 0, thickness / 2) * Cone(
    CLEARANCE / 2, HEAD / 2, (HEAD - CLEARANCE) / 2, align=(Align.CENTER, Align.CENTER, Align.MAX)
)
bracket -= [
    Pos(thickness / 2, -hole_y, hole_z) * Rot(0, 90, 0) * screw,
    Pos(thickness / 2, hole_y, hole_z) * Rot(0, 90, 0) * screw,
]
inner = (
    bracket.edges()
    .filter_by(Axis.Y)
    .filter_by_position(Axis.X, thickness - 0.01, thickness + 0.01)
    .filter_by_position(Axis.Z, thickness - 0.01, thickness + 0.01)
)
bracket = fillet(inner, 3)
export_step(bracket, os.path.join(out, "wall_bracket.step"))

# 5. Tube (OD 40 / ID 30 x 80 mm) + face descriptors
tube = Cylinder(20, 80, align=(Align.CENTER, Align.CENTER, Align.MIN)) - Cylinder(15, 80, align=(Align.CENTER, Align.CENTER, Align.MIN))
export_step(tube, os.path.join(out, "tube.step"))

# 6. Plate 60x40x6 with central 30 mm bore, plate with M5 hole, and plate with M4 clearance hole (dia 4.2)
plate_bore = Box(60, 40, 6, align=(Align.MIN, Align.MIN, Align.MIN)) - Pos(30, 20, -1) * Cylinder(15, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
export_step(plate_bore, os.path.join(out, "plate_bore30.step"))
plate_m5 = Box(60, 40, 6, align=(Align.MIN, Align.MIN, Align.MIN)) - Pos(15, 20, -1) * Cylinder(2.5, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
export_step(plate_m5, os.path.join(out, "plate_m5.step"))
plate_m4 = Box(60, 40, 6, align=(Align.MIN, Align.MIN, Align.MIN)) - Pos(15, 20, -1) * Cylinder(2.1, 8, align=(Align.CENTER, Align.CENTER, Align.MIN))
export_step(plate_m4, os.path.join(out, "plate_m4.step"))

# 7. Small overloaded features: dia 4x14 peg on 60x60x20 block + 5 tiny pegs/hooks on 60x60x60 block
peg_block = Box(60, 60, 20, align=(Align.MIN, Align.CENTER, Align.MIN)) + Pos(60, 0, 10) * Rot(0, 90, 0) * Cylinder(2.0, 14.0, align=(Align.CENTER, Align.CENTER, Align.MIN))
export_step(peg_block, os.path.join(out, "peg_block.step"))

block60 = Box(60, 60, 60, align=(Align.MIN, Align.CENTER, Align.CENTER))
small_feat_specs = [
    ("peg_1p5x5", block60 + Pos(60, 0, 0) * Rot(0, 90, 0) * Cylinder(0.75, 5.0, align=(Align.CENTER, Align.CENTER, Align.MIN)), 65.0, 5.0),
    ("peg_2x7", block60 + Pos(60, 0, 0) * Rot(0, 90, 0) * Cylinder(1.0, 7.0, align=(Align.CENTER, Align.CENTER, Align.MIN)), 67.0, 7.5),
    ("peg_3x10", block60 + Pos(60, 0, 0) * Rot(0, 90, 0) * Cylinder(1.5, 10.0, align=(Align.CENTER, Align.CENTER, Align.MIN)), 70.0, 16.0),
    ("hook_8x4x1", block60 + Pos(60, 0, 0) * Box(8.0, 4.0, 1.0, align=(Align.MIN, Align.CENTER, Align.CENTER)), 68.0, 4.5),
    ("hook_10x5x1p5", block60 + Pos(60, 0, 0) * Box(10.0, 5.0, 1.5, align=(Align.MIN, Align.CENTER, Align.CENTER)), 70.0, 11.0),
]
for sf_name, sf_shape, _, _ in small_feat_specs:
    export_step(sf_shape, os.path.join(out, f"{sf_name}.step"))

# 8. Thin cantilevers (100 x 20 x t for t in 1.2, 2, 3, 5, 10 mm) + 100x20x4 point-load beam + 15x15x20 patch-continuity block
for t in (1.2, 2.0, 3.0, 4.0, 5.0, 10.0):
    export_step(Box(100, 20, t, align=(Align.MIN, Align.CENTER, Align.CENTER)), os.path.join(out, f"cant_{t}.step"))
export_step(Box(15, 15, 20, align=(Align.CENTER, Align.CENTER, Align.MIN)), os.path.join(out, "patch_block.step"))

# 9. Rebuilt longer beam (80x10x10 vs 60x10x10)
export_step(Box(60, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN)), os.path.join(out, "beam60.step"))
export_step(Box(80, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN)), os.path.join(out, "beam80.step"))

# 10. Round 3 regression geometries: chamfers, fillets, narrow lip, sharp 90-deg L-brackets
bar_base = Box(100, 20, 10, align=(Align.MIN, Align.CENTER, Align.MIN))
export_step(chamfer(bar_base.edges().filter_by(Axis.X).sort_by(Axis.Z)[-1], 1.0), os.path.join(out, "bar_chamfer.step"))
export_step(fillet(bar_base.edges().filter_by(Axis.X), 1.0), os.path.join(out, "bar_fillet.step"))
plate80 = Box(80, 60, 6, align=(Align.MIN, Align.CENTER, Align.MIN))
export_step(fillet(plate80.edges().filter_by(Axis.X) + plate80.edges().filter_by(Axis.Y), 1.0), os.path.join(out, "plate_fillet.step"))
shelf200 = Box(200, 60, 8, align=(Align.MIN, Align.CENTER, Align.MIN))
export_step(chamfer(shelf200.edges().filter_by(Axis.X).sort_by(Axis.Z)[-1], 1.0), os.path.join(out, "shelf_chamfer.step"))
lip120 = Box(120, 30, 6, align=(Align.MIN, Align.MIN, Align.MIN)) + Pos(0, 28.5, 6) * Box(120, 1.5, 6, align=(Align.MIN, Align.MIN, Align.MIN))
export_step(lip120, os.path.join(out, "lip_120.step"))

lb_60_30 = Box(5, 30, 60, align=(Align.MIN, Align.CENTER, Align.MIN)) + Box(60, 30, 5, align=(Align.MIN, Align.CENTER, Align.MIN))
export_step(lb_60_30, os.path.join(out, "l_bracket_60x30.step"))
lb_50_40 = Box(5, 40, 50, align=(Align.MIN, Align.CENTER, Align.MIN)) + Box(50, 40, 5, align=(Align.MIN, Align.CENTER, Align.MIN))
export_step(lb_50_40, os.path.join(out, "l_bracket_50x40.step"))

# Dump exact build123d face descriptors for tube, plate_bore, plate_m5, wall bracket screws, and bd_warehouse M4x12 screws
import json as _json
sys.path.insert(0, sys.argv[2])
import loads as _loads
from bd_warehouse.fastener import SocketHeadCapScrew, PanHeadScrew, HexHeadScrew

m4_fastener_contacts = {}
for _cls, _ft in (
    (SocketHeadCapScrew, "iso4762"),
    (PanHeadScrew, "iso14583"),
    (HexHeadScrew, "iso4017"),
):
    _scr = Pos(15, 20, 6) * _cls(size="M4-0.7", length=12, fastener_type=_ft, simple=True)
    _loads.begin()
    _loads.clamp(_scr, label=_ft)
    m4_fastener_contacts[_ft] = _loads._declared[0]["regions"][0]
def _dump_faces(shape):
    out_f = []
    for f in shape.faces():
        c = f.center()
        try:
            n = f.normal_at(c)
        except Exception:
            n = f.normal_at()
        bb = f.bounding_box()
        out_f.append({
            "kind": "face",
            "center": [round(float(c.X), 4), round(float(c.Y), 4), round(float(c.Z), 4)],
            "normal": [round(float(n.X), 5), round(float(n.Y), 5), round(float(n.Z), 5)],
            "area": round(abs(float(f.area)), 4),
            "bbox": [round(float(bb.min.X), 4), round(float(bb.min.Y), 4), round(float(bb.min.Z), 4),
                     round(float(bb.max.X), 4), round(float(bb.max.Y), 4), round(float(bb.max.Z), 4)],
        })
    return out_f

screw_left = Pos(thickness / 2, -hole_y, hole_z) * Rot(0, 90, 0) * screw
screw_right = Pos(thickness / 2, hole_y, hole_z) * Rot(0, 90, 0) * screw
def _contact_reg(s):
    bb = s.bounding_box()
    c = s.center()
    return {
        "kind": "contact",
        "center": [round(float(c.X), 4), round(float(c.Y), 4), round(float(c.Z), 4)],
        "bbox": [round(float(bb.min.X), 4), round(float(bb.min.Y), 4), round(float(bb.min.Z), 4),
                 round(float(bb.max.X), 4), round(float(bb.max.Y), 4), round(float(bb.max.Z), 4)],
    }

meta = {
    "tube": _dump_faces(tube),
    "plate_bore30": _dump_faces(plate_bore),
    "plate_m5": _dump_faces(plate_m5),
    "plate_m4": _dump_faces(plate_m4),
    "peg_block": _dump_faces(peg_block),
    "small_features": {
        sf_name: {"tip_x": tip_x, "force_n": force_n, "faces": _dump_faces(sf_shape)}
        for sf_name, sf_shape, tip_x, force_n in small_feat_specs
    },
    "screw_contacts": [_contact_reg(screw_left), _contact_reg(screw_right)],
    "m4_fastener_contacts": m4_fastener_contacts,
}
with open(os.path.join(out, "meta.json"), "w", encoding="utf-8") as mf:
    _json.dump(meta, mf)
"""


def _decode_f32(b64_str: str, shape):
    return np.frombuffer(base64.b64decode(b64_str), dtype=np.float32).reshape(shape).astype(np.float64)


def _face_region(step_file: str, point, normal=None):
    """Build a kind='face' region matching the OCC face nearest to `point` (+ optional `normal`)."""
    solid_info = fea_worker.load_step_solid(step_file, 0, None)
    p = np.asarray(point, dtype=np.float64)
    n_req = np.asarray(normal, dtype=np.float64) if normal is not None else None
    if n_req is not None:
        n_req = n_req / max(float(np.linalg.norm(n_req)), 1e-12)
    vtx = fea_worker.occ.Vertex((float(p[0]), float(p[1]), float(p[2])))
    best = None
    best_score = float("inf")
    for rec in solid_info["faces"]:
        d = float(rec["face"].Distance(vtx))
        c_d = float(np.linalg.norm(rec["center"] - p))
        score = d * 100.0 + c_d
        if score < best_score:
            best_score = score
            best = rec
    out = {
        "kind": "face",
        "center": best["center"].tolist(),
        "area": best["area"],
        "bbox": best["bbox"],
    }
    if normal is not None:
        out["normal"] = [float(x) for x in normal]
    return out


class TestFeaValidation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="fea_val_")
        cls.step_dir = cls._tmpdir.name
        subprocess.run(
            [BUILD123D_PY, "-I", "-c", _GEN_TEST_STEPS, cls.step_dir, os.path.join(REPO_ROOT, "build123d")],
            check=True,
            capture_output=True,
            text=True,
        )
        cls.beam_step = os.path.join(cls.step_dir, "beam.step")
        cls.hook_step = os.path.join(cls.step_dir, "curved_hook.step")
        cls.lame_step = os.path.join(cls.step_dir, "lame_quarter.step")
        cls.bracket_step = os.path.join(cls.step_dir, "wall_bracket.step")
        cls.tube_step = os.path.join(cls.step_dir, "tube.step")
        cls.plate_bore_step = os.path.join(cls.step_dir, "plate_bore30.step")
        cls.plate_m5_step = os.path.join(cls.step_dir, "plate_m5.step")
        cls.plate_m4_step = os.path.join(cls.step_dir, "plate_m4.step")
        cls.peg_step = os.path.join(cls.step_dir, "peg_block.step")
        cls.patch_block_step = os.path.join(cls.step_dir, "patch_block.step")
        cls.beam60_step = os.path.join(cls.step_dir, "beam60.step")
        cls.beam80_step = os.path.join(cls.step_dir, "beam80.step")
        cls.bar_chamfer_step = os.path.join(cls.step_dir, "bar_chamfer.step")
        cls.bar_fillet_step = os.path.join(cls.step_dir, "bar_fillet.step")
        cls.plate_fillet_step = os.path.join(cls.step_dir, "plate_fillet.step")
        cls.shelf_chamfer_step = os.path.join(cls.step_dir, "shelf_chamfer.step")
        cls.lip_120_step = os.path.join(cls.step_dir, "lip_120.step")
        cls.lb_60_30_step = os.path.join(cls.step_dir, "l_bracket_60x30.step")
        cls.lb_50_40_step = os.path.join(cls.step_dir, "l_bracket_50x40.step")
        with open(os.path.join(cls.step_dir, "meta.json"), "r", encoding="utf-8") as mf:
            cls.meta = json.load(mf)

    @classmethod
    def tearDownClass(cls):
        cls._tmpdir.cleanup()

    # -----------------------------------------------------------------------
    # 1. Cantilever beam: convergence, Timoshenko <= 2%, bending stress <= 2%,
    #    reaction equilibrium <= 0.1%
    # -----------------------------------------------------------------------
    def test_01_cantilever_convergence_and_analytical(self):
        mat_pla, _ = fea_worker.resolve_material("PLA", None, None)
        E, nu = mat_pla["E_mpa"], mat_pla["nu"]
        L, b, h, F = 100.0, 10.0, 10.0, 10.0
        I = b * (h ** 3) / 12.0
        G = E / (2.0 * (1.0 + nu))
        kappa = 10.0 * (1.0 + nu) / (12.0 + 11.0 * nu)
        w_eb = F * (L ** 3) / (3.0 * E * I)
        w_timo = w_eb + F * L / (kappa * G * b * h)
        root_reg = _face_region(self.beam_step, [0.0, 5.0, 5.0], [-1.0, 0.0, 0.0])
        tip_reg = _face_region(self.beam_step, [100.0, 5.0, 5.0], [1.0, 0.0, 0.0])

        deflections = []
        for idx, mh in enumerate((6.0, 3.0, 2.0)):
            res = fea_worker.solve_request({
                "id": 100 + idx,
                "stepFile": self.beam_step,
                "body": 0,
                "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
                "forces": [{"id": "f1", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -F]}],
                "material": "PLA",
                "quality": "standard",
                "maxhOverride": mh,
                "includeFields": (idx == 2),
            })
            self.assertTrue(res["ok"], f"Cantilever solve failed: {res}")
            rb = res["reactionBalance"]
            self.assertTrue(rb["balanced"])
            self.assertLessEqual(rb["forceErrorPct"], 0.1)
            self.assertLessEqual(rb["momentErrorPct"], 0.1)
            deflections.append(res["metrics"]["maxDeflectionMm"])

            if idx == 2:
                # Verify mid-span bending stress sigma_xx(x, z) = F*(L - x)*(z - h/2)/I <= 2%
                fields = res["fields"]
                gp_c = _decode_f32(fields["gpCoordsB64"], (fields["gpCount"], 3))
                gp_s = _decode_f32(fields["gpStressesB64"], (1, fields["gpCount"], 6))[0]
                mask = (np.abs(gp_c[:, 0] - 50.0) < 5.0) & (gp_c[:, 2] > 7.5)
                self.assertGreater(int(mask.sum()), 10)
                sxx_fea = gp_s[mask, 0]
                sxx_ana = F * (L - gp_c[mask, 0]) * (gp_c[mask, 2] - h / 2.0) / I
                rel_err_pct = 100.0 * float(np.mean(np.abs(sxx_fea - sxx_ana)) / np.mean(np.abs(sxx_ana)))
                self.assertLessEqual(rel_err_pct, 2.0, f"Mid-span bending stress error {rel_err_pct:.2f}% > 2%")

        # Monotonic stiffening-relief convergence as mesh refines (conforming FEM approaches from below).
        self.assertLess(deflections[0], deflections[1])
        self.assertLess(deflections[1], deflections[2])
        # Converged deflection within 2% of both Timoshenko and Euler-Bernoulli.
        err_timo_pct = 100.0 * abs(deflections[-1] - w_timo) / w_timo
        err_eb_pct = 100.0 * abs(deflections[-1] - w_eb) / w_eb
        print(f"\n  [cantilever] w={deflections[-1]:.5f}mm (err_Timo={err_timo_pct:.2f}%, err_EB={err_eb_pct:.2f}%), midSpan_sig_err={rel_err_pct:.2f}%")
        self.assertLessEqual(err_timo_pct, 2.0, f"Tip deflection error vs Timoshenko {err_timo_pct:.2f}% > 2%")
        self.assertLessEqual(err_eb_pct, 2.0, f"Tip deflection error vs Euler-Bernoulli {err_eb_pct:.2f}% > 2%")

    # -----------------------------------------------------------------------
    # 2. Curved 180-deg hook: Winkler closed-form inner-fiber stress <= 2%
    #    and reaction balance <= 0.1%
    # -----------------------------------------------------------------------
    def test_02_curved_hook_winkler(self):
        Ri, Ro, b = 15.0, 25.0, 2.0
        h = Ro - Ri
        Rc = 0.5 * (Ri + Ro)
        rn = h / math.log(Ro / Ri)
        e_w = Rc - rn
        F = 10.0
        M = F * (25.0 + Rc)  # load applied at x=25, apex centroid at x=-20 => lever arm 45 mm
        A = b * h

        top_leg_reg = _face_region(self.hook_step, [25.0, 20.0, 1.0], [1.0, 0.0, 0.0])
        bot_leg_reg = _face_region(self.hook_step, [25.0, -20.0, 1.0], [1.0, 0.0, 0.0])
        res = fea_worker.solve_request({
            "id": 201,
            "stepFile": self.hook_step,
            "body": 0,
            "clamps": [{"id": "c1", "label": "top_leg", "regions": [top_leg_reg]}],
            "forces": [{"id": "f1", "label": "bot_leg", "regions": [bot_leg_reg], "vector": [0.0, -F, 0.0]}],
            "material": "PLA",
            "quality": "standard",
            "maxhOverride": 1.8,
            "includeFields": True,
        })
        self.assertTrue(res["ok"], f"Curved hook solve failed: {res}")
        rb = res["reactionBalance"]
        self.assertTrue(rb["balanced"])
        self.assertLessEqual(rb["forceErrorPct"], 0.1)
        self.assertLessEqual(rb["momentErrorPct"], 0.1)

        fields = res["fields"]
        gp_c = _decode_f32(fields["gpCoordsB64"], (fields["gpCount"], 3))
        gp_s = _decode_f32(fields["gpStressesB64"], (1, fields["gpCount"], 6))[0]

        # Compare Gauss points near apex inner fiber (|y| < 1.5, r in [Ri, Ri + 2.5]) against exact Winkler sigma_theta(r).
        r_gp = np.hypot(gp_c[:, 0], gp_c[:, 1])
        mask = (gp_c[:, 0] < -14.0) & (np.abs(gp_c[:, 1]) < 1.5) & (r_gp < Ri + 2.5)
        self.assertGreater(int(mask.sum()), 8)
        sig_yy_fea = gp_s[mask, 1]
        sig_winkler = F / A + M * (rn - r_gp[mask]) / (A * e_w * r_gp[mask])
        rel_err_pct = 100.0 * float(np.mean(np.abs(sig_yy_fea - sig_winkler)) / np.mean(np.abs(sig_winkler)))
        print(f"\n  [winkler hook] inner-fiber GP mean_err={rel_err_pct:.3f}% (n_gp={int(mask.sum())})")
        self.assertLessEqual(rel_err_pct, 2.0, f"Winkler inner-fiber stress error {rel_err_pct:.2f}% > 2%")

    # -----------------------------------------------------------------------
    # 3. Thick-walled pressurized cylinder (Lamé): radial disp & hoop stress <= 2%
    # -----------------------------------------------------------------------
    def test_03_lame_thick_walled_cylinder(self):
        Ri, Ro, H = 10.0, 20.0, 10.0
        p_i = 10.0
        mat_pla, _ = fea_worker.resolve_material("PLA", None, None)
        E, nu = mat_pla["E_mpa"], mat_pla["nu"]

        # Quarter-annulus plane-strain symmetry rollers: x=0 fixes u_x, y=0 fixes u_y, z=0 and z=H fix u_z.
        res = fea_worker.solve_request({
            "id": 301,
            "stepFile": self.lame_step,
            "body": 0,
            "clamps": [
                {"id": "sym_x", "label": "x=0", "regions": [_face_region(self.lame_step, [0.0, 15.0, 5.0], [-1.0, 0.0, 0.0])], "axes": ["x"]},
                {"id": "sym_y", "label": "y=0", "regions": [_face_region(self.lame_step, [15.0, 0.0, 5.0], [0.0, -1.0, 0.0])], "axes": ["y"]},
                {"id": "sym_z0", "label": "z=0", "regions": [_face_region(self.lame_step, [10.6, 10.6, 0.0], [0.0, 0.0, -1.0])], "axes": ["z"]},
                {"id": "sym_zH", "label": "z=H", "regions": [_face_region(self.lame_step, [10.6, 10.6, H], [0.0, 0.0, 1.0])], "axes": ["z"]},
            ],
            "forces": [
                {
                    "id": "p_in",
                    "label": "internal_pressure",
                    "regions": [_face_region(self.lame_step, [Ri / math.sqrt(2.0), Ri / math.sqrt(2.0), 5.0])],
                    "pressureMpa": p_i,
                }
            ],
            "material": "PLA",
            "quality": "standard",
            "maxhOverride": 2.2,
            "includeFields": True,
        })
        self.assertTrue(res["ok"], f"Lamé cylinder solve failed: {res}")
        rb = res["reactionBalance"]
        self.assertTrue(rb["balanced"])
        self.assertLessEqual(rb["forceErrorPct"], 0.1)
        self.assertLessEqual(rb["momentErrorPct"], 0.1)

        fields = res["fields"]
        gp_c = _decode_f32(fields["gpCoordsB64"], (fields["gpCount"], 3))
        gp_u = _decode_f32(fields["gpDisplacementsB64"], (1, fields["gpCount"], 3))[0]
        gp_s = _decode_f32(fields["gpStressesB64"], (1, fields["gpCount"], 6))[0]

        r = np.hypot(gp_c[:, 0], gp_c[:, 1])
        ct = gp_c[:, 0] / r
        st = gp_c[:, 1] / r
        ur_fea = gp_u[:, 0] * ct + gp_u[:, 1] * st
        # Hoop stress sigma_theta = sxx*sin^2 + syy*cos^2 - 2*sxy*sin*cos
        stheta_fea = gp_s[:, 0] * (st ** 2) + gp_s[:, 1] * (ct ** 2) - 2.0 * gp_s[:, 3] * st * ct
        # Radial stress sigma_r = sxx*cos^2 + syy*sin^2 + 2*sxy*sin*cos
        sr_fea = gp_s[:, 0] * (ct ** 2) + gp_s[:, 1] * (st ** 2) + 2.0 * gp_s[:, 3] * st * ct

        k_fac = p_i * (Ri ** 2) / (Ro ** 2 - Ri ** 2)
        ur_exact = ((1.0 + nu) / E) * k_fac * ((1.0 - 2.0 * nu) * r + (Ro ** 2) / r)
        stheta_exact = k_fac * (1.0 + (Ro ** 2) / (r ** 2))
        sr_exact = k_fac * (1.0 - (Ro ** 2) / (r ** 2))

        ur_err_pct = 100.0 * float(np.max(np.abs(ur_fea - ur_exact)) / np.max(np.abs(ur_exact)))
        stheta_err_pct = 100.0 * float(np.mean(np.abs(stheta_fea - stheta_exact)) / np.mean(np.abs(stheta_exact)))
        sr_err_pct = 100.0 * float(np.mean(np.abs(sr_fea - sr_exact)) / np.max(np.abs(sr_exact)))
        print(f"\n  [lame cylinder] ur_max_err={ur_err_pct:.4f}%, stheta_mean_err={stheta_err_pct:.4f}%, sr_mean_err={sr_err_pct:.4f}%")
        self.assertLessEqual(ur_err_pct, 2.0, f"Lamé radial displacement error {ur_err_pct:.3f}% > 2%")
        self.assertLessEqual(stheta_err_pct, 2.0, f"Lamé hoop stress error {stheta_err_pct:.3f}% > 2%")
        self.assertLessEqual(sr_err_pct, 2.0, f"Lamé radial stress error {sr_err_pct:.3f}% > 2%")

    # -----------------------------------------------------------------------
    # 4. Wall bracket: back-face vs screw-seat sensitivity + gusset toe peak
    # -----------------------------------------------------------------------
    def test_04_wall_bracket_fixture_and_singularity(self):
        # Identify exact OCC face names for the two countersunk M4 screw seats
        solid_info = fea_worker.load_step_solid(self.bracket_step, 0, None)
        screw_fids = []
        for f in solid_info["faces"]:
            bb = f["bbox"]
            # Faces strictly inside the two screw holes (excluding x=0 wall back face)
            in_left = bb[0] >= -0.05 and bb[3] <= 5.05 and bb[1] >= -21.0 and bb[4] <= -9.0 and bb[2] >= 44.0 and bb[5] <= 56.0
            in_right = bb[0] >= -0.05 and bb[3] <= 5.05 and bb[1] >= 9.0 and bb[4] <= 21.0 and bb[2] >= 44.0 and bb[5] <= 56.0
            if (in_left or in_right) and not (abs(bb[0]) < 0.02 and abs(bb[3]) < 0.02):
                screw_fids.append(f["name"])
        self.assertGreaterEqual(len(screw_fids), 4)

        wall_back_reg = _face_region(self.bracket_step, [0.0, 0.0, 35.0], [-1.0, 0.0, 0.0])
        arm_end_reg = _face_region(self.bracket_step, [60.0, 0.0, 2.5], [1.0, 0.0, 0.0])
        force_arm = [{"id": "f1", "label": "arm_end", "regions": [arm_end_reg], "vector": [0.0, 0.0, -49.0]}]

        res_back = fea_worker.solve_request({
            "id": 401, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_back", "label": "wall_back", "regions": [wall_back_reg]}],
            "forces": force_arm, "material": "PLA", "quality": "standard", "maxhOverride": 4.0,
            "includeFields": False, "checkRefinement": True,
        })
        res_screw = fea_worker.solve_request({
            "id": 402, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_screw", "label": "screw_seats", "faceIds": screw_fids}],
            "forces": force_arm, "material": "PLA", "quality": "standard", "maxhOverride": 4.0,
            "includeFields": False,
        })
        self.assertTrue(res_back["ok"], f"Wall bracket back-face solve failed: {res_back}")
        self.assertTrue(res_screw["ok"], f"Wall bracket screw-seat solve failed: {res_screw}")

        # Verify large fixture sensitivity (> 2.0x deflection jump when clamping only M4 screw seats).
        ratio = res_screw["metrics"]["maxDeflectionMm"] / res_back["metrics"]["maxDeflectionMm"]
        self.assertGreater(ratio, 2.0, f"Expected >=2x screw-seat deflection jump, got {ratio:.2f}x")
        self.assertTrue(res_back["metrics"]["refinementChecked"])
        self.assertTrue(res_back["metrics"]["singularitySuspected"])

        # Explicit coarse -> fine gusset toe check: raw peak grows much faster than deflection & p99.5.
        res_coarse = fea_worker.solve_request({
            "id": 403, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_back", "label": "wall_back", "regions": [wall_back_reg]}],
            "forces": force_arm, "material": "PLA", "quality": "fast", "maxhOverride": 6.0, "includeFields": False,
        })
        res_fine = fea_worker.solve_request({
            "id": 404, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_back", "label": "wall_back", "regions": [wall_back_reg]}],
            "forces": force_arm, "material": "PLA", "quality": "fine", "maxhOverride": 2.2, "includeFields": False,
        })
        self.assertTrue(res_coarse["ok"] and res_fine["ok"])
        w_shift = abs(res_fine["metrics"]["maxDeflectionMm"] - res_coarse["metrics"]["maxDeflectionMm"]) / res_coarse["metrics"]["maxDeflectionMm"]
        p995_shift = abs(res_fine["metrics"]["p995StressMpa"] - res_coarse["metrics"]["p995StressMpa"]) / res_coarse["metrics"]["p995StressMpa"]
        peak_growth = (res_fine["metrics"]["peakStressMpa"] - res_coarse["metrics"]["peakStressMpa"]) / res_coarse["metrics"]["peakStressMpa"]
        self.assertLess(w_shift, 0.04, f"Deflection moved {w_shift*100:.1f}% on refinement")
        self.assertLess(p995_shift, 0.12, f"p99.5 moved {p995_shift*100:.1f}% on refinement")
        self.assertGreater(peak_growth, 0.25, f"Expected gusset toe peak growth >25%, got {peak_growth*100:.1f}%")

    # -----------------------------------------------------------------------
    # 5. Strict Refusals, Partial Patch & Persistent Stdio Worker Protocol
    # -----------------------------------------------------------------------
    def test_05_strict_refusals(self):
        root_reg = _face_region(self.beam_step, [0.0, 5.0, 5.0], [-1.0, 0.0, 0.0])
        tip_reg = _face_region(self.beam_step, [100.0, 5.0, 5.0], [1.0, 0.0, 0.0])
        base_force = [{"id": "f1", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -10.0]}]
        base_clamp = [{"id": "c1", "label": "root", "regions": [root_reg]}]

        # 5a. Zero clamps -> underconstrained
        r_zero = fea_worker.solve_request({
            "id": 501, "stepFile": self.beam_step, "body": 0, "clamps": [], "forces": base_force, "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_zero["ok"])
        self.assertEqual(r_zero["code"], "underconstrained")

        # 5b. Single-axis roller only (free translation in x,y and rotation about z) -> underconstrained
        r_roller = fea_worker.solve_request({
            "id": 502, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "roller", "regions": [root_reg], "axes": ["x"]}],
            "forces": base_force, "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_roller["ok"])
        self.assertEqual(r_roller["code"], "underconstrained")

        # 5c. Collinear two-corner clamp along straight edge x=0, z=0 (free rotation about Y) -> underconstrained
        r_col = fea_worker.solve_request({
            "id": 503, "stepFile": self.beam_step, "body": 0,
            "clamps": [
                {"id": "c1", "label": "corner1", "point": [0.0, 0.0, 0.0], "normal": [-1.0, 0.0, 0.0], "radius": 0.25},
                {"id": "c2", "label": "corner2", "point": [0.0, 10.0, 0.0], "normal": [-1.0, 0.0, 0.0], "radius": 0.25},
            ],
            "forces": base_force, "material": "PLA", "quality": "fast", "maxhOverride": 6.0, "includeFields": False,
        })
        self.assertFalse(r_col["ok"])
        self.assertEqual(r_col["code"], "underconstrained")

        # 5c-2. Single-point clamp at one corner (free rotation about all 3 axes) -> underconstrained
        r_pt = fea_worker.solve_request({
            "id": 5031, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "pin", "point": [0.0, 0.0, 0.0], "normal": [-1.0, 0.0, 0.0], "radius": 0.25}],
            "forces": base_force, "material": "PLA", "quality": "fast", "maxhOverride": 6.0, "includeFields": False,
        })
        self.assertFalse(r_pt["ok"])
        self.assertEqual(r_pt["code"], "underconstrained")

        # 5d. Unmatched clamp (point 50 mm away in empty space) -> unmatched_clamp
        r_uc = fea_worker.solve_request({
            "id": 504, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "nowhere", "point": [500.0, 500.0, 500.0]}],
            "forces": base_force, "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_uc["ok"])
        self.assertEqual(r_uc["code"], "unmatched_clamp")

        # 5e. Unmatched load (point 50 mm away in empty space) -> unmatched_load
        r_ul = fea_worker.solve_request({
            "id": 505, "stepFile": self.beam_step, "body": 0,
            "clamps": base_clamp,
            "forces": [{"id": "f1", "label": "nowhere", "point": [500.0, 500.0, 500.0], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_ul["ok"])
        self.assertEqual(r_ul["code"], "unmatched_load")

        # 5f. TPU & elastomer refusal -> unsupported_material
        for mat_name in ("TPU", "TPU-95A", "Bambu TPU 95A HF", "TPE", "UnknownPolymer"):
            r_mat = fea_worker.solve_request({
                "id": 506, "stepFile": self.beam_step, "body": 0,
                "clamps": base_clamp, "forces": base_force, "material": mat_name, "quality": "fast", "includeFields": False,
            })
            self.assertFalse(r_mat["ok"], f"{mat_name} should have been refused")
            self.assertEqual(r_mat["code"], "unsupported_material")

        # 5g. DOF cap exceeded -> solver_limit
        r_dof = fea_worker.solve_request({
            "id": 507, "stepFile": self.beam_step, "body": 0,
            "clamps": base_clamp, "forces": base_force, "material": "PLA",
            "quality": "standard", "maxDofs": 500, "includeFields": False,
        })
        self.assertFalse(r_dof["ok"])
        self.assertEqual(r_dof["code"], "solver_limit")

        # 5h. Localized circular partial-patch force on large top face -> exact equilibrium <= 0.1%
        r_patch = fea_worker.solve_request({
            "id": 508, "stepFile": self.beam_step, "body": 0,
            "clamps": base_clamp,
            "forces": [{"id": "f1", "label": "pad", "point": [90.0, 5.0, 10.0], "normal": [0.0, 0.0, 1.0], "radius": 4.0, "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(r_patch["ok"], f"Patch load solve failed: {r_patch}")
        self.assertTrue(r_patch["reactionBalance"]["balanced"])
        self.assertLess(r_patch["forces"][0]["matchedAreaMm2"], 60.0)
        self.assertGreater(r_patch["forces"][0]["matchedAreaMm2"], 35.0)

        # 5i. Persistent warm stdio JSON-lines worker check (clean JSON, zero stdout pollution, cache hit)
        reqs = [
            {"id": 1, "stepFile": self.beam_step, "body": 0, "clamps": base_clamp, "forces": base_force, "material": "PLA", "quality": "fast", "includeFields": False},
            {"id": 2, "stepFile": self.beam_step, "body": 0, "clamps": base_clamp, "forces": base_force, "material": "PLA", "quality": "fast", "includeFields": False},
        ]
        payload = "\n".join(json.dumps(r) for r in reqs) + "\n"
        proc = subprocess.run(
            [FEA_PY, "-I", os.path.join(THIS_DIR, "worker.py")],
            input=payload,
            capture_output=True,
            text=True,
            check=True,
        )
        lines = [l for l in proc.stdout.splitlines() if l.strip()]
        self.assertEqual(len(lines), 2)
        d1, d2 = json.loads(lines[0]), json.loads(lines[1])
        self.assertTrue(d1["ok"] and d2["ok"])
        self.assertTrue(d2["meshStats"]["meshHit"])
        self.assertTrue(d2["meshStats"]["factorHit"])

    # -----------------------------------------------------------------------
    # 6. 100-Combination Two-Force Superposition Check
    # -----------------------------------------------------------------------
    def test_06_hundred_combo_two_force_superposition(self):
        # Use asymmetric wall bracket with two non-collinear angled forces so cancellation
        # and sign reversal exercise every stress tensor component and moving hotspots!
        clamps = [{"id": "c_back", "label": "wall_back", "regions": [_face_region(self.bracket_step, [0.0, 0.0, 35.0], [-1.0, 0.0, 0.0])]}]
        f1_base = np.array([0.0, 0.0, -30.0], dtype=np.float64)
        f2_base = np.array([12.0, 18.0, 24.0], dtype=np.float64)

        forces_basis = [
            {"id": "f1", "label": "arm_end", "regions": [_face_region(self.bracket_step, [60.0, 0.0, 2.5], [1.0, 0.0, 0.0])], "vector": f1_base.tolist()},
            {"id": "f2", "label": "arm_side", "regions": [_face_region(self.bracket_step, [35.0, 25.0, 2.5], [0.0, 1.0, 0.0])], "vector": f2_base.tolist()},
        ]
        basis_res = fea_worker.solve_request({
            "id": 600,
            "stepFile": self.bracket_step,
            "body": 0,
            "clamps": clamps,
            "forces": forces_basis,
            "material": "PLA",
            "quality": "fast",
            "maxhOverride": 5.5,
            "includeFields": True,
        })
        self.assertTrue(basis_res["ok"], f"Basis solve failed: {basis_res}")
        fields = basis_res["fields"]
        gp_count = fields["gpCount"]
        v_count = fields["vertexCount"]
        h_mm = basis_res["meshStats"]["hMm"]
        brittle = basis_res["material"]["brittle"]

        gp_coords = _decode_f32(fields["gpCoordsB64"], (gp_count, 3))
        gp_weights = _decode_f32(fields["gpWeightsB64"], (gp_count,))
        gp_sig_basis = _decode_f32(fields["gpStressesB64"], (2, gp_count, 6))
        gp_u_basis = _decode_f32(fields["gpDisplacementsB64"], (2, gp_count, 3))
        surf_u_basis = _decode_f32(fields["displacementsB64"], (2, v_count, 3))

        # 10 x 10 = 100 combinations sweeping -1.5 .. +1.5 through 0 and near-cancellation
        scales_1 = (-1.5, -1.0, -0.5, -0.25, 0.0, 0.25, 0.5, 0.75, 1.0, 1.5)
        scales_2 = (-1.5, -1.0, -0.6, -0.2, 0.1, 0.4, 0.75, 1.0, 1.25, 1.5)

        max_defl_err_pct = 0.0
        max_p995_err_pct = 0.0
        max_hotspot_dist = 0.0
        checked = 0

        for s1 in scales_1:
            for s2 in scales_2:
                # Build active non-zero forces for independent NGSolve solve (uses cached mesh & factorization!)
                active_forces = []
                if abs(s1) > 1e-9:
                    active_forces.append({**forces_basis[0], "vector": (f1_base * s1).tolist()})
                if abs(s2) > 1e-9:
                    active_forces.append({**forces_basis[1], "vector": (f2_base * s2).tolist()})
                ind = fea_worker.solve_request({
                    "id": 700 + checked,
                    "stepFile": self.bracket_step,
                    "body": 0,
                    "clamps": clamps,
                    "forces": active_forces,
                    "material": "PLA",
                    "quality": "fast",
                    "maxhOverride": 5.5,
                    "includeFields": False,
                })
                self.assertTrue(ind["ok"], f"Independent solve ({s1}, {s2}) failed: {ind}")
                self.assertTrue(ind["meshStats"]["factorHit"])

                # Superpose basis fields (exactly as simMath.ts does on the client)
                sup_surf_u = s1 * surf_u_basis[0] + s2 * surf_u_basis[1]
                sup_gp_u = s1 * gp_u_basis[0] + s2 * gp_u_basis[1]
                sup_defl = max(float(np.linalg.norm(sup_surf_u, axis=1).max()), float(np.linalg.norm(sup_gp_u, axis=1).max()))

                sup_sig = s1 * gp_sig_basis[0] + s2 * gp_sig_basis[1]
                sup_eff = fea_worker._effective_stress_array(sup_sig, brittle)
                sup_p995 = fea_worker._weighted_quantile(sup_eff, gp_weights, 0.995)
                sup_peak_at = gp_coords[int(np.argmax(sup_eff))]

                ind_m = ind["metrics"]
                defl_err = 100.0 * abs(sup_defl - ind_m["maxDeflectionMm"]) / max(ind_m["maxDeflectionMm"], 1e-9)
                p995_err = 100.0 * abs(sup_p995 - ind_m["p995StressMpa"]) / max(ind_m["p995StressMpa"], 1e-9)
                hs_dist = float(np.linalg.norm(sup_peak_at - np.array(ind_m["peakAt"])))

                max_defl_err_pct = max(max_defl_err_pct, defl_err)
                max_p995_err_pct = max(max_p995_err_pct, p995_err)
                max_hotspot_dist = max(max_hotspot_dist, hs_dist)

                self.assertLessEqual(defl_err, 1.0, f"({s1},{s2}) deflection err {defl_err:.4f}% > 1%")
                self.assertLessEqual(p995_err, 1.0, f"({s1},{s2}) p99.5 err {p995_err:.4f}% > 1%")
                self.assertLessEqual(hs_dist, h_mm, f"({s1},{s2}) hotspot drift {hs_dist:.3f}mm > h={h_mm:.3f}mm")
                checked += 1

        self.assertEqual(checked, 100)
        print(
            f"\n  [100-combo superposition] max_defl_err={max_defl_err_pct:.5f}%, "
            f"max_p995_err={max_p995_err_pct:.5f}%, max_hotspot_dist={max_hotspot_dist:.5f} mm (h={h_mm:.2f} mm)"
        )

    # -----------------------------------------------------------------------
    # 7. Finding #1: Ring faces with holes and cylindrical bores
    # -----------------------------------------------------------------------
    def test_07_ring_faces_and_cylindrical_bores(self):
        # 7a. Tube (OD 40 / ID 30 x 80): all 4 faces (outer wall, inner bore, top/bottom rings) match cleanly.
        tube_faces = self.meta["tube"]
        self.assertEqual(len(tube_faces), 4)
        bot_ring = [f for f in tube_faces if abs(f["bbox"][2]) < 0.01 and abs(f["bbox"][5]) < 0.01][0]
        top_ring = [f for f in tube_faces if abs(f["bbox"][2] - 80.0) < 0.01 and abs(f["bbox"][5] - 80.0) < 0.01][0]
        inner_bore = [f for f in tube_faces if abs(f["bbox"][3] - 15.0) < 0.1 and abs(f["bbox"][5] - 80.0) < 0.1][0]
        outer_wall = [f for f in tube_faces if abs(f["bbox"][3] - 20.0) < 0.1 and abs(f["bbox"][5] - 80.0) < 0.1][0]

        res_tube = fea_worker.solve_request({
            "id": 701, "stepFile": self.tube_step, "body": 0,
            "clamps": [{"id": "c_bot", "label": "bottom_ring", "regions": [bot_ring]}],
            "forces": [{"id": "f_top", "label": "top_ring", "regions": [top_ring], "vector": [0.0, 0.0, -500.0]}],
            "material": "PETG", "quality": "fast", "includeFields": False,
        })
        self.assertTrue(res_tube["ok"], f"Tube ring-face solve failed: {res_tube}")
        self.assertTrue(res_tube["reactionBalance"]["balanced"])
        self.assertAlmostEqual(res_tube["clamps"][0]["matchedAreaMm2"], math.pi * (20**2 - 15**2), delta=15.0)

        # Verify inner bore and outer wall also match distinctly (both build123d UV-midpoint center AND viewport axis center with arbitrary normal).
        res_bore = fea_worker.solve_request({
            "id": 702, "stepFile": self.tube_step, "body": 0,
            "clamps": [{"id": "c_bore", "label": "inner_bore", "regions": [inner_bore]}],
            "forces": [{"id": "f_out", "label": "outer_wall", "regions": [outer_wall], "vector": [100.0, 0.0, 0.0]}],
            "material": "PETG", "quality": "fast", "includeFields": False,
        })
        self.assertTrue(res_bore["ok"], f"Tube bore/outer solve failed: {res_bore}")
        self.assertAlmostEqual(res_bore["clamps"][0]["matchedAreaMm2"], 2 * math.pi * 15 * 80, delta=120.0)
        self.assertAlmostEqual(res_bore["forces"][0]["matchedAreaMm2"], 2 * math.pi * 20 * 80, delta=150.0)

        # Viewport meshbin-style bore descriptor: axis center (0,0,40) in empty hole space + arbitrary normal (0,0,1).
        bore_axis_reg = {**inner_bore, "center": [0.0, 0.0, 40.0], "normal": [0.0, 0.0, 1.0]}
        res_bore_vp = fea_worker.solve_request({
            "id": 7021, "stepFile": self.tube_step, "body": 0,
            "clamps": [{"id": "c_bore_vp", "label": "bore_viewport", "regions": [bore_axis_reg]}],
            "forces": [{"id": "f_top", "label": "top_ring", "regions": [top_ring], "vector": [0.0, 0.0, -200.0]}],
            "material": "PETG", "quality": "fast", "includeFields": False,
        })
        self.assertTrue(res_bore_vp["ok"], f"Viewport axis-centered bore failed: {res_bore_vp}")
        self.assertTrue(res_bore_vp["reactionBalance"]["balanced"])

        # 7b. Plate 60x40x6 with 30 mm central bore: top ring, bottom ring, and bore wall all match.
        pb_faces = self.meta["plate_bore30"]
        pb_bore = [f for f in pb_faces if abs(f["area"] - 2 * math.pi * 15 * 6) < 20.0][0]
        pb_top = [f for f in pb_faces if abs(f["bbox"][2] - 6.0) < 0.01 and abs(f["bbox"][5] - 6.0) < 0.01][0]
        res_pb = fea_worker.solve_request({
            "id": 703, "stepFile": self.plate_bore_step, "body": 0,
            "clamps": [{"id": "c_bore", "label": "bore30", "regions": [pb_bore]}],
            "forces": [{"id": "f_top", "label": "top_ring", "regions": [pb_top], "vector": [0.0, 0.0, -100.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertTrue(res_pb["ok"], f"Plate with 30mm bore failed: {res_pb}")
        self.assertTrue(res_pb["reactionBalance"]["balanced"])

        # 7c. Plate 60x40x6 with M5 hole: bore wall matches cleanly.
        m5_faces = self.meta["plate_m5"]
        m5_bore = [f for f in m5_faces if abs(f["area"] - 2 * math.pi * 2.5 * 6) < 5.0][0]
        m5_end = [f for f in m5_faces if abs(f["bbox"][0] - 60.0) < 0.01 and abs(f["bbox"][3] - 60.0) < 0.01][0]
        res_m5 = fea_worker.solve_request({
            "id": 704, "stepFile": self.plate_m5_step, "body": 0,
            "clamps": [{"id": "c_m5", "label": "m5_hole", "regions": [m5_bore]}],
            "forces": [{"id": "f_end", "label": "far_end", "regions": [m5_end], "vector": [0.0, 0.0, -50.0]}],
            "material": "PETG", "quality": "fast", "includeFields": False,
        })
        self.assertTrue(res_m5["ok"], f"Plate with M5 bore failed: {res_m5}")
        self.assertTrue(res_m5["reactionBalance"]["balanced"])
        print(f"\n  [ring/bore] tube_A={res_tube['clamps'][0]['matchedAreaMm2']:.1f}, bore30_ok=True, m5_A={res_m5['clamps'][0]['matchedAreaMm2']:.1f}")

    # -----------------------------------------------------------------------
    # 8. Finding #2: Small overloaded feature (dia 4x14 peg on 60 mm block)
    # -----------------------------------------------------------------------
    def test_08_small_overloaded_peg_hot_region(self):
        peg_faces = self.meta["peg_block"]
        root_face = [f for f in peg_faces if abs(f["bbox"][0]) < 0.01 and abs(f["bbox"][3]) < 0.01][0]
        tip_face = [f for f in peg_faces if abs(f["bbox"][0] - 74.0) < 0.05 and abs(f["bbox"][3] - 74.0) < 0.05][0]

        res = fea_worker.solve_request({
            "id": 801, "stepFile": self.peg_step, "body": 0,
            "clamps": [{"id": "c_root", "label": "block_back", "regions": [root_face]}],
            "forces": [{"id": "f_tip", "label": "peg_tip", "regions": [tip_face], "vector": [0.0, 0.0, -100.0]}],
            "material": "PETG", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(res["ok"], f"Peg-on-block solve failed: {res}")
        m = res["metrics"]
        print(
            f"\n  [peg on block] p995={m['p995StressMpa']:.2f}, hot={m['hotRegionStressMpa']:.2f}, "
            f"peak={m['peakStressMpa']:.2f}, ratio={m['referenceRatio']:.3f}, ratioXy={m['referenceRatioXy']:.3f}, "
            f"sing={m['singularitySuspected']}"
        )
        # True peg-root bending stress is ~223 MPa (5.3x over 42 MPa PETG limit).
        self.assertGreater(m["hotRegionStressMpa"], 140.0)
        self.assertGreaterEqual(m["designStressMpa"], m["hotRegionStressMpa"])
        self.assertLess(m["referenceRatioXy"], 0.35)
        self.assertLess(m["referenceRatio"], 0.35)
        # X-layers (normal along peg axis) must also reflect severe peg-root interlayer overload.
        x_orient = [o for o in res["orientations"] if o["normal"][0] > 0.9][0]
        self.assertLess(x_orient["referenceRatio"], 0.30)
        self.assertFalse(m["singularitySuspected"], "Peg bending must not be mislabeled as a corner singularity")

        # Five tiny overloaded pegs/snap-hooks on a 60x60x60 PETG block: every one must catch overload cleanly.
        sf_summary = []
        for idx, (sf_name, sf_info) in enumerate(self.meta["small_features"].items()):
            sf_step = os.path.join(self.step_dir, f"{sf_name}.step")
            sf_faces = sf_info["faces"]
            sf_root = [f for f in sf_faces if abs(f["bbox"][0]) < 0.01 and abs(f["bbox"][3]) < 0.01][0]
            sf_tip = [
                f for f in sf_faces
                if abs(f["bbox"][0] - sf_info["tip_x"]) < 0.05 and abs(f["bbox"][3] - sf_info["tip_x"]) < 0.05
            ][0]
            sf_res = fea_worker.solve_request({
                "id": 810 + idx, "stepFile": sf_step, "body": 0,
                "clamps": [{"id": "c_r", "label": "block_back", "regions": [sf_root]}],
                "forces": [{"id": "f_t", "label": "feat_tip", "regions": [sf_tip], "vector": [0.0, 0.0, -sf_info["force_n"]]}],
                "material": "PETG", "quality": "standard", "includeFields": False,
            })
            self.assertTrue(sf_res["ok"], f"Small feature {sf_name} failed: {sf_res}")
            self.assertTrue(sf_res["reactionBalance"]["balanced"])
            sm = sf_res["metrics"]
            sf_summary.append((sf_name, round(sm["hotRegionStressMpa"], 2), round(sm["peakStressMpa"], 2), round(sm["referenceRatio"], 3), sm["singularitySuspected"], sf_res["meshStats"]["dofs"]))
            self.assertLess(sm["referenceRatio"], 0.95, f"{sf_name} missed overload: ratio={sm['referenceRatio']:.3f} (hot={sm['hotRegionStressMpa']:.2f}, peak={sm['peakStressMpa']:.2f})")
            self.assertFalse(sm["singularitySuspected"], f"{sf_name} falsely flagged as corner singularity")
        print(f"\n  [small features 60mm block] {sf_summary}")

    # -----------------------------------------------------------------------
    # 9. Finding #3: Thin cantilevers (1.2, 2, 3, 5, 10 mm) & smooth plate checkRefinement
    # -----------------------------------------------------------------------
    def test_09_thin_cantilevers_and_smooth_plate_refinement(self):
        # Exact analytical p99.5 for 20.0 MPa root bending stress is 18.03 MPa.
        exact_p995 = 18.03
        measured = []
        for idx, t in enumerate((1.2, 2.0, 3.0, 5.0, 10.0)):
            step_path = os.path.join(self.step_dir, f"cant_{t}.step")
            F = 20.0 * 20.0 * (t ** 2) / (6.0 * 100.0)
            root_reg = _face_region(step_path, [0.0, 0.0, 0.0], [-1.0, 0.0, 0.0])
            tip_reg = _face_region(step_path, [100.0, 0.0, 0.0], [1.0, 0.0, 0.0])
            res = fea_worker.solve_request({
                "id": 900 + idx, "stepFile": step_path, "body": 0,
                "clamps": [{"id": "c_r", "label": "root", "regions": [root_reg]}],
                "forces": [{"id": "f_t", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -F]}],
                "material": "PETG", "quality": "standard", "includeFields": False,
            })
            self.assertTrue(res["ok"], f"Thin cantilever t={t} failed: {res}")
            self.assertTrue(res["reactionBalance"]["balanced"])
            p995 = res["metrics"]["p995StressMpa"]
            peak = res["metrics"]["peakStressMpa"]
            rel_err_pct = 100.0 * (p995 - exact_p995) / exact_p995
            measured.append((t, round(p995, 2), round(peak, 2), round(rel_err_pct, 2), res["meshStats"]["dofs"]))
            self.assertLessEqual(abs(rel_err_pct), 8.0, f"t={t} mm p99.5={p995:.2f} MPa vs exact {exact_p995} ({rel_err_pct:+.1f}%)")
            self.assertGreater(peak, 18.0)

        # Smooth 3 mm plate at 30 MPa root stress with checkRefinement=True must NOT report a singularity.
        step_3 = os.path.join(self.step_dir, "cant_3.0.step")
        F30 = 30.0 * 20.0 * (3.0 ** 2) / (6.0 * 100.0)
        res_smooth = fea_worker.solve_request({
            "id": 910, "stepFile": step_3, "body": 0,
            "clamps": [{"id": "c_r", "label": "root", "regions": [_face_region(step_3, [0.0, 0.0, 0.0], [-1.0, 0.0, 0.0])]}],
            "forces": [{"id": "f_t", "label": "tip", "regions": [_face_region(step_3, [100.0, 0.0, 0.0], [1.0, 0.0, 0.0])], "vector": [0.0, 0.0, -F30]}],
            "material": "PETG", "quality": "standard", "includeFields": False, "checkRefinement": True,
        })
        self.assertTrue(res_smooth["ok"], f"Smooth 3mm refinement solve failed: {res_smooth}")
        self.assertTrue(res_smooth["metrics"]["refinementChecked"])
        self.assertFalse(res_smooth["metrics"]["singularitySuspected"], f"Smooth 3 mm plate falsely flagged as singularity: {res_smooth['warnings']}")
        self.assertIn("converged", res_smooth["metrics"].get("refinementNote", "").lower())
        self.assertIn("no singularity confirmed", res_smooth["metrics"].get("refinementNote", "").lower())
        self.assertFalse(any("singularity" in w.lower() for w in res_smooth["warnings"]))

        # 45-deg sharp gusset toe on wall bracket: local peak refinement confirms singularity at BOTH fast and standard,
        # and the warning cites governing designStressMpa (hot-region stress), never misleadingly telling the user to rely on tiny p99.5.
        wb_back = _face_region(self.bracket_step, [0.0, 0.0, 35.0], [-1.0, 0.0, 0.0])
        wb_arm = _face_region(self.bracket_step, [60.0, 0.0, 2.5], [1.0, 0.0, 0.0])
        wb_req = {
            "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_back", "label": "wall_back", "regions": [wb_back]}],
            "forces": [{"id": "f_arm", "label": "arm_end", "regions": [wb_arm], "vector": [0.0, 0.0, -49.0]}],
            "material": "PLA", "includeFields": False, "checkRefinement": True,
        }
        for q_idx, qual in enumerate(("fast", "standard")):
            r_wb = fea_worker.solve_request({**wb_req, "id": 920 + q_idx, "quality": qual})
            self.assertTrue(r_wb["ok"], f"Wall bracket refinement ({qual}) failed: {r_wb}")
            wm = r_wb["metrics"]
            self.assertTrue(wm["refinementChecked"], f"{qual} refinement was not checked")
            self.assertTrue(wm["singularitySuspected"], f"{qual} refinement missed sharp 45-deg gusset singularity")
            design_str = f"{wm['designStressMpa']:.2f} MPa"
            self.assertIn(design_str, wm.get("refinementNote", ""), f"{qual} refinementNote missing governing design stress {design_str}")
            self.assertTrue(any(design_str in w for w in r_wb["warnings"]), f"{qual} warning missing governing design stress {design_str}: {r_wb['warnings']}")
            self.assertFalse(any("Use volume-weighted p99.5" in w for w in r_wb["warnings"]))

        # Skipped refinement (tight maxDofs where primary passes but refined pass exceeds DOF cap): never silently swallowed.
        r_skip = fea_worker.solve_request({**wb_req, "id": 925, "quality": "fast", "maxDofs": 18000})
        self.assertTrue(r_skip["ok"], f"Primary solve should still succeed when refinement exceeds cap: {r_skip}")
        self.assertFalse(r_skip["metrics"]["refinementChecked"])
        self.assertTrue(bool(r_skip["metrics"].get("refinementSkippedReason")))
        self.assertTrue(any("Mesh-refinement check was skipped:" in w for w in r_skip["warnings"]))
        print(f"\n  [thin cantilevers] (t, p995, peak, err%, dofs) = {measured}; smooth3_sing={res_smooth['metrics']['singularitySuspected']}")

    # -----------------------------------------------------------------------
    # 10. Finding #4: Rebuild stale faceId refusal (no bare-prefix hijack)
    # -----------------------------------------------------------------------
    def test_10_rebuild_stale_faceid_refusal(self):
        # Build faces JSON for beam80 (length grew from 60 to 80; face m1 moved from x=60 to x=80).
        faces_v2 = {
            "m0@0.0,5.0,5.0": {"body": 0, "center": [0.0, 5.0, 5.0], "normal": [-1.0, 0.0, 0.0], "area": 100.0, "bbox": [0.0, 0.0, 0.0, 0.0, 10.0, 10.0]},
            "m1@80.0,5.0,5.0": {"body": 0, "center": [80.0, 5.0, 5.0], "normal": [1.0, 0.0, 0.0], "area": 100.0, "bbox": [80.0, 0.0, 0.0, 80.0, 10.0, 10.0]},
        }
        faces_json = os.path.join(self.step_dir, "beam80_faces.json")
        with open(faces_json, "w", encoding="utf-8") as fp:
            json.dump(faces_v2, fp)

        # Stale tip faceId m1@60.0,5.0,5.0 MUST be refused (NOT silently hijacked to m1@80.0,5.0,5.0).
        res_stale = fea_worker.solve_request({
            "id": 1001, "stepFile": self.beam80_step, "facesFile": faces_json, "body": 0,
            "clamps": [{"id": "c1", "label": "root", "faceIds": ["m0@0.0,5.0,5.0"]}],
            "forces": [{"id": "f1", "label": "old_tip", "faceIds": ["m1@60.0,5.0,5.0"], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(res_stale["ok"], "Stale rebuilt faceId should have been refused")
        self.assertEqual(res_stale["code"], "unmatched_load")

        # Stale clamp faceId m1@60.0,5.0,5.0 MUST also be refused.
        res_stale_c = fea_worker.solve_request({
            "id": 1002, "stepFile": self.beam80_step, "facesFile": faces_json, "body": 0,
            "clamps": [{"id": "c1", "label": "old_end", "faceIds": ["m1@60.0,5.0,5.0"]}],
            "forces": [{"id": "f1", "label": "new_tip", "faceIds": ["m1@80.0,5.0,5.0"], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(res_stale_c["ok"])
        self.assertEqual(res_stale_c["code"], "unmatched_clamp")

        # Renumbered faceId whose exact coordinates STILL sit on the face (m9@0.0,5.0,5.0) succeeds.
        res_renum = fea_worker.solve_request({
            "id": 1003, "stepFile": self.beam80_step, "facesFile": faces_json, "body": 0,
            "clamps": [{"id": "c1", "label": "root_renum", "faceIds": ["m9@0.0,5.0,5.0"], "normal": [-1.0, 0.0, 0.0]}],
            "forces": [{"id": "f1", "label": "new_tip", "faceIds": ["m1@80.0,5.0,5.0"], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertTrue(res_renum["ok"], f"Exact-coordinate renumbered faceId should match: {res_renum}")

    # -----------------------------------------------------------------------
    # 11. Finding #5: Localized point loads, explicit face radius, NO 1.6x cliff
    # -----------------------------------------------------------------------
    def test_11_localized_point_loads_and_radius_continuity(self):
        step4 = os.path.join(self.step_dir, "cant_4.0.step")
        root_reg = _face_region(step4, [0.0, 0.0, 0.0], [-1.0, 0.0, 0.0])
        top_reg = _face_region(step4, [50.0, 0.0, 2.0], [0.0, 0.0, 1.0])

        # 11a. Python point load load((97,0,2), (0,0,-10)) without radius -> localized patch + default-radius warning.
        res_pt = fea_worker.solve_request({
            "id": 1101, "stepFile": step4, "body": 0,
            "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
            "forces": [{"id": "f_pt", "label": "tip_pt", "regions": [{"kind": "point", "center": [97.0, 0.0, 2.0]}], "vector": [0.0, 0.0, -10.0]}],
            "material": "PETG", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(res_pt["ok"], f"Point load solve failed: {res_pt}")
        self.assertTrue(res_pt["reactionBalance"]["balanced"])
        self.assertLess(res_pt["forces"][0]["matchedAreaMm2"], 120.0, "Point load must stay localized, not spread over 2000 mm^2 face")
        self.assertTrue(any("default radius" in w for w in res_pt["warnings"]))

        # Compare against uniform load over entire top face -> point load at x=97 must deflect > 2x more.
        res_unif = fea_worker.solve_request({
            "id": 1102, "stepFile": step4, "body": 0,
            "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
            "forces": [{"id": "f_u", "label": "whole_top", "regions": [top_reg], "vector": [0.0, 0.0, -10.0]}],
            "material": "PETG", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(res_unif["ok"])
        self.assertGreater(res_pt["metrics"]["maxDeflectionMm"], res_unif["metrics"]["maxDeflectionMm"] * 2.0)

        # UI anchor-moved point-only force {point, normal} (no faceIds/regions/radius) -> also localized circular patch.
        res_anchor = fea_worker.solve_request({
            "id": 11021, "stepFile": step4, "body": 0,
            "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
            "forces": [{"id": "f_move", "label": "moved_anchor", "point": [95.0, 0.0, 2.0], "normal": [0.0, 0.0, 1.0], "vector": [0.0, 0.0, -10.0]}],
            "material": "PETG", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(res_anchor["ok"], f"UI anchor-moved force failed: {res_anchor}")
        self.assertTrue(res_anchor["reactionBalance"]["balanced"])
        self.assertLess(res_anchor["forces"][0]["matchedAreaMm2"], 120.0)
        self.assertTrue(any("default radius" in w for w in res_anchor["warnings"]))

        # 11b. Explicit face radius load(top_face, (0,0,-10), radius=4) -> ~50.3 mm^2 patch (NOT 2000 mm^2).
        res_fr = fea_worker.solve_request({
            "id": 1103, "stepFile": step4, "body": 0,
            "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
            "forces": [{"id": "f_r", "label": "pad_r4", "regions": [top_reg], "radius": 4.0, "vector": [0.0, 0.0, -10.0]}],
            "material": "PETG", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(res_fr["ok"], f"Explicit face radius solve failed: {res_fr}")
        self.assertTrue(res_fr["reactionBalance"]["balanced"])
        self.assertAlmostEqual(res_fr["forces"][0]["matchedAreaMm2"], math.pi * 16.0, delta=6.0)

        # 11c. Smooth continuity across old 1.6x cliff (r=6 vs r=7 on 15x15=225 mm^2 top face).
        pb_bot = _face_region(self.patch_block_step, [0.0, 0.0, 0.0], [0.0, 0.0, -1.0])
        pb_top = _face_region(self.patch_block_step, [0.0, 0.0, 20.0], [0.0, 0.0, 1.0])
        areas = []
        for idx, rad in enumerate((5.0, 6.0, 7.0, 8.0)):
            r_c = fea_worker.solve_request({
                "id": 1110 + idx, "stepFile": self.patch_block_step, "body": 0,
                "clamps": [{"id": "c1", "label": "bot", "regions": [pb_bot]}],
                "forces": [{"id": "f1", "label": f"r{rad}", "regions": [pb_top], "radius": rad, "vector": [0.0, 0.0, -100.0]}],
                "material": "PETG", "quality": "fast", "includeFields": False,
            })
            self.assertTrue(r_c["ok"])
            areas.append(r_c["forces"][0]["matchedAreaMm2"])
        # Expected areas: pi*25=78.5, pi*36=113.1, pi*49=153.9, clipped_circle(r=8 on 15x15)~195 (NO snap to 225 at r=7!)
        self.assertAlmostEqual(areas[1], math.pi * 36.0, delta=8.0)
        self.assertAlmostEqual(areas[2], math.pi * 49.0, delta=10.0)
        self.assertLess(areas[2], 180.0, f"Radius 7 jumped to full face ({areas[2]} mm^2)!")
        self.assertLess(areas[0], areas[1])
        self.assertLess(areas[1], areas[2])
        self.assertLess(areas[2], areas[3])
        print(f"\n  [patch continuity] pt_A={res_pt['forces'][0]['matchedAreaMm2']:.1f}, r4_A={res_fr['forces'][0]['matchedAreaMm2']:.1f}, r5..8_A={areas}")

    # -----------------------------------------------------------------------
    # 12. Finding #11: Partially unmatched targets refused (never silently dropped)
    # -----------------------------------------------------------------------
    def test_12_partial_unmatched_refusal(self):
        root_reg = _face_region(self.beam_step, [0.0, 5.0, 5.0], [-1.0, 0.0, 0.0])
        tip_reg = _face_region(self.beam_step, [100.0, 5.0, 5.0], [1.0, 0.0, 0.0])
        bogus_face = {"kind": "face", "center": [500.0, 500.0, 500.0], "normal": [1.0, 0.0, 0.0], "area": 100.0, "bbox": [495, 495, 495, 505, 505, 505]}

        r_pc = fea_worker.solve_request({
            "id": 1201, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "partial_c", "regions": [root_reg, bogus_face]}],
            "forces": [{"id": "f1", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_pc["ok"])
        self.assertEqual(r_pc["code"], "unmatched_clamp")

        r_pf = fea_worker.solve_request({
            "id": 1202, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
            "forces": [{"id": "f1", "label": "partial_f", "regions": [tip_reg, {"kind": "point", "center": [500.0, 0.0, 0.0]}], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_pf["ok"])
        self.assertEqual(r_pf["code"], "unmatched_load")

        r_pfid = fea_worker.solve_request({
            "id": 1203, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "partial_fid", "faceIds": ["f_0", "m99@500.0,500.0,500.0"]}],
            "forces": [{"id": "f1", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_pfid["ok"])
        self.assertEqual(r_pfid["code"], "unmatched_clamp")

    # -----------------------------------------------------------------------
    # 13. Finding #12: Single-source material catalog & strict token matching
    # -----------------------------------------------------------------------
    def test_13_material_single_source_and_strict_tokens(self):
        # Load canonical MATERIAL_MECHANICAL directly from build123d/supports.py and verify exact agreement.
        sup_path = os.path.abspath(os.path.join(THIS_DIR, "..", "supports.py"))
        import importlib.util
        spec = importlib.util.spec_from_file_location("_test_supports", sup_path)
        sup_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sup_mod)

        # Fallback material table must stay 100% identical to canonical supports.MATERIAL_MECHANICAL.
        self.assertEqual(fea_worker._FALLBACK_MATERIAL_MECHANICAL, sup_mod.MATERIAL_MECHANICAL)

        for mat_id, expected in sup_mod.MATERIAL_MECHANICAL.items():
            if not expected.get("supported", True):
                with self.assertRaises(fea_worker.FeaRefusal) as ctx:
                    fea_worker.resolve_material(mat_id, None, None)
                self.assertEqual(ctx.exception.code, "unsupported_material")
                continue
            got, _ = fea_worker.resolve_material(mat_id, None, None)
            self.assertEqual(got["E_mpa"], expected["E_mpa"])
            self.assertEqual(got["nu"], expected["nu"])
            self.assertEqual(got["yieldXyMpa"], expected["yield_xy_mpa"])
            self.assertEqual(got["yieldZMpa"], expected["yield_z_mpa"])
            self.assertEqual(got["shearZMpa"], expected["shear_z_mpa"])
            if expected["printed"]:
                got_sus, _ = fea_worker.resolve_material(mat_id, None, {"sustained": True})
                self.assertAlmostEqual(got_sus["yieldXyMpa"], expected["yield_xy_mpa"] * expected["sustained_factor"], places=3)

        # Strict refusal of unsupported materials (no substring false matches like PC in PCTG/PCL or PA in Transparent).
        for bad_mat in ("PCTG", "PCL", "Transparent Resin", "PP", "PEEK", "Titanium", "TPU", "TPU-95A", "TPE", "Silicone", "Rubber"):
            with self.assertRaises(fea_worker.FeaRefusal, msg=f"{bad_mat} must be refused") as ctx:
                fea_worker.resolve_material(bad_mat, None, None)
            self.assertEqual(ctx.exception.code, "unsupported_material")

        # Valid token variants still resolve accurately.
        for alias, exp_id in (("Bambu PLA Basic", "PLA"), ("Generic PETG HF", "PETG"), ("PA6-CF", "PA"), ("PC-ABS", "PC-ABS"), ("6061-T6", "ALUMINUM"), ("304 Stainless", "STEEL")):
            got, _ = fea_worker.resolve_material(alias, None, None)
            self.assertEqual(got["id"], exp_id, f"{alias} resolved to {got['id']}, expected {exp_id}")

    # -----------------------------------------------------------------------
    # 14. Finding #14: Contact bounding box clamp(screw) on wall bracket
    # -----------------------------------------------------------------------
    def test_14_contact_bbox_screw_clamp(self):
        wall_back_reg = _face_region(self.bracket_step, [0.0, 0.0, 35.0], [-1.0, 0.0, 0.0])
        arm_end_reg = _face_region(self.bracket_step, [60.0, 0.0, 2.5], [1.0, 0.0, 0.0])
        force_arm = [{"id": "f1", "label": "arm_end", "regions": [arm_end_reg], "vector": [0.0, 0.0, -49.0]}]

        res_back = fea_worker.solve_request({
            "id": 1401, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_back", "label": "wall_back", "regions": [wall_back_reg]}],
            "forces": force_arm, "material": "PLA", "quality": "fast", "maxhOverride": 4.5, "includeFields": False,
        })
        res_contact = fea_worker.solve_request({
            "id": 1402, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_screws", "label": "screw_contact", "regions": self.meta["screw_contacts"]}],
            "forces": force_arm, "material": "PLA", "quality": "fast", "maxhOverride": 4.5, "includeFields": False,
        })
        self.assertTrue(res_back["ok"] and res_contact["ok"], f"Contact clamp failed: {res_contact}")
        self.assertTrue(res_contact["reactionBalance"]["balanced"])
        # Clamped area should be localized around the two screw holes, NOT the full 3500 mm^2 wall.
        self.assertLess(res_contact["clamps"][0]["matchedAreaMm2"], 600.0)
        ratio = res_contact["metrics"]["maxDeflectionMm"] / res_back["metrics"]["maxDeflectionMm"]
        self.assertGreater(ratio, 2.0, f"Contact screw clamp expected >2x deflection vs full back wall, got {ratio:.2f}x")

        # Floating contact box in empty space must be refused.
        res_miss = fea_worker.solve_request({
            "id": 1403, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_far", "label": "floating", "regions": [{"kind": "contact", "center": [500, 500, 500], "bbox": [495, 495, 495, 505, 505, 505]}]}],
            "forces": force_arm, "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(res_miss["ok"])
        self.assertEqual(res_miss["code"], "unmatched_clamp")

        # Through-screw in 60x40x6 plate (dia 4.2 hole at (15,20)): underside z=0 must NOT be clamped
        # for either composite head+shank `boxes` or a tight single bbox (bore ~79 mm^2 + head seat ~60 mm^2).
        m4_faces = self.meta["plate_m4"]
        m4_end = [f for f in m4_faces if abs(f["bbox"][0] - 60.0) < 0.01 and abs(f["bbox"][3] - 60.0) < 0.01][0]
        head_bb = [10.75, 15.75, 6.0, 19.25, 24.25, 10.0]
        shank_bb = [13.0, 18.0, -4.0, 17.0, 22.0, 6.0]
        flush_bb = [10.75, 15.75, 0.0, 19.25, 24.25, 10.0]
        short_bb = [10.75, 15.75, 0.5, 19.25, 24.25, 10.0]
        plate_areas = {}
        for p_idx, (lbl, reg) in enumerate((
            ("composite", {"kind": "contact", "center": [15.0, 20.0, 3.0], "bbox": [10.75, 15.75, -4.0, 19.25, 24.25, 10.0], "boxes": [head_bb, shank_bb]}),
            ("composite_extra_miss", {"kind": "contact", "center": [15.0, 20.0, 3.0], "boxes": [head_bb, shank_bb, [13.0, 18.0, -20.0, 17.0, 22.0, -10.0]]}),
            ("single_flush", {"kind": "contact", "center": [15.0, 20.0, 5.0], "bbox": flush_bb}),
            ("single_short", {"kind": "contact", "center": [15.0, 20.0, 5.0], "bbox": short_bb}),
        )):
            rp = fea_worker.solve_request({
                "id": 1410 + p_idx, "stepFile": self.plate_m4_step, "body": 0,
                "clamps": [{"id": "c_scr", "label": lbl, "regions": [reg]}],
                "forces": [{"id": "f_end", "label": "far_end", "regions": [m4_end], "vector": [0.0, 0.0, -20.0]}],
                "material": "PETG", "quality": "standard", "includeFields": False,
            })
            self.assertTrue(rp["ok"], f"Plate screw clamp ({lbl}) failed: {rp}")
            self.assertTrue(rp["reactionBalance"]["balanced"])
            cl_sum = rp["clamps"][0]
            plate_areas[lbl] = cl_sum["matchedAreaMm2"]
            # Exactly 2 faces (bore + top head seat) — underside face z=0 is excluded.
            self.assertEqual(cl_sum["matchedFaces"], 2, f"{lbl} clamped unexpected faces: {cl_sum}")
            self.assertGreater(cl_sum["matchedAreaMm2"], 100.0)
            self.assertLess(cl_sum["matchedAreaMm2"], 185.0)

        # Composite contact load also succeeds and skips any grazing contact cleanly; all-miss composite refuses.
        rp_load = fea_worker.solve_request({
            "id": 1420, "stepFile": self.plate_m4_step, "body": 0,
            "clamps": [{"id": "c_end", "label": "far_end", "regions": [m4_end]}],
            "forces": [{"id": "f_scr", "label": "screw_load", "regions": [{"kind": "contact", "center": [15.0, 20.0, 3.0], "boxes": [head_bb, shank_bb]}], "vector": [0.0, 0.0, -20.0]}],
            "material": "PETG", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(rp_load["ok"], f"Composite screw load failed: {rp_load}")
        self.assertTrue(rp_load["reactionBalance"]["balanced"])
        self.assertEqual(rp_load["forces"][0]["matchedFaces"], 2)

        rp_miss = fea_worker.solve_request({
            "id": 1421, "stepFile": self.plate_m4_step, "body": 0,
            "clamps": [{"id": "c_miss", "label": "all_miss", "regions": [{"kind": "contact", "center": [500, 500, 500], "boxes": [[495, 495, 495, 505, 505, 505], [498, 498, 480, 502, 502, 495]]}]}],
            "forces": [{"id": "f_end", "label": "far_end", "regions": [m4_end], "vector": [0.0, 0.0, -20.0]}],
            "material": "PETG", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(rp_miss["ok"])
        self.assertEqual(rp_miss["code"], "unmatched_clamp")
        print(f"\n  [contact screw clamp] bracket_area={res_contact['clamps'][0]['matchedAreaMm2']:.1f} mm^2, defl_ratio={ratio:.2f}x, plate_m4={plate_areas}")

    # -----------------------------------------------------------------------
    # 15. Finding #17: E-independent factorization & bounded factor cache RSS
    # -----------------------------------------------------------------------
    def test_15_factor_cache_e_independence_and_bounded_rss(self):
        fea_worker._FACTOR_CACHE.clear()
        root_reg = _face_region(self.beam_step, [0.0, 5.0, 5.0], [-1.0, 0.0, 0.0])
        tip_reg = _face_region(self.beam_step, [100.0, 5.0, 5.0], [1.0, 0.0, 0.0])

        # 15a. Six different E_mpa at same Poisson's ratio reuse the EXACT SAME unit factor!
        base_E = 3300.0
        r0 = fea_worker.solve_request({
            "id": 1500, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
            "forces": [{"id": "f1", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -10.0]}],
            "material": "PLA", "quality": "standard", "includeFields": False,
        })
        self.assertTrue(r0["ok"])
        w0 = r0["metrics"]["maxDeflectionMm"]
        s0 = r0["metrics"]["p995StressMpa"]

        for idx, E_val in enumerate((2145.0, 2400.0, 5000.0, 10000.0, 68900.0, 200000.0)):
            ri = fea_worker.solve_request({
                "id": 1501 + idx, "stepFile": self.beam_step, "body": 0,
                "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
                "forces": [{"id": "f1", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -10.0]}],
                "material": "PLA", "materialProps": {"E_mpa": E_val, "nu": r0["material"]["nu"]},
                "quality": "standard", "includeFields": False,
            })
            self.assertTrue(ri["ok"])
            self.assertTrue(ri["meshStats"]["factorHit"], f"Expected E-independent factor cache hit for E={E_val}")
            self.assertTrue(ri["reactionBalance"]["balanced"])
            self.assertAlmostEqual(ri["metrics"]["maxDeflectionMm"], w0 * (base_E / E_val), delta=max(1e-4, w0 * (base_E / E_val) * 1e-3))
            self.assertAlmostEqual(ri["metrics"]["p995StressMpa"], s0, delta=0.02)

        # 15b. Sweep 6 distinct nu values (forcing fresh factorizations) -> cache stays capped <= 2 and RSS stays bounded.
        rss_before_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        for idx, nu_val in enumerate((0.25, 0.28, 0.31, 0.34, 0.37, 0.40)):
            rn = fea_worker.solve_request({
                "id": 1520 + idx, "stepFile": self.beam_step, "body": 0,
                "clamps": [{"id": "c1", "label": "root", "regions": [root_reg]}],
                "forces": [{"id": "f1", "label": "tip", "regions": [tip_reg], "vector": [0.0, 0.0, -10.0]}],
                "material": "PLA", "materialProps": {"E_mpa": 3300.0, "nu": nu_val},
                "quality": "standard", "includeFields": False,
            })
            self.assertTrue(rn["ok"])
            self.assertLessEqual(len(fea_worker._FACTOR_CACHE), fea_worker._FACTOR_CACHE_MAX)
        rss_after_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        rss_delta_mb = (rss_after_kb - rss_before_kb) / 1024.0
        self.assertLess(rss_delta_mb, 80.0, f"RSS grew by {rss_delta_mb:.1f} MB across 6 factor switches")
        print(f"\n  [factor cache] 6 E switches = 6 factorHits; 6 nu switches cache_len={len(fea_worker._FACTOR_CACHE)}, rss_delta={rss_delta_mb:.1f} MB")

    # -----------------------------------------------------------------------
    # 16. Round 3 Finding 1: Chamfers, fillets & long narrow lips stay well within DOF budget
    # -----------------------------------------------------------------------
    def test_16_chamfer_fillet_lip_dof_budget(self):
        def _x0_face(step_path):
            s = fea_worker.load_step_solid(step_path, 0, None)
            return [f for f in s["faces"] if abs(f["bbox"][0]) < 1e-2 and abs(f["bbox"][3]) < 1e-2][0]["name"], s

        def _chamfer_face(solid_info):
            return [
                f for f in solid_info["faces"]
                if abs((f["bbox"][4] - f["bbox"][1]) - 1.0) < 0.05 and abs((f["bbox"][5] - f["bbox"][2]) - 1.0) < 0.05
            ][0]["name"]

        bar_ch_root, bar_ch_s = _x0_face(self.bar_chamfer_step)
        bar_fil_root, _ = _x0_face(self.bar_fillet_step)
        plate_fil_root, _ = _x0_face(self.plate_fillet_step)
        shelf_ch_root, shelf_ch_s = _x0_face(self.shelf_chamfer_step)
        lip_root, lip_s = _x0_face(self.lip_120_step)
        lip_top = [f for f in lip_s["faces"] if abs(f["bbox"][2] - 12.0) < 1e-2 and abs(f["bbox"][5] - 12.0) < 1e-2][0]["name"]

        cases = [
            ("bar_chamfer_on", self.bar_chamfer_step, bar_ch_root, {"faceIds": [_chamfer_face(bar_ch_s)], "vector": [0.0, 0.0, -20.0]}, ("fast", "standard"), 80_000),
            ("bar_chamfer_near", self.bar_chamfer_step, bar_ch_root, {"point": [80.0, 7.5, 10.0], "normal": [0.0, 0.0, 1.0], "vector": [0.0, 0.0, -20.0]}, ("fast", "standard"), 80_000),
            ("bar_fillet_near", self.bar_fillet_step, bar_fil_root, {"point": [80.0, 8.5, 10.0], "normal": [0.0, 0.0, 1.0], "vector": [0.0, 0.0, -20.0]}, ("fast", "standard"), 200_000),
            ("plate_fillet_near", self.plate_fillet_step, plate_fil_root, {"point": [77.5, 0.0, 6.0], "normal": [0.0, 0.0, 1.0], "vector": [0.0, 0.0, -20.0]}, ("fast", "standard"), 200_000),
            ("shelf_chamfer_on", self.shelf_chamfer_step, shelf_ch_root, {"faceIds": [_chamfer_face(shelf_ch_s)], "vector": [0.0, 0.0, -20.0]}, ("fast", "standard"), 80_000),
            ("lip_120_top", self.lip_120_step, lip_root, {"faceIds": [lip_top], "vector": [0.0, -10.0, 0.0]}, ("fast", "standard"), 100_000),
        ]

        observed = []
        req_id = 1600
        for name, step_path, clamp_fid, force_spec, quals, dof_cap in cases:
            for qual in quals:
                req_id += 1
                res = fea_worker.solve_request({
                    "id": req_id,
                    "stepFile": step_path,
                    "body": 0,
                    "clamps": [{"id": "c1", "label": "root", "faceIds": [clamp_fid]}],
                    "forces": [{"id": "f1", "label": name, **force_spec}],
                    "material": "PETG",
                    "quality": qual,
                    "includeFields": False,
                })
                self.assertTrue(res["ok"], f"{name} ({qual}) failed: {res}")
                self.assertTrue(res["reactionBalance"]["balanced"], f"{name} ({qual}) unbalanced")
                dofs = res["meshStats"]["dofs"]
                observed.append((name, qual, dofs))
                self.assertLess(dofs, dof_cap, f"{name} ({qual}) DOFs={dofs} exceeded cap {dof_cap}")
        print(f"\n  [chamfer/fillet/lip DOFs] {observed}")

    # -----------------------------------------------------------------------
    # 17. Round 3 Finding 2: Honest 3-way refinement classification on sharp 90-deg L-brackets
    # -----------------------------------------------------------------------
    def test_17_refinement_three_way_classification(self):
        def _solve_lb(step_path, arm_len, qual, req_id):
            s = fea_worker.load_step_solid(step_path, 0, None)
            c_fid = [f for f in s["faces"] if abs(f["bbox"][0]) < 1e-3 and abs(f["bbox"][3]) < 1e-3][0]["name"]
            f_fid = [f for f in s["faces"] if abs(f["bbox"][0] - arm_len) < 1e-3 and abs(f["bbox"][3] - arm_len) < 1e-3][0]["name"]
            return fea_worker.solve_request({
                "id": req_id,
                "stepFile": step_path,
                "body": 0,
                "clamps": [{"id": "c_back", "label": "back", "faceIds": [c_fid]}],
                "forces": [{"id": "f_tip", "label": "tip", "faceIds": [f_fid], "vector": [0.0, 0.0, -30.0]}],
                "material": "PLA",
                "quality": qual,
                "includeFields": False,
                "checkRefinement": True,
            })

        # Sharp 90-deg L-bracket (60x30x60, 5 mm walls, 30 N, PLA):
        # At fast (peak jumps +22.0% while deflection and p99.5 stay flat) -> confirmed singularity;
        # At standard (design stress shifts +15.8%, peak +18.7%) -> did NOT converge (warning emitted).
        # Neither quality may EVER falsely report "converged"!
        notes = []
        for idx, (lbl, step_path, arm_len, qual) in enumerate((
            ("lb_60x30_fast", self.lb_60_30_step, 60.0, "fast"),
            ("lb_60x30_std", self.lb_60_30_step, 60.0, "standard"),
            ("lb_50x40_std", self.lb_50_40_step, 50.0, "standard"),
        )):
            res = _solve_lb(step_path, arm_len, qual, 1700 + idx)
            self.assertTrue(res["ok"], f"{lbl} failed: {res}")
            m = res["metrics"]
            note = m.get("refinementNote", "")
            notes.append((lbl, m["singularitySuspected"], note))
            self.assertTrue(m["refinementChecked"], f"{lbl} refinement was not checked")
            self.assertNotIn("converged", note.lower(), f"{lbl} falsely claimed converged: {note}")
            self.assertTrue(
                ("confirmed a stress singularity" in note.lower()) or ("did not converge" in note.lower()),
                f"{lbl} unexpected refinementNote: {note}",
            )
            self.assertTrue(any(note in w for w in res["warnings"]), f"{lbl} missing refinement warning: {res['warnings']}")

        # Verify specific expected classifications: fast confirms singularity (>20% peak jump), standard flags non-convergence with singularitySuspected=False.
        self.assertIn("confirmed a stress singularity", notes[0][2].lower())
        self.assertTrue(notes[0][1])
        self.assertIn("did not converge", notes[1][2].lower())
        self.assertFalse(notes[1][1])
        self.assertIn("confirmed a stress singularity", notes[2][2].lower())
        self.assertTrue(notes[2][1])
        print(f"\n  [L-bracket refinement] {[(lbl, sing, n.split(';')[0]) for lbl, sing, n in notes]}")

        # M4: Very small explicit radius=0.5 mm on a 100 mm bar must solve cleanly at fast quality across positions.
        bar_s = fea_worker.load_step_solid(self.beam_step, 0, None)
        bar_root = [f for f in bar_s["faces"] if abs(f["bbox"][0]) < 1e-3 and abs(f["bbox"][3]) < 1e-3][0]["name"]
        for k, xp in enumerate((15.0, 35.0, 55.0, 75.0, 90.0)):
            rs = fea_worker.solve_request({
                "id": 1750 + k,
                "stepFile": self.beam_step,
                "body": 0,
                "clamps": [{"id": "c_r", "label": "root", "faceIds": [bar_root]}],
                "forces": [{"id": "f_sm", "label": "small_r", "point": [xp, 5.0, 10.0], "normal": [0.0, 0.0, 1.0], "radius": 0.5, "vector": [0.0, 0.0, -10.0]}],
                "material": "PLA",
                "quality": "fast",
                "includeFields": False,
            })
            self.assertTrue(rs["ok"], f"radius=0.5 failed at fast x={xp}: {rs}")
            self.assertTrue(rs["reactionBalance"]["balanced"])

    # -----------------------------------------------------------------------
    # 17b. A mesh over its budget is made coarser, said so, and kept apart from every other budget's
    # -----------------------------------------------------------------------
    def test_17b_coarsening_by_budget(self):
        # The chamfered bar meshes in no time, and is made coarser as a filleted one of 90,000 degrees of freedom is (checked last).
        root = [f for f in fea_worker.load_step_solid(self.bar_chamfer_step, 0, None)["faces"] if abs(f["bbox"][0]) < 1e-2 and abs(f["bbox"][3]) < 1e-2][0]["name"]
        radius = 3.0

        def solve(req_id, step=self.bar_chamfer_step, clamp=root, **over):
            return fea_worker.solve_request({
                "id": req_id, "stepFile": step, "body": 0,
                "clamps": [{"id": "c1", "label": "root", "faceIds": [clamp]}],
                "forces": [{"id": "f1", "label": "pad", "point": [70.0, 0.0, 10.0], "normal": [0.0, 0.0, 1.0], "radius": radius, "vector": [0.0, 0.0, -20.0]}],
                "material": "PETG", "quality": "fast", "includeFields": False, **over,
            })

        def said(res):
            return [w for w in res["warnings"] if "Mesh made coarser" in w]

        fea_worker._MESH_CACHE.clear()
        full = solve(1780)
        self.assertTrue(full["ok"], full)
        self.assertEqual(said(full), [])
        dofs = full["meshStats"]["dofs"]
        budget = int(dofs * 0.7)

        # The fine mesh just made does not stand in the way of the smaller budget: it is met by a coarser one, and said.
        less = solve(1781, maxDofs=budget)
        self.assertTrue(less["ok"], less)
        self.assertFalse(less["meshStats"]["meshHit"])
        self.assertLessEqual(less["meshStats"]["dofs"], budget)
        self.assertEqual(len(said(less)), 1)
        self.assertIn(f"{dofs:,}", said(less)[0])
        self.assertTrue(less["reactionBalance"]["balanced"])
        # The load is still felt over its own patch, and the plate bends as it did.
        self.assertAlmostEqual(less["forces"][0]["matchedAreaMm2"], full["forces"][0]["matchedAreaMm2"], delta=0.12 * math.pi * radius**2)
        self.assertAlmostEqual(less["metrics"]["maxDeflectionMm"], full["metrics"]["maxDeflectionMm"], delta=0.03 * full["metrics"]["maxDeflectionMm"])

        # Nor does the coarse one answer for the larger budget, while each answers for its own, saying the same again.
        again = solve(1782)
        self.assertEqual(again["meshStats"]["dofs"], dofs)
        self.assertEqual(said(again), [])
        kept = solve(1783, maxDofs=budget)
        self.assertTrue(kept["meshStats"]["meshHit"])
        self.assertEqual(said(kept), said(less))

        # A budget no coarser mesh of any worth meets is refused, and a refinement check is never made coarser.
        for res in (solve(1784, maxDofs=300), solve(1785, maxDofs=budget, maxhOverride=full["meshStats"]["hMm"] * 0.6)):
            self.assertFalse(res["ok"])
            self.assertEqual(res["code"], "solver_limit")
        fil = [f for f in fea_worker.load_step_solid(self.bar_fillet_step, 0, None)["faces"] if abs(f["bbox"][0]) < 1e-2 and abs(f["bbox"][3]) < 1e-2][0]["name"]
        filleted = solve(1786, step=self.bar_fillet_step, clamp=fil, maxDofs=60_000)
        self.assertTrue(filleted["ok"], filleted)
        self.assertLessEqual(filleted["meshStats"]["dofs"], 60_000)
        self.assertEqual(len(said(filleted)), 1)
        print(f"\n  [coarsening] {dofs} -> {less['meshStats']['dofs']} DOFs on a budget of {budget}")

    def test_17c_coarsening_leaves_the_loads_fine(self):
        """The loads and clamps keep the size asked for until the body alone does not do, and never lose more than half of it."""
        seen = []
        occ, meshing = fea_worker.occ, fea_worker.ngmeshing
        real = meshing.MeshingParameters

        class Spy:
            def __init__(self, **kw):
                self._mp = real(**kw)
                self.hints = []
                seen.append((kw["maxh"], self.hints, kw["grading"]))

            def RestrictH(self, x, y, z, h):
                self.hints.append(h)
                self._mp.RestrictH(x, y, z, h)

        class Geometry:
            def __init__(self, solid):
                self._geo = occ.OCCGeometry(solid)

            def GenerateMesh(self, mp):
                return self._geo.GenerateMesh(mp=mp._mp)

        class Occ:
            OCCGeometry = Geometry

        hint = (50.0, 5.0, 10.0, 1.0)
        fea_worker._MESH_CACHE.clear()
        solid = fea_worker.load_step_solid(self.beam_step, 0, None)
        load = fea_worker.load_step_solid
        try:
            fea_worker.load_step_solid = lambda *_: solid
            fea_worker.occ = Occ
            fea_worker.ngmeshing = type("Meshing", (), {"MeshingParameters": Spy})
            with self.assertRaises(fea_worker.FeaRefusal):
                fea_worker.build_or_get_mesh(self.beam_step, 0, None, "standard", [hint], 500)
        finally:
            fea_worker.load_step_solid, fea_worker.occ, fea_worker.ngmeshing = load, occ, meshing
        self.assertEqual(len(seen), 1 + fea_worker.COARSEN_ATTEMPTS)
        self.assertTrue(all(h == [1.0] for _, h, _ in seen[:-1]), seen)
        self.assertLessEqual(seen[-1][1][0], fea_worker.MAX_LOCAL_COARSENING)
        self.assertGreater(seen[1][0], seen[0][0])
        self.assertLessEqual(seen[-1][0], seen[0][0] * fea_worker.MAX_BODY_COARSENING + 1e-9)
        # Nor do the elements grow faster away from them till then.
        self.assertEqual(len({grading for _, _, grading in seen[:-1]}), 1, seen)

    def test_17d_coarsening_keeps_or_refuses_a_small_load(self):
        """A 0.5 mm load on a coarsened beam is felt over its own patch, with the stress beside it kept, or it is refused."""
        root = [f for f in fea_worker.load_step_solid(self.beam_step, 0, None)["faces"] if abs(f["bbox"][0]) < 1e-2 and abs(f["bbox"][3]) < 1e-2][0]["name"]
        radius = 0.5
        disc = math.pi * radius**2

        def solve(**over):
            return fea_worker.solve_request({
                "id": 1790, "stepFile": self.beam_step, "body": 0,
                "clamps": [{"id": "c1", "label": "root", "faceIds": [root]}],
                "forces": [{"id": "f1", "label": "tip", "point": [70.0, 5.0, 10.0], "normal": [0.0, 0.0, 1.0], "radius": radius, "vector": [0.0, 0.0, -20.0]}],
                "material": "PETG", "quality": "fast", "includeFields": False, **over,
            })

        fea_worker._MESH_CACHE.clear()
        full = solve()
        self.assertTrue(full["ok"], full)
        self.assertIsNone(full["coarsened"])
        dofs = full["meshStats"]["dofs"]
        solved, refused = [], []
        # 0.7 is the budget of 1327 at which the load was once felt over 1.48 mm2 with its peak stress halved, and nothing said of it.
        for part in (0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.35):
            res = solve(maxDofs=int(dofs * part))
            if not res["ok"]:
                self.assertEqual(res["code"], "solver_limit", res)
                refused.append(res["error"])
                continue
            solved.append(part)
            self.assertLessEqual(res["meshStats"]["dofs"], dofs * part)
            self.assertAlmostEqual(res["forces"][0]["matchedAreaMm2"], disc, delta=0.1 * disc)
            for of in ("peakStressMpa", "designStressMpa"):
                self.assertAlmostEqual(res["metrics"][of], full["metrics"][of], delta=0.25 * full["metrics"][of], msg=f"{of} at {part}")
            self.assertIn(res["coarsened"], res["warnings"])
            self.assertIn("beside small loads", res["coarsened"])
            self.assertNotIn("as fine as asked", res["coarsened"])
        self.assertIn(0.7, solved)
        # Where the patch is lost in the elements, the refusal names the load and what to do.
        self.assertTrue(any("does not resolve force 'tip', 0.5 mm in radius" in error for error in refused), refused)
        print(f"\n  [small load, coarsened] solved at {solved} of {dofs} DOFs, refused {len(refused)}")

    # -----------------------------------------------------------------------
    # 18. Round 3 Finding 7: Real bd_warehouse M4x12 screws (Ø3.24 shank in Ø4.2 hole)
    # -----------------------------------------------------------------------
    def test_18_bd_warehouse_m4_screw_cylindrical_contact(self):
        m4_faces = self.meta["plate_m4"]
        m4_end = [f for f in m4_faces if abs(f["bbox"][0] - 60.0) < 0.01 and abs(f["bbox"][3] - 60.0) < 0.01][0]

        # Identify the underside planar face (z == 0) in OCC to verify ZERO underside clamping.
        s_plate = fea_worker.load_step_solid(self.plate_m4_step, 0, None)
        underside_fid = [f["name"] for f in s_plate["faces"] if abs(f["bbox"][2]) < 1e-3 and abs(f["bbox"][5]) < 1e-3][0]
        me_plate, _, _, _ = fea_worker.build_or_get_mesh(self.plate_m4_step, 0, None, "standard", [], 250_000)

        fastener_contacts = self.meta["m4_fastener_contacts"]
        iso4762_full = fastener_contacts["iso4762"]
        # Also test boxes-only fallback (no cylinders) for the Ø3.24 shank / Ø7.22 head screw.
        iso4762_boxes_only = {k: v for k, v in iso4762_full.items() if k != "cylinders"}

        results = {}
        for idx, (lbl, reg) in enumerate((
            ("iso4762_cyls_and_boxes", iso4762_full),
            ("iso4762_boxes_only", iso4762_boxes_only),
            ("iso14583_pan_stepped", fastener_contacts["iso14583"]),
            ("iso4017_hex_mixed", fastener_contacts["iso4017"]),
        )):
            # Direct target resolution check: underside z=0 face must NEVER be matched.
            tgt = fea_worker.resolve_bc_target({"id": "c_chk", "label": lbl, "regions": [reg]}, me_plate, {}, is_clamp=True)
            self.assertNotIn(underside_fid, tgt["allFaces"], f"{lbl} leaked onto plate underside {underside_fid}: {tgt}")

            r_cl = fea_worker.solve_request({
                "id": 1800 + idx * 2,
                "stepFile": self.plate_m4_step,
                "body": 0,
                "clamps": [{"id": "c_scr", "label": lbl, "regions": [reg]}],
                "forces": [{"id": "f_end", "label": "far_end", "regions": [m4_end], "vector": [0.0, 0.0, -20.0]}],
                "material": "PETG",
                "quality": "standard",
                "includeFields": False,
            })
            self.assertTrue(r_cl["ok"], f"{lbl} clamp failed: {r_cl}")
            self.assertTrue(r_cl["reactionBalance"]["balanced"])
            cl_s = r_cl["clamps"][0]
            self.assertEqual(cl_s["matchedFaces"], 2, f"{lbl} clamp matched unexpected faces: {cl_s}")
            # Exact Ø4.2x6 bore (79.2 mm^2) + head bearing seat (27-50 mm^2) = 106-135 mm^2.
            self.assertGreater(cl_s["matchedAreaMm2"], 100.0, f"{lbl} clamp missed bore wall: {cl_s}")
            self.assertLess(cl_s["matchedAreaMm2"], 145.0, f"{lbl} clamp over-matched area: {cl_s}")

            r_ld = fea_worker.solve_request({
                "id": 1801 + idx * 2,
                "stepFile": self.plate_m4_step,
                "body": 0,
                "clamps": [{"id": "c_end", "label": "far_end", "regions": [m4_end]}],
                "forces": [{"id": "f_scr", "label": lbl, "regions": [reg], "vector": [0.0, 0.0, -20.0]}],
                "material": "PETG",
                "quality": "standard",
                "includeFields": False,
            })
            self.assertTrue(r_ld["ok"], f"{lbl} load failed: {r_ld}")
            self.assertTrue(r_ld["reactionBalance"]["balanced"])
            ld_s = r_ld["forces"][0]
            self.assertEqual(ld_s["matchedFaces"], 2, f"{lbl} load matched unexpected faces: {ld_s}")
            self.assertGreater(ld_s["matchedAreaMm2"], 100.0, f"{lbl} load missed bore wall: {ld_s}")
            self.assertLess(ld_s["matchedAreaMm2"], 145.0, f"{lbl} load over-matched area: {ld_s}")
            results[lbl] = (cl_s["matchedAreaMm2"], ld_s["matchedAreaMm2"])

        print(f"\n  [bd_warehouse M4x12 contact] (clamp_A, load_A) = {results}")


if __name__ == "__main__":
    unittest.main(verbosity=2)

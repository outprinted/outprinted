#!/usr/bin/env python3
"""B3 Closed-Form Analytical Validation & Refusal Test Suite for structural FEA.

Verifies `build123d/fea/worker.py` (isolated Netgen + NGSolve curved P2 solver) on:
  1. Cantilever beam (100x10x10 mm): 3-level mesh convergence, Timoshenko tip
     deflection <= 2%, mid-span bending stress <= 2%, reaction balance <= 0.1%.
  2. Curved 180-deg rectangular hook: Winkler closed-form inner-fiber stress
     <= 2% (plane-stress & radial profile) and reaction balance <= 0.1%.
  3. Thick-walled pressurized cylinder (quarter symmetry annulus): Lamé exact
     radial displacement and hoop stress <= 2% and reaction balance <= 0.1%.
  4. Built-in wall bracket: back-face vs screw-seat fixture sensitivity (2-6x
     deflection jump) and sharp gusset toe peak growth on refinement while
     deflection & volume-weighted p99.5 stay stable (`checkRefinement=True`).
  5. Strict refusals: zero clamps, collinear/point clamp (rigid-body mode),
     unmatched clamp, unmatched load, TPU/unknown material, DOF cap exceeded,
     plus partial-patch loading & warm stdio JSON-lines worker protocol check.
  6. 100-combination two-force superposition check sweeping opposing/angled
     forces through cancellation and sign reversal (-1.5..+1.5): <= 1% in
     deflection and volume-weighted p99.5, hotspot within 1 element (hMm).

Run with:
  .cache/fea/python/bin/python3 -I -m unittest -v build123d/fea/test_fea_validation.py
"""
import base64
import json
import math
import os
import subprocess
import sys
import tempfile
import unittest

import numpy as np

THIS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(THIS_DIR, "..", ".."))
BUILD123D_PY = os.path.join(REPO_ROOT, ".cache", "build123d", "python", "bin", "python3")
FEA_PY = os.path.join(REPO_ROOT, ".cache", "fea", "python", "bin", "python3")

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
"""


def _decode_f32(b64_str: str, shape):
    return np.frombuffer(base64.b64decode(b64_str), dtype=np.float32).reshape(shape).astype(np.float64)


class TestFeaValidation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="fea_val_")
        cls.step_dir = cls._tmpdir.name
        subprocess.run(
            [BUILD123D_PY, "-I", "-c", _GEN_TEST_STEPS, cls.step_dir],
            check=True,
            capture_output=True,
            text=True,
        )
        cls.beam_step = os.path.join(cls.step_dir, "beam.step")
        cls.hook_step = os.path.join(cls.step_dir, "curved_hook.step")
        cls.lame_step = os.path.join(cls.step_dir, "lame_quarter.step")
        cls.bracket_step = os.path.join(cls.step_dir, "wall_bracket.step")

    @classmethod
    def tearDownClass(cls):
        cls._tmpdir.cleanup()

    # -----------------------------------------------------------------------
    # 1. Cantilever beam: convergence, Timoshenko <= 2%, bending stress <= 2%,
    #    reaction equilibrium <= 0.1%
    # -----------------------------------------------------------------------
    def test_01_cantilever_convergence_and_analytical(self):
        E, nu = 3300.0, 0.35
        L, b, h, F = 100.0, 10.0, 10.0, 10.0
        I = b * (h ** 3) / 12.0
        G = E / (2.0 * (1.0 + nu))
        kappa = 10.0 * (1.0 + nu) / (12.0 + 11.0 * nu)
        w_eb = F * (L ** 3) / (3.0 * E * I)
        w_timo = w_eb + F * L / (kappa * G * b * h)

        deflections = []
        for idx, mh in enumerate((6.0, 3.0, 2.0)):
            res = fea_worker.solve_request({
                "id": 100 + idx,
                "stepFile": self.beam_step,
                "body": 0,
                "clamps": [{"id": "c1", "label": "root", "point": [0.0, 5.0, 5.0], "normal": [-1.0, 0.0, 0.0]}],
                "forces": [{"id": "f1", "label": "tip", "point": [100.0, 5.0, 5.0], "normal": [1.0, 0.0, 0.0], "vector": [0.0, 0.0, -F]}],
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

        res = fea_worker.solve_request({
            "id": 201,
            "stepFile": self.hook_step,
            "body": 0,
            "clamps": [{"id": "c1", "label": "top_leg", "point": [25.0, 20.0, 1.0], "normal": [1.0, 0.0, 0.0]}],
            "forces": [{"id": "f1", "label": "bot_leg", "point": [25.0, -20.0, 1.0], "normal": [1.0, 0.0, 0.0], "vector": [0.0, -F, 0.0]}],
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
        E, nu = 3300.0, 0.35

        # Quarter-annulus plane-strain symmetry rollers: x=0 fixes u_x, y=0 fixes u_y, z=0 and z=H fix u_z.
        res = fea_worker.solve_request({
            "id": 301,
            "stepFile": self.lame_step,
            "body": 0,
            "clamps": [
                {"id": "sym_x", "label": "x=0", "point": [0.0, 15.0, 5.0], "normal": [-1.0, 0.0, 0.0], "axes": ["x"]},
                {"id": "sym_y", "label": "y=0", "point": [15.0, 0.0, 5.0], "normal": [0.0, -1.0, 0.0], "axes": ["y"]},
                {"id": "sym_z0", "label": "z=0", "point": [10.6, 10.6, 0.0], "normal": [0.0, 0.0, -1.0], "axes": ["z"]},
                {"id": "sym_zH", "label": "z=H", "point": [10.6, 10.6, H], "normal": [0.0, 0.0, 1.0], "axes": ["z"]},
            ],
            "forces": [
                {
                    "id": "p_in",
                    "label": "internal_pressure",
                    "point": [Ri / math.sqrt(2.0), Ri / math.sqrt(2.0), 5.0],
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

        force_arm = [{"id": "f1", "label": "arm_end", "point": [60.0, 0.0, 2.5], "normal": [1.0, 0.0, 0.0], "vector": [0.0, 0.0, -49.0]}]

        res_back = fea_worker.solve_request({
            "id": 401, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_back", "label": "wall_back", "point": [0.0, 0.0, 35.0], "normal": [-1.0, 0.0, 0.0]}],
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
            "clamps": [{"id": "c_back", "label": "wall_back", "point": [0.0, 0.0, 35.0], "normal": [-1.0, 0.0, 0.0]}],
            "forces": force_arm, "material": "PLA", "quality": "fast", "maxhOverride": 6.0, "includeFields": False,
        })
        res_fine = fea_worker.solve_request({
            "id": 404, "stepFile": self.bracket_step, "body": 0,
            "clamps": [{"id": "c_back", "label": "wall_back", "point": [0.0, 0.0, 35.0], "normal": [-1.0, 0.0, 0.0]}],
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
        base_force = [{"id": "f1", "label": "tip", "point": [100.0, 5.0, 5.0], "normal": [1.0, 0.0, 0.0], "vector": [0.0, 0.0, -10.0]}]
        base_clamp = [{"id": "c1", "label": "root", "point": [0.0, 5.0, 5.0], "normal": [-1.0, 0.0, 0.0]}]

        # 5a. Zero clamps -> underconstrained
        r_zero = fea_worker.solve_request({
            "id": 501, "stepFile": self.beam_step, "body": 0, "clamps": [], "forces": base_force, "material": "PLA", "quality": "fast", "includeFields": False,
        })
        self.assertFalse(r_zero["ok"])
        self.assertEqual(r_zero["code"], "underconstrained")

        # 5b. Single-axis roller only (free translation in x,y and rotation about z) -> underconstrained
        r_roller = fea_worker.solve_request({
            "id": 502, "stepFile": self.beam_step, "body": 0,
            "clamps": [{"id": "c1", "label": "roller", "point": [0.0, 5.0, 5.0], "normal": [-1.0, 0.0, 0.0], "axes": ["x"]}],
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
        clamps = [{"id": "c_back", "label": "wall_back", "point": [0.0, 0.0, 35.0], "normal": [-1.0, 0.0, 0.0]}]
        f1_base = np.array([0.0, 0.0, -30.0], dtype=np.float64)
        f2_base = np.array([12.0, 18.0, 24.0], dtype=np.float64)

        forces_basis = [
            {"id": "f1", "label": "arm_end", "point": [60.0, 0.0, 2.5], "normal": [1.0, 0.0, 0.0], "vector": f1_base.tolist()},
            {"id": "f2", "label": "arm_side", "point": [35.0, 25.0, 2.5], "normal": [0.0, 1.0, 0.0], "vector": f2_base.tolist()},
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


if __name__ == "__main__":
    unittest.main(verbosity=2)

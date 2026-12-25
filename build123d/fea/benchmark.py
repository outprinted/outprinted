#!/usr/bin/env python3
"""Head-to-head FEA solver benchmark: Netgen + NGSolve P2 vs Gmsh + CalculiX C3D10.

Generates 5 real STEP geometries via `.cache/build123d/python` (OCCT 8.0.1), verifies
strict OCCT process isolation against `.cache/fea/python` (netgen-occt 7.8.1), and
benchmarks both solvers on:
  1. Slender cantilever beam (100x10x10 mm): 3-mesh convergence, Euler-Bernoulli &
     Timoshenko deflection, reaction equilibrium, and underconstrained refusal.
  2. Wall bracket (built-in L-bracket + gusset + 2 countersunk M4 holes, 49 N):
     back-face vs screw-seat fixture sensitivity and sharp gusset toe refinement.
  3. Curved 180-deg rectangular hook / U-handle: Winkler inner-fiber stress and
     curved P2 geometry (`mesh.Curve(2)` vs linear `Curve(1)`).
  4. Hollow 2 mm thin-walled speaker enclosure with integrated carry handle.
  5. Fidelio X2HR desk-mount headphone hook (curved 3 mm saddle + lip + desk clamp).

Run with `.cache/fea/python/bin/python3 -I build123d/fea/benchmark.py`.
"""
import json
import math
import os
import resource
import shutil
import subprocess
import sys
import tempfile
import time

import numpy as np

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
BUILD123D_PY = os.path.join(REPO_ROOT, ".cache", "build123d", "python", "bin", "python3")
FEA_PY = os.path.join(REPO_ROOT, ".cache", "fea", "python", "bin", "python3")
CCX_ROOT = "/tmp/fea-bench-ccx/root"
CCX_BIN = os.path.join(CCX_ROOT, "usr", "bin", "ccx")
CCX_LIB = os.path.join(CCX_ROOT, "usr", "lib", "x86_64-linux-gnu")
STEP_DIR = "/tmp/fea-bench-steps"
RESULTS_JSON = "/tmp/fea-bench-results.json"

E_PLA = 3300.0
NU_PLA = 0.35


# ---------------------------------------------------------------------------
# 1. STEP geometry generation via isolated `.cache/build123d/python` (OCCT 8.0.1)
# ---------------------------------------------------------------------------

_GEN_STEPS_CODE = r"""
import math, os, sys
from build123d import *

out_dir = sys.argv[1]
os.makedirs(out_dir, exist_ok=True)

# 1. Slender cantilever beam: 100 x 10 x 10 mm
beam = Box(100, 10, 10, align=(Align.MIN, Align.MIN, Align.MIN))
export_step(beam, os.path.join(out_dir, "cantilever_beam.step"))

# 2. Built-in wall bracket (exact examples/wall-bracket.py geometry)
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
export_step(bracket, os.path.join(out_dir, "wall_bracket.step"))

# 3. Curved 180-deg rectangular hook / U-handle (R_i=15, R_o=25, b=10, legs to x=25)
with BuildPart() as hook_bp:
    with BuildSketch(Plane.XY):
        with BuildLine():
            l1 = Line((25, 15), (0, 15))
            a1 = ThreePointArc((0, 15), (-15, 0), (0, -15))
            l2 = Line((0, -15), (25, -15))
            l3 = Line((25, -15), (25, -25))
            l4 = Line((25, -25), (0, -25))
            a2 = ThreePointArc((0, -25), (-25, 0), (0, 25))
            l5 = Line((0, 25), (25, 25))
            l6 = Line((25, 25), (25, 15))
        make_face()
    extrude(amount=10)
export_step(hook_bp.part, os.path.join(out_dir, "curved_hook.step"))

# 3b. Thin plane-stress curved 180-deg hook (b=2 mm) for exact 2D Winkler comparison
with BuildPart() as hook_thin_bp:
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
export_step(hook_thin_bp.part, os.path.join(out_dir, "curved_hook_thin.step"))

# 4. Hollow 2 mm thin-walled speaker enclosure with integrated top carry handle
outer_box = Box(110, 66, 76, align=(Align.CENTER, Align.CENTER, Align.MIN))
outer_box = fillet(outer_box.edges(), 4.0)
inner_box = Pos(0, 0, 2.0) * Box(106, 62, 72, align=(Align.CENTER, Align.CENTER, Align.MIN))
inner_box = fillet(inner_box.edges(), 2.0)
shell = outer_box - inner_box
# Front circular speaker cutout on -Y face
cutout = Pos(0, -33, 38) * Rot(90, 0, 0) * Cylinder(22, 12)
shell = shell - cutout
# Top carry handle arch (posts + top bar)
post_l = Pos(-26, 0, 74) * Box(8, 12, 18, align=(Align.CENTER, Align.CENTER, Align.MIN))
post_r = Pos(26, 0, 74) * Box(8, 12, 18, align=(Align.CENTER, Align.CENTER, Align.MIN))
hbar = Pos(0, 0, 86) * Box(60, 12, 6, align=(Align.CENTER, Align.CENTER, Align.MIN))
speaker = shell + post_l + post_r + hbar
export_step(speaker, os.path.join(out_dir, "speaker_enclosure.step"))

# 5. Fidelio X2HR desk-mount headphone hook (desk C-clamp + curved 3 mm headband saddle + retaining lip)
# Profile in XZ plane extruded 32 mm along Y (centered at Y=0).
desk_t = 28.0
wall_t = 4.0
saddle_t = 3.0
# Build C-clamp cleanly + curved headband cradle extending in +X
top_jaw = Box(34, 32, wall_t, align=(Align.MAX, Align.CENTER, Align.MIN))  # x in [-34, 0], z in [0, 4]
back_spine = Pos(0, 0, -desk_t - wall_t) * Box(wall_t, 32, desk_t + 2 * wall_t, align=(Align.MIN, Align.CENTER, Align.MIN))
bot_jaw = Pos(0, 0, -desk_t - wall_t) * Box(34, 32, wall_t, align=(Align.MAX, Align.CENTER, Align.MIN))
# Curved saddle hanging forward in +X from x=4, z=-28..-10
with BuildPart() as cradle_bp:
    with BuildSketch(Plane.XZ):
        with BuildLine():
            # Smooth swept arc from back spine x=4 outward to x=58 with upturned lip
            c_in = Spline([(4, -14), (18, -28), (36, -30), (50, -24), (56, -15)])
            c_out = Spline([(4, -14 - saddle_t), (18, -28 - saddle_t), (36, -30 - saddle_t), (50, -24 - saddle_t), (58.5, -16)])
            e1 = Line((4, -14), (4, -14 - saddle_t))
            e2 = Line((56, -15), (58.5, -16))
        make_face()
    extrude(amount=16, both=True)
# Gusset rib beneath saddle junction for realistic desk-hook transition
rib = Pos(4, 0, -32) * Box(12, 5, 16, align=(Align.MIN, Align.CENTER, Align.MIN))
fidelio = top_jaw + back_spine + bot_jaw + cradle_bp.part + rib
export_step(fidelio, os.path.join(out_dir, "fidelio_hook.step"))

for name in ("cantilever_beam.step", "wall_bracket.step", "curved_hook.step", "curved_hook_thin.step", "speaker_enclosure.step", "fidelio_hook.step"):
    p = os.path.join(out_dir, name)
    print(f"GENERATED {name} {os.path.getsize(p)} bytes")
"""


def generate_step_files():
    os.makedirs(STEP_DIR, exist_ok=True)
    proc = subprocess.run(
        [BUILD123D_PY, "-I", "-c", _GEN_STEPS_CODE, STEP_DIR],
        capture_output=True,
        text=True,
        check=True,
    )
    print(proc.stdout.strip())


# ---------------------------------------------------------------------------
# 2. OCCT Isolation Verification Test
# ---------------------------------------------------------------------------

def run_occt_isolation_test():
    """Verify build123d (OCCT 8.0.1) and FEA (netgen-occt 7.8.1) run in strict process isolation."""
    p_b = subprocess.run(
        [
            BUILD123D_PY,
            "-I",
            "-c",
            "import OCP, build123d, importlib.util, importlib.metadata; "
            "assert importlib.util.find_spec('ngsolve') is None; "
            "assert importlib.util.find_spec('netgen') is None; "
            "print(importlib.metadata.version('cadquery-ocp-novtk'))",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    p_f = subprocess.run(
        [
            FEA_PY,
            "-I",
            "-c",
            "import ngsolve, netgen.occ, importlib.util, importlib.metadata; "
            "assert importlib.util.find_spec('OCP') is None; "
            "assert importlib.util.find_spec('build123d') is None; "
            "print(ngsolve.__version__, importlib.metadata.version('netgen-occt'))",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    ngs_ver, ng_occt = p_f.stdout.strip().split()
    return {
        "build123dOcctVersion": p_b.stdout.strip(),
        "feaNgsVersion": ngs_ver,
        "netgenOcctPin": ng_occt,
        "crossImportAbsent": True,
        "isolatedSubprocessExchange": True,
    }


# ---------------------------------------------------------------------------
# 3. Isolated Netgen + NGSolve Runner (measures true per-case Peak RSS!)
# ---------------------------------------------------------------------------

_NGSOLVE_SUB_CODE = r"""
import json, math, os, resource, sys, time
import netgen.meshing as ngm_mod
import netgen.occ as occ
import ngsolve as ngs
import numpy as np

ngs.ngsglobals.msg_level = 0
try:
    ngm_mod.SetMessageImportance(0)
except Exception:
    pass

cfg = json.loads(sys.argv[1])
t0 = time.perf_counter()

geo_in = occ.OCCGeometry(cfg["step"])
solid = list(geo_in.shape.solids)[0]
faces = list(solid.faces)
for i, f in enumerate(faces):
    f.name = f"f_{i}"

geo = occ.OCCGeometry(solid)
mp = ngm_mod.MeshingParameters(
    maxh=cfg["maxh"],
    grading=cfg.get("grading", 0.4),
    curvaturesafety=cfg.get("curvaturesafety", 2.0),
)
ngm = geo.GenerateMesh(mp=mp)
mesh = ngs.Mesh(ngm)
curve_order = int(cfg.get("curveOrder", 2))
if curve_order > 1:
    mesh.Curve(curve_order)
t_mesh = time.perf_counter()

# Compute per-face mesh normals & centers for exact matching
ir1 = ngs.IntegrationRule([(1.0 / 3.0, 1.0 / 3.0)], [0.5])
mips1 = mesh.MapToAllElements(ir1, ngs.BND)
el_nrms = ngs.specialcf.normal(3)(mips1)
el_ctrs = ngs.CF((ngs.x, ngs.y, ngs.z))(mips1)
bnd_els = list(mesh.Elements(ngs.BND))
face_info = {}
for i, f in enumerate(faces):
    c = f.center
    bb = f.bounding_box
    face_info[f"f_{i}"] = {
        "area": float(f.mass),
        "center": [float(c.x), float(c.y), float(c.z)],
        "bbox": [float(bb[0].x), float(bb[0].y), float(bb[0].z), float(bb[1].x), float(bb[1].y), float(bb[1].z)],
        "n_sum": np.zeros(3),
        "a_sum": 0.0,
    }
for k, el in enumerate(bnd_els):
    vs = [np.array(mesh[v].point) for v in el.vertices]
    a = 0.5 * float(np.linalg.norm(np.cross(vs[1] - vs[0], vs[2] - vs[0])))
    if el.mat in face_info:
        face_info[el.mat]["n_sum"] += el_nrms[k] * a
        face_info[el.mat]["a_sum"] += a
for fi in face_info.values():
    nl = float(np.linalg.norm(fi["n_sum"]))
    fi["normal"] = (fi["n_sum"] / nl).tolist() if nl > 1e-12 else [0.0, 0.0, 0.0]

def select_faces(rule):
    kind = rule["kind"]
    out = []
    for name, info in face_info.items():
        c = info["center"]
        bb = info["bbox"]
        n = info["normal"]
        if kind == "plane":
            ax = rule["axis"]
            val = rule["value"]
            tol = rule.get("tol", 0.15)
            if abs(bb[ax] - val) < tol and abs(bb[ax + 3] - val) < tol:
                if "yRange" in rule and not (rule["yRange"][0] <= c[1] <= rule["yRange"][1]):
                    continue
                if "zRange" in rule and not (rule["zRange"][0] <= c[2] <= rule["zRange"][1]):
                    continue
                if "xRange" in rule and not (rule["xRange"][0] <= c[0] <= rule["xRange"][1]):
                    continue
                out.append(name)
        elif kind == "bbox_inside":
            b = rule["bbox"]
            if (bb[0] >= b[0] and bb[3] <= b[3] and bb[1] >= b[1] and bb[4] <= b[4] and bb[2] >= b[2] and bb[5] <= b[5]):
                if rule.get("excludeAxisPlane") is not None:
                    ex_ax, ex_v = rule["excludeAxisPlane"]
                    if abs(bb[ex_ax] - ex_v) < 0.05 and abs(bb[ex_ax + 3] - ex_v) < 0.05:
                        continue
                out.append(name)
        elif kind == "normal_box":
            b = rule["bbox"]
            nv = np.array(rule["normal"], dtype=float)
            if (c[0] >= b[0] and c[0] <= b[3] and c[1] >= b[1] and c[1] <= b[4] and c[2] >= b[2] and c[2] <= b[5]):
                if float(np.dot(n, nv)) > rule.get("minDot", 0.5):
                    out.append(name)
        elif kind == "centers":
            for tc in rule["points"]:
                if float(np.linalg.norm(np.array(c) - np.array(tc))) < rule.get("tol", 1.5):
                    out.append(name)
                    break
    return sorted(out)

clamp_faces = []
for r in cfg["clampRules"]:
    clamp_faces.extend(select_faces(r))
clamp_faces = sorted(set(clamp_faces))

load_faces = []
for r in cfg["loadRules"]:
    load_faces.extend(select_faces(r))
load_faces = sorted(set(load_faces))

assert clamp_faces, f"No clamp faces matched! face_info={ {k: (v['center'], v['bbox']) for k,v in face_info.items()} }"
assert load_faces, f"No load faces matched!"

fes = ngs.VectorH1(mesh, order=2, dirichlet="|".join(clamp_faces))
u, v = fes.TrialFunction(), fes.TestFunction()
E = float(cfg["E"])
nu = float(cfg["nu"])
mu = E / (2.0 * (1.0 + nu))
lam = E * nu / ((1.0 + nu) * (1.0 - 2.0 * nu))
eps = lambda w: 0.5 * (ngs.Grad(w) + ngs.Grad(w).trans)
sig_op = lambda w: 2.0 * mu * eps(w) + lam * ngs.Trace(eps(w)) * ngs.Id(3)

a = ngs.BilinearForm(fes, symmetric=True)
a += (2.0 * mu * ngs.InnerProduct(eps(u), eps(v)) + lam * ngs.div(u) * ngs.div(v)) * ngs.dx
a.Assemble()
t_asm = time.perf_counter()

inv = a.mat.Inverse(fes.FreeDofs(), inverse="sparsecholesky")
t_fac = time.perf_counter()

bnd_load = "|".join(load_faces)
area_load = float(ngs.Integrate(ngs.CF(1.0), mesh, ngs.BND, definedon=mesh.Boundaries(bnd_load), order=4))
F_vec = np.array(cfg["force"], dtype=float)
t_vec = F_vec / area_load
lf = ngs.LinearForm(fes)
lf += ngs.InnerProduct(ngs.CF(tuple(float(x) for x in t_vec)), v) * ngs.ds(definedon=mesh.Boundaries(bnd_load))
lf.Assemble()

gfu = ngs.GridFunction(fes)
gfu.vec.data = inv * lf.vec
t_solve = time.perf_counter()

# Exact virtual-work reaction equilibrium
free = fes.FreeDofs()
free_np = np.array([bool(free[i]) for i in range(fes.ndof)])
res = lf.vec.CreateVector()
res.data = a.mat * gfu.vec - lf.vec
r_dir = res.CreateVector()
r_dir.data = res
r_dir.FV().NumPy()[free_np] = 0.0
gf_rb = ngs.GridFunction(fes)
x, y, z = ngs.x, ngs.y, ngs.z
rb_cfs = [ngs.CF((1,0,0)), ngs.CF((0,1,0)), ngs.CF((0,0,1)), ngs.CF((0,-z,y)), ngs.CF((z,0,-x)), ngs.CF((-y,x,0))]
f_app, m_app, r_f, r_m = [], [], [], []
for k, cf in enumerate(rb_cfs):
    gf_rb.Set(cf)
    if k < 3:
        f_app.append(ngs.InnerProduct(lf.vec, gf_rb.vec))
        r_f.append(ngs.InnerProduct(r_dir, gf_rb.vec))
    else:
        m_app.append(ngs.InnerProduct(lf.vec, gf_rb.vec))
        r_m.append(ngs.InnerProduct(r_dir, gf_rb.vec))
f_app = np.array(f_app); r_f = np.array(r_f)
m_app = np.array(m_app); r_m = np.array(r_m)
f_err_pct = 100.0 * float(np.linalg.norm(f_app + r_f)) / max(float(np.linalg.norm(f_app)), 1e-9)
m_err_pct = 100.0 * float(np.linalg.norm(m_app + r_m)) / max(float(np.linalg.norm(m_app)), 1.0)

# Gauss-point stresses (exact 4-point order-2 Keast rule)
ir_tet = ngs.IntegrationRule(ngs.ET.TET, order=2)
mips_vol = mesh.MapToAllElements(ir_tet, ngs.VOL)
gp_coords = ngs.CF((ngs.x, ngs.y, ngs.z))(mips_vol)
gp_disp = gfu(mips_vol)
sig_cf = sig_op(gfu)
s6_cf = ngs.CF((sig_cf[0,0], sig_cf[1,1], sig_cf[2,2], sig_cf[0,1], sig_cf[1,2], sig_cf[2,0]))
gp_sig = s6_cf(mips_vol)
J = ngs.specialcf.JacobianMatrix(3)(mips_vol).reshape(-1, 3, 3)
gp_w = np.abs(np.linalg.det(J)) * np.tile(np.array([p.weight for p in ir_tet]), mesh.ne)

# von Mises
sxx, syy, szz, sxy, syz, szx = gp_sig.T
vm = np.sqrt(np.maximum(0.0, 0.5 * ((sxx - syy)**2 + (syy - szz)**2 + (szz - sxx)**2) + 3.0 * (sxy**2 + syz**2 + szx**2)))
order = np.argsort(vm)
cum = np.cumsum(gp_w[order])
p995_vm = float(vm[order][min(len(vm)-1, int(np.searchsorted(cum, 0.995 * cum[-1])))])
peak_vm = float(vm.max())

# Max deflection on curved surface P2 nodes
ir_p2tri = ngs.IntegrationRule([(0,0), (1,0), (0,1), (0.5,0), (0.5,0.5), (0,0.5)], [1.0]*6)
mips_bnd = mesh.MapToAllElements(ir_p2tri, ngs.BND)
bnd_disp = gfu(mips_bnd)
max_disp = float(np.linalg.norm(bnd_disp, axis=1).max())

# Optional probe points (displacement, raw discontinuous stress, and H1-recovered nodal stress)
probes = {}
if cfg.get("probes"):
    fes_s6 = ngs.H1(mesh, order=1, dim=6)
    gf_s6 = ngs.GridFunction(fes_s6)
    gf_s6.Set(s6_cf)
    for pname, pt in cfg["probes"].items():
        try:
            mp_pt = mesh(pt[0], pt[1], pt[2])
            probes[pname] = {
                "disp": [float(v) for v in gfu(mp_pt)],
                "sig6": [float(v) for v in s6_cf(mp_pt)],
                "sig6H1": [float(v) for v in gf_s6(mp_pt)],
            }
        except Exception as e:
            probes[pname] = {"error": str(e)}

t_end = time.perf_counter()
rss_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0

print(json.dumps({
    "engine": "Netgen+NGSolve",
    "tets": int(mesh.ne),
    "nodes": int(mesh.nv + mesh.nedge),
    "dofs": int(fes.ndof),
    "clampFaces": len(clamp_faces),
    "loadFaces": len(load_faces),
    "loadAreaMm2": round(area_load, 3),
    "maxDeflectionMm": round(max_disp, 6),
    "p995VmMpa": round(p995_vm, 4),
    "peakVmMpa": round(peak_vm, 4),
    "forceErrorPct": round(f_err_pct, 8),
    "momentErrorPct": round(m_err_pct, 8),
    "meshMs": round((t_mesh - t0) * 1000.0, 1),
    "assembleMs": round((t_asm - t_mesh) * 1000.0, 1),
    "factorMs": round((t_fac - t_asm) * 1000.0, 1),
    "solveMs": round((t_solve - t_fac) * 1000.0, 1),
    "totalMs": round((t_end - t0) * 1000.0, 1),
    "peakRssMb": round(rss_mb, 1),
    "probes": probes,
}))
"""


def run_ngsolve_case(cfg):
    proc = subprocess.run(
        [FEA_PY, "-I", "-c", _NGSOLVE_SUB_CODE, json.dumps(cfg)],
        capture_output=True,
        text=True,
        check=True,
    )
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip()]
    return json.loads(lines[-1])


# ---------------------------------------------------------------------------
# 4. Isolated Gmsh 5.0 + CalculiX 2.21 C3D10 Runner (measures true Peak RSS!)
# ---------------------------------------------------------------------------

_GMSH_CCX_SUB_CODE = r"""
import json, math, os, resource, subprocess, sys, tempfile, time
import gmsh
import numpy as np

cfg = json.loads(sys.argv[1])
ccx_bin = sys.argv[2]
t0 = time.perf_counter()

gmsh.initialize()
gmsh.option.setNumber("General.Terminal", 0)
gmsh.model.add("part")
gmsh.model.occ.importShapes(cfg["step"])
gmsh.model.occ.synchronize()
gmsh.option.setNumber("Mesh.CharacteristicLengthMax", float(cfg["maxh"]))
gmsh.option.setNumber("Mesh.CharacteristicLengthMin", float(cfg["maxh"]) * 0.2)
gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 12)
gmsh.option.setNumber("Mesh.ElementOrder", 2)
gmsh.option.setNumber("Mesh.SecondOrderIncomplete", 0)
gmsh.model.mesh.generate(3)

# Extract all nodes
ntags, ncoords, _ = gmsh.model.mesh.getNodes()
ntags = np.asarray(ntags, dtype=np.int64)
coords = np.asarray(ncoords, dtype=np.float64).reshape(-1, 3)
# Remap to dense 1-based CalculiX node IDs
order_n = np.argsort(ntags)
ntags_s = ntags[order_n]
coords_s = coords[order_n]
tag_to_1 = {int(t): i + 1 for i, t in enumerate(ntags_s)}

# Extract 10-node tets (Gmsh type 11) and remap to CalculiX C3D10 ordering [0,1,2,3,4,5,6,7,9,8]
etags, enodes = gmsh.model.mesh.getElementsByType(11)
tets_raw = np.asarray(enodes, dtype=np.int64).reshape(-1, 10)
n_tets = len(tets_raw)
tets_ccx = np.empty((n_tets, 10), dtype=np.int64)
for idx_c, idx_g in enumerate((0, 1, 2, 3, 4, 5, 6, 7, 9, 8)):
    tets_ccx[:, idx_c] = np.searchsorted(ntags_s, tets_raw[:, idx_g]) + 1

# Ensure positive Jacobian orientation for every C3D10 element
p0 = coords_s[tets_ccx[:, 0] - 1]
p1 = coords_s[tets_ccx[:, 1] - 1]
p2 = coords_s[tets_ccx[:, 2] - 1]
p3 = coords_s[tets_ccx[:, 3] - 1]
vol6 = np.einsum("ij,ij->i", np.cross(p1 - p0, p2 - p0), p3 - p0)
neg = vol6 < 0.0
if np.any(neg):
    # Swap corner 1 <-> 2, midpoint 4(0-1)<->6(0-2), midpoint 8(1-3)<->9(2-3)
    tets_ccx[neg] = tets_ccx[neg][:, [0, 2, 1, 3, 6, 5, 4, 7, 9, 8]]

# Inspect B-rep surfaces to match clampRules and loadRules
surf_entities = gmsh.model.getEntities(2)
surf_info = {}
for dim, tag in surf_entities:
    xmin, ymin, zmin, xmax, ymax, zmax = gmsh.model.getBoundingBox(dim, tag)
    cx, cy, cz = gmsh.model.occ.getCenterOfMass(dim, tag)
    mass = gmsh.model.occ.getMass(dim, tag)
    # Approximate outward normal via 6-node triangles on surface
    _tt, tnodes = gmsh.model.mesh.getElementsByType(9, tag)
    tris = np.asarray(tnodes, dtype=np.int64).reshape(-1, 6) if len(tnodes) else np.zeros((0, 6), dtype=np.int64)
    if len(tris):
        q0 = coords_s[np.searchsorted(ntags_s, tris[:, 0])]
        q1 = coords_s[np.searchsorted(ntags_s, tris[:, 1])]
        q2 = coords_s[np.searchsorted(ntags_s, tris[:, 2])]
        nsum = np.cross(q1 - q0, q2 - q0).sum(axis=0)
        nl = float(np.linalg.norm(nsum))
        nrm = (nsum / nl).tolist() if nl > 1e-12 else [0.0, 0.0, 0.0]
    else:
        nrm = [0.0, 0.0, 0.0]
    surf_info[tag] = {
        "bbox": [xmin, ymin, zmin, xmax, ymax, zmax],
        "center": [cx, cy, cz],
        "area": mass,
        "normal": nrm,
        "tris6": tris,
    }

def select_surfs(rule):
    kind = rule["kind"]
    out = []
    for tag, info in surf_info.items():
        c = info["center"]
        bb = info["bbox"]
        n = info["normal"]
        if kind == "plane":
            ax = rule["axis"]; val = rule["value"]; tol = rule.get("tol", 0.15)
            if abs(bb[ax] - val) < tol and abs(bb[ax + 3] - val) < tol:
                if "yRange" in rule and not (rule["yRange"][0] <= c[1] <= rule["yRange"][1]): continue
                if "zRange" in rule and not (rule["zRange"][0] <= c[2] <= rule["zRange"][1]): continue
                if "xRange" in rule and not (rule["xRange"][0] <= c[0] <= rule["xRange"][1]): continue
                out.append(tag)
        elif kind == "bbox_inside":
            b = rule["bbox"]
            if (bb[0] >= b[0] and bb[3] <= b[3] and bb[1] >= b[1] and bb[4] <= b[4] and bb[2] >= b[2] and bb[5] <= b[5]):
                if rule.get("excludeAxisPlane") is not None:
                    ex_ax, ex_v = rule["excludeAxisPlane"]
                    if abs(bb[ex_ax] - ex_v) < 0.05 and abs(bb[ex_ax + 3] - ex_v) < 0.05: continue
                out.append(tag)
        elif kind == "normal_box":
            b = rule["bbox"]
            nv = np.array(rule["normal"], dtype=float)
            if (c[0] >= b[0] and c[0] <= b[3] and c[1] >= b[1] and c[1] <= b[4] and c[2] >= b[2] and c[2] <= b[5]):
                # Check both +/- orientation since Gmsh surface orientation can be flipped
                if abs(float(np.dot(n, nv))) > rule.get("minDot", 0.5):
                    out.append(tag)
        elif kind == "centers":
            for tc in rule["points"]:
                if float(np.linalg.norm(np.array(c) - np.array(tc))) < rule.get("tol", 1.5):
                    out.append(tag)
                    break
    return sorted(out)

clamp_surfs = sorted(set(t for r in cfg["clampRules"] for t in select_surfs(r)))
load_surfs = sorted(set(t for r in cfg["loadRules"] for t in select_surfs(r)))
assert clamp_surfs, "Gmsh matched 0 clamp surfaces"
assert load_surfs, "Gmsh matched 0 load surfaces"

# Collect clamped nodes (all nodes on clamp_surfs)
clamp_nodes = set()
for st in clamp_surfs:
    tris = surf_info[st]["tris6"]
    for t in tris.ravel():
        clamp_nodes.add(tag_to_1[int(t)])
clamp_nodes = sorted(clamp_nodes)

# Compute exact consistent 6-node quadratic triangle nodal loads on load_surfs (6-point Gauss rule)
# Reference 6-node triangle: corners (0,0),(1,0),(0,1), mids (0.5,0),(0.5,0.5),(0,0.5)
gp_tri = [
    (0.091576213509771, 0.091576213509771, 0.109951743655322 * 0.5),
    (0.816847572980459, 0.091576213509771, 0.109951743655322 * 0.5),
    (0.091576213509771, 0.816847572980459, 0.109951743655322 * 0.5),
    (0.445948490915965, 0.445948490915965, 0.223381589678011 * 0.5),
    (0.108103018168070, 0.445948490915965, 0.223381589678011 * 0.5),
    (0.445948490915965, 0.108103018168070, 0.223381589678011 * 0.5),
]
def tri6_N_dN(r, s):
    l1, l2, l3 = 1.0 - r - s, r, s
    N = np.array([l1*(2*l1-1), l2*(2*l2-1), l3*(2*l3-1), 4*l1*l2, 4*l2*l3, 4*l3*l1])
    dNr = np.array([1 - 4*l1, 4*l2 - 1, 0.0, 4*(l1 - l2), 4*l3, -4*l3])
    dNs = np.array([1 - 4*l1, 0.0, 4*l3 - 1, -4*l2, 4*l2, 4*(l1 - l3)])
    return N, dNr, dNs

nodal_area_w = {}
total_load_area = 0.0
for st in load_surfs:
    tris = surf_info[st]["tris6"]
    for tri in tris:
        nids = [tag_to_1[int(t)] for t in tri]
        X = coords_s[np.array(nids) - 1]  # (6, 3)
        for r, s, w in gp_tri:
            N, dNr, dNs = tri6_N_dN(r, s)
            dXr = dNr @ X
            dXs = dNs @ X
            dA = float(np.linalg.norm(np.cross(dXr, dXs))) * w
            total_load_area += dA
            for k in range(6):
                nid = nids[k]
                nodal_area_w[nid] = nodal_area_w.get(nid, 0.0) + dA * float(N[k])

F_vec = np.array(cfg["force"], dtype=np.float64)
traction = F_vec / total_load_area

gmsh.finalize()
t_mesh = time.perf_counter()
gmsh_rss_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0

# Write CalculiX .inp deck in temp dir and run ccx
with tempfile.TemporaryDirectory(prefix="ccx_bench_") as td:
    job = os.path.join(td, "job")
    with open(job + ".inp", "w") as f:
        f.write("*NODE, NSET=NALL\n")
        for i, (x, y, z) in enumerate(coords_s, start=1):
            f.write(f"{i}, {x:.10g}, {y:.10g}, {z:.10g}\n")
        f.write("*ELEMENT, TYPE=C3D10, ELSET=EALL\n")
        for i, row in enumerate(tets_ccx, start=1):
            f.write(f"{i}, " + ", ".join(str(int(v)) for v in row) + "\n")
        f.write("*NSET, NSET=NCLAMP\n")
        for k in range(0, len(clamp_nodes), 16):
            f.write(", ".join(str(n) for n in clamp_nodes[k:k+16]) + "\n")
        f.write("*MATERIAL, NAME=MAT1\n*ELASTIC\n")
        f.write(f"{cfg['E']}, {cfg['nu']}\n")
        f.write("*SOLID SECTION, ELSET=EALL, MATERIAL=MAT1\n")
        f.write("*BOUNDARY\nNCLAMP, 1, 3, 0.0\n")
        f.write("*STEP\n*STATIC\n")
        f.write("*CLOAD\n")
        for nid, aw in sorted(nodal_area_w.items()):
            for dof_idx in range(3):
                val = traction[dof_idx] * aw
                if abs(val) > 1e-15:
                    f.write(f"{nid}, {dof_idx + 1}, {val:.12g}\n")
        f.write("*NODE FILE\nU\n")
        f.write("*EL FILE\nS\n")
        f.write("*NODE PRINT, NSET=NCLAMP, TOTALS=ONLY\nRF\n")
        f.write("*END STEP\n")

    t_ccx0 = time.perf_counter()
    env = os.environ.copy()
    env["OMP_NUM_THREADS"] = "1"
    # Measure CalculiX peak RSS via /usr/bin/time -v or RUSAGE_CHILDREN
    r_before = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    proc = subprocess.run([ccx_bin, "-i", job], cwd=td, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"ccx failed ({proc.returncode}): {proc.stdout[-800:]} {proc.stderr[-400:]}")
    t_ccx1 = time.perf_counter()
    ccx_rss_mb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024.0

    # Parse .dat for total reaction force (CalculiX leaves a blank line after header)
    rf_total = [0.0, 0.0, 0.0]
    with open(job + ".dat", "r") as df:
        lines = df.readlines()
    for idx_l, ln in enumerate(lines):
        if "total force" in ln.lower():
            for j in range(idx_l + 1, min(idx_l + 6, len(lines))):
                parts = lines[j].split()
                if len(parts) >= 3:
                    try:
                        rf_total = [float(parts[0]), float(parts[1]), float(parts[2])]
                        break
                    except ValueError:
                        continue

    # Parse .frd for nodal displacements U and nodal stresses S
    n_nodes = len(coords_s)
    U = np.zeros((n_nodes, 3), dtype=np.float64)
    S = np.zeros((n_nodes, 6), dtype=np.float64)
    mode = None
    with open(job + ".frd", "r") as ff:
        for ln in ff:
            if ln.startswith(" -4  DISP"):
                mode = "U"
            elif ln.startswith(" -4  STRESS"):
                mode = "S"
            elif ln.startswith(" -3"):
                mode = None
            elif ln.startswith(" -1") and mode is not None:
                nid = int(ln[3:13]) - 1
                if mode == "U":
                    U[nid, 0] = float(ln[13:25])
                    U[nid, 1] = float(ln[25:37])
                    U[nid, 2] = float(ln[37:49])
                elif mode == "S":
                    S[nid, 0] = float(ln[13:25])
                    S[nid, 1] = float(ln[25:37])
                    S[nid, 2] = float(ln[37:49])
                    S[nid, 3] = float(ln[49:61])
                    S[nid, 4] = float(ln[61:73])
                    S[nid, 5] = float(ln[73:85])

    max_disp = float(np.linalg.norm(U, axis=1).max())
    # Compute exact 4-point tet Gauss-point stresses from C3D10 displacements for apples-to-apples p99.5!
    E = float(cfg["E"]); nu = float(cfg["nu"])
    mu = E / (2.0 * (1.0 + nu))
    lam = E * nu / ((1.0 + nu) * (1.0 - 2.0 * nu))
    a_q = (5.0 - math.sqrt(5.0)) / 20.0
    b_q = (5.0 + 3.0 * math.sqrt(5.0)) / 20.0
    qpts = ((a_q, a_q, a_q), (b_q, a_q, a_q), (a_q, b_q, a_q), (a_q, a_q, b_q))
    # C3D10 edge pairs matching [4=(0,1), 5=(1,2), 6=(2,0), 7=(0,3), 8=(1,3), 9=(2,3)]
    edges10 = ((0,1), (1,2), (2,0), (0,3), (1,3), (2,3))
    dL_ref = np.array([[-1,-1,-1],[1,0,0],[0,1,0],[0,0,1]], dtype=np.float64)
    g_refs = []
    for xr, yr, zr in qpts:
        L = np.array([1.0 - xr - yr - zr, xr, yr, zr])
        g = np.zeros((10, 3))
        for i in range(4):
            g[i] = (4.0 * L[i] - 1.0) * dL_ref[i]
        for k, (i, j) in enumerate(edges10):
            g[4 + k] = 4.0 * (L[i] * dL_ref[j] + L[j] * dL_ref[i])
        g_refs.append(g)
    g_refs = np.stack(g_refs, axis=0)  # (4, 10, 3)

    X_e = coords_s[tets_ccx - 1]  # (nt, 10, 3)
    U_e = U[tets_ccx - 1]         # (nt, 10, 3)
    vm_all = np.empty(n_tets * 4, dtype=np.float64)
    w_all = np.empty(n_tets * 4, dtype=np.float64)
    for qi in range(4):
        g = g_refs[qi]  # (10, 3)
        J = np.einsum("eak,aj->ekj", X_e, g)  # dX_k / dxi_j -> shape (nt, 3, 3)
        detJ = np.abs(np.linalg.det(J))
        invJT = np.linalg.inv(J).transpose(0, 2, 1)  # (nt, 3, 3): dxi_j / dX_l -> (invJ)^T
        # grad_X N_a = dxi_j/dX_l * dN_a/dxi_j
        # J[e, k, j] = dX_k / dxi_j => invJ[e, j, l] = dxi_j / dX_l
        invJ = np.linalg.inv(J)
        dN_X = np.einsum("aj,ejl->eal", g, invJ)  # (nt, 10, 3)
        gradU = np.einsum("eai,eaj->eij", U_e, dN_X)  # dU_i / dX_j
        eps_e = 0.5 * (gradU + gradU.transpose(0, 2, 1))
        tr = eps_e[:, 0, 0] + eps_e[:, 1, 1] + eps_e[:, 2, 2]
        sxx = 2*mu*eps_e[:,0,0] + lam*tr
        syy = 2*mu*eps_e[:,1,1] + lam*tr
        szz = 2*mu*eps_e[:,2,2] + lam*tr
        sxy = 2*mu*eps_e[:,0,1]
        syz = 2*mu*eps_e[:,1,2]
        szx = 2*mu*eps_e[:,2,0]
        vm_q = np.sqrt(np.maximum(0.0, 0.5*((sxx-syy)**2 + (syy-szz)**2 + (szz-sxx)**2) + 3*(sxy**2 + syz**2 + szx**2)))
        vm_all[qi::4] = vm_q
        w_all[qi::4] = detJ / 24.0

    ord_v = np.argsort(vm_all)
    cum = np.cumsum(w_all[ord_v])
    p995_vm = float(vm_all[ord_v][min(len(vm_all)-1, int(np.searchsorted(cum, 0.995 * cum[-1])))])
    peak_vm = float(vm_all.max())

    # Probes via nearest node
    probes = {}
    for pname, pt in (cfg.get("probes") or {}).items():
        d2 = np.sum((coords_s - np.array(pt)[None, :])**2, axis=1)
        ni = int(np.argmin(d2))
        probes[pname] = {
            "distMm": round(float(math.sqrt(d2[ni])), 4),
            "disp": [float(v) for v in U[ni]],
            "sig6": [float(v) for v in S[ni]],
        }

    f_err_pct = 100.0 * float(np.linalg.norm(F_vec + np.array(rf_total))) / max(float(np.linalg.norm(F_vec)), 1e-9)
    t_end = time.perf_counter()

    print(json.dumps({
        "engine": "Gmsh+CalculiX",
        "tets": int(n_tets),
        "nodes": int(n_nodes),
        "dofs": int(n_nodes * 3),
        "clampFaces": len(clamp_surfs),
        "loadFaces": len(load_surfs),
        "loadAreaMm2": round(total_load_area, 3),
        "maxDeflectionMm": round(max_disp, 6),
        "p995VmMpa": round(p995_vm, 4),
        "peakVmMpa": round(peak_vm, 4),
        "forceErrorPct": round(f_err_pct, 8),
        "meshMs": round((t_mesh - t0) * 1000.0, 1),
        "solveMs": round((t_ccx1 - t_ccx0) * 1000.0, 1),
        "totalMs": round((t_end - t0) * 1000.0, 1),
        "peakRssMb": round(max(gmsh_rss_mb, ccx_rss_mb), 1),
        "gmshRssMb": round(gmsh_rss_mb, 1),
        "ccxRssMb": round(ccx_rss_mb, 1),
        "probes": probes,
    }))
"""


def run_gmsh_ccx_case(cfg):
    env = os.environ.copy()
    env["LD_LIBRARY_PATH"] = f"{CCX_LIB}:{env.get('LD_LIBRARY_PATH', '')}"
    proc = subprocess.run(
        ["uv", "run", "--quiet", "--with", "gmsh", "--with", "numpy", "python", "-c", _GMSH_CCX_SUB_CODE, json.dumps(cfg), CCX_BIN],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip()]
    return json.loads(lines[-1])


# ---------------------------------------------------------------------------
# 5. Benchmark Suite Definitions & Execution
# ---------------------------------------------------------------------------

def run_all_benchmarks():
    print("Step 1: Generating 5 real STEP files via .cache/build123d/python (OCCT 8.0.1)...")
    generate_step_files()

    print("\nStep 2: Verifying strict OCCT isolation...")
    iso = run_occt_isolation_test()
    print("  Isolation OK:", iso)

    results = {"isolation": iso, "cases": {}}

    # --- Case 1: Slender cantilever beam (100x10x10 mm), 3 mesh sizes + analytical + refusal ---
    print("\nStep 3: Case 1 - Cantilever beam (100x10x10 mm) 3-level convergence...")
    beam_step = os.path.join(STEP_DIR, "cantilever_beam.step")
    L, b, h, F = 100.0, 10.0, 10.0, 10.0
    I = b * (h ** 3) / 12.0
    G = E_PLA / (2.0 * (1.0 + NU_PLA))
    kappa_cowper = 10.0 * (1.0 + NU_PLA) / (12.0 + 11.0 * NU_PLA)
    w_eb = F * (L ** 3) / (3.0 * E_PLA * I)
    w_timo = w_eb + F * L / (kappa_cowper * G * b * h)
    sig_mid_exact = (F * 50.0) * (h / 2.0) / I  # 3.0 MPa

    beam_runs = []
    for label, mh in (("coarse", 6.0), ("medium", 3.0), ("fine", 1.8)):
        cfg = {
            "step": beam_step,
            "maxh": mh,
            "E": E_PLA,
            "nu": NU_PLA,
            "clampRules": [{"kind": "plane", "axis": 0, "value": 0.0}],
            "loadRules": [{"kind": "plane", "axis": 0, "value": 100.0}],
            "force": [0.0, 0.0, -10.0],
            "probes": {"tip": [100.0, 5.0, 5.0], "midTop": [50.0, 5.0, 9.99]},
        }
        ng = run_ngsolve_case(cfg)
        cx = run_gmsh_ccx_case(cfg)
        ng_w = abs(ng["probes"]["tip"]["disp"][2])
        cx_w = abs(cx["probes"]["tip"]["disp"][2])
        print(
            f"  [{label:6s} h={mh}] NGSolve: tets={ng['tets']:5d} dofs={ng['dofs']:6d} w_tip={ng_w:.5f}mm "
            f"(err_Timo={100*(ng_w-w_timo)/w_timo:+.2f}%) {ng['totalMs']:6.1f}ms RSS={ng['peakRssMb']:.0f}MB | "
            f"CCX: tets={cx['tets']:5d} dofs={cx['dofs']:6d} w_tip={cx_w:.5f}mm "
            f"(diff={100*(ng_w-cx_w)/cx_w:+.2f}%) {cx['totalMs']:6.1f}ms RSS={cx['peakRssMb']:.0f}MB"
        )
        beam_runs.append({"level": label, "maxh": mh, "ngsolve": ng, "calculix": cx})

    # Also verify worker.py hard refusal on underconstrained cantilever beam
    sys.path.insert(0, os.path.dirname(__file__))
    import worker as fea_worker
    ref_zero = fea_worker.solve_request({
        "id": 901, "stepFile": beam_step, "body": 0, "clamps": [],
        "forces": [{"id": "f1", "label": "tip", "point": [100, 5, 5], "normal": [1, 0, 0], "vector": [0, 0, -10]}],
        "material": "PLA", "quality": "fast", "includeFields": False,
    })
    print(f"  Underconstrained zero-clamp refusal: ok={ref_zero['ok']} code={ref_zero.get('code')}")
    results["cases"]["cantilever"] = {
        "analytical": {
            "eulerBernoulliMm": round(w_eb, 6),
            "timoshenkoMm": round(w_timo, 6),
            "midSpanBendingMpa": round(sig_mid_exact, 4),
        },
        "runs": beam_runs,
        "underconstrainedRefusal": ref_zero,
    }

    # --- Case 2: Wall bracket (back-face vs screw-seat + gusset toe refinement) ---
    print("\nStep 4: Case 2 - Wall bracket (fixture sensitivity & gusset toe refinement)...")
    wb_step = os.path.join(STEP_DIR, "wall_bracket.step")
    # Screw holes are inside x in [0, 5], y in [-22, -8] and [8, 22], z in [43, 57], excluding x=0 and x=5 plates
    screw_clamp_rules = [
        {"kind": "bbox_inside", "bbox": [-0.1, -21.0, 44.0, 5.1, -9.0, 56.0], "excludeAxisPlane": [0, 0.0]},
        {"kind": "bbox_inside", "bbox": [-0.1, 9.0, 44.0, 5.1, 21.0, 56.0], "excludeAxisPlane": [0, 0.0]},
    ]
    back_clamp_rules = [{"kind": "plane", "axis": 0, "value": 0.0}]
    wb_load_rules = [{"kind": "plane", "axis": 0, "value": 60.0}]

    wb_back_std = run_ngsolve_case({
        "step": wb_step, "maxh": 3.5, "E": E_PLA, "nu": NU_PLA,
        "clampRules": back_clamp_rules, "loadRules": wb_load_rules, "force": [0.0, 0.0, -49.0],
    })
    wb_screw_std = run_ngsolve_case({
        "step": wb_step, "maxh": 3.5, "E": E_PLA, "nu": NU_PLA,
        "clampRules": screw_clamp_rules, "loadRules": wb_load_rules, "force": [0.0, 0.0, -49.0],
    })
    wb_back_ccx = run_gmsh_ccx_case({
        "step": wb_step, "maxh": 3.5, "E": E_PLA, "nu": NU_PLA,
        "clampRules": back_clamp_rules, "loadRules": wb_load_rules, "force": [0.0, 0.0, -49.0],
    })
    wb_screw_ccx = run_gmsh_ccx_case({
        "step": wb_step, "maxh": 3.5, "E": E_PLA, "nu": NU_PLA,
        "clampRules": screw_clamp_rules, "loadRules": wb_load_rules, "force": [0.0, 0.0, -49.0],
    })
    print(
        f"  [back-face  h=3.5] NGSolve: w={wb_back_std['maxDeflectionMm']:.4f}mm p99.5={wb_back_std['p995VmMpa']:.2f}MPa "
        f"({wb_back_std['totalMs']:.0f}ms) | CCX: w={wb_back_ccx['maxDeflectionMm']:.4f}mm p99.5={wb_back_ccx['p995VmMpa']:.2f}MPa ({wb_back_ccx['totalMs']:.0f}ms)"
    )
    print(
        f"  [screw-seat h=3.5] NGSolve: w={wb_screw_std['maxDeflectionMm']:.4f}mm p99.5={wb_screw_std['p995VmMpa']:.2f}MPa "
        f"(ratio={wb_screw_std['maxDeflectionMm']/wb_back_std['maxDeflectionMm']:.2f}x) | "
        f"CCX: w={wb_screw_ccx['maxDeflectionMm']:.4f}mm p99.5={wb_screw_ccx['p995VmMpa']:.2f}MPa "
        f"(ratio={wb_screw_ccx['maxDeflectionMm']/wb_back_ccx['maxDeflectionMm']:.2f}x)"
    )

    wb_refine = []
    for lbl, mh in (("coarse", 5.5), ("standard", 3.5), ("fine", 2.0)):
        r = run_ngsolve_case({
            "step": wb_step, "maxh": mh, "E": E_PLA, "nu": NU_PLA,
            "clampRules": back_clamp_rules, "loadRules": wb_load_rules, "force": [0.0, 0.0, -49.0],
        })
        print(f"  [gusset refine {lbl:8s} h={mh}] tets={r['tets']:5d} dofs={r['dofs']:6d} w={r['maxDeflectionMm']:.4f}mm p99.5={r['p995VmMpa']:.2f}MPa peak={r['peakVmMpa']:.2f}MPa")
        wb_refine.append({"level": lbl, "maxh": mh, "ngsolve": r})

    results["cases"]["wall_bracket"] = {
        "backFace": {"ngsolve": wb_back_std, "calculix": wb_back_ccx},
        "screwSeat": {"ngsolve": wb_screw_std, "calculix": wb_screw_ccx},
        "fixtureDeflectionRatioNgs": round(wb_screw_std["maxDeflectionMm"] / wb_back_std["maxDeflectionMm"], 3),
        "fixtureDeflectionRatioCcx": round(wb_screw_ccx["maxDeflectionMm"] / wb_back_ccx["maxDeflectionMm"], 3),
        "refinement": wb_refine,
    }

    # --- Case 3: Curved 180-deg hook (Winkler inner-fiber stress + Curve(2) vs Curve(1)) ---
    print("\nStep 5: Case 3 - Curved 180-deg hook (Winkler stress & curved P2 meshing)...")
    hook_step = os.path.join(STEP_DIR, "curved_hook.step")
    Ri, Ro, bh = 15.0, 25.0, 10.0
    Rc = 0.5 * (Ri + Ro)
    hh = Ro - Ri
    rn = hh / math.log(Ro / Ri)
    e_w = Rc - rn
    F_hook = 50.0
    M_hook = F_hook * (25.0 + Rc)  # lever arm from x=25 to centroid x=-20 is 45 mm
    winkler_inner = F_hook / (bh * hh) + M_hook * (rn - Ri) / (bh * hh * e_w * Ri)
    winkler_outer = F_hook / (bh * hh) - M_hook * (Ro - rn) / (bh * hh * e_w * Ro)

    hook_cfg_base = {
        "step": hook_step, "maxh": 2.8, "E": E_PLA, "nu": NU_PLA,
        "clampRules": [{"kind": "plane", "axis": 0, "value": 25.0, "yRange": [10.0, 30.0]}],
        "loadRules": [{"kind": "plane", "axis": 0, "value": 25.0, "yRange": [-30.0, -10.0]}],
        "force": [0.0, -50.0, 0.0],
        "probes": {"innerApex": [-15.02, 0.0, 5.0], "outerApex": [-24.98, 0.0, 5.0]},
    }
    hook_c2 = run_ngsolve_case({**hook_cfg_base, "curveOrder": 2})
    hook_c1 = run_ngsolve_case({**hook_cfg_base, "curveOrder": 1})
    hook_ccx = run_gmsh_ccx_case(hook_cfg_base)

    # Also test thin plane-stress curved hook (b=2 mm, F=10 N -> identical Winkler stress 16.695 MPa)
    hook_thin_step = os.path.join(STEP_DIR, "curved_hook_thin.step")
    hook_thin_cfg = {
        "step": hook_thin_step, "maxh": 2.0, "E": E_PLA, "nu": NU_PLA,
        "clampRules": [{"kind": "plane", "axis": 0, "value": 25.0, "yRange": [10.0, 30.0]}],
        "loadRules": [{"kind": "plane", "axis": 0, "value": 25.0, "yRange": [-30.0, -10.0]}],
        "force": [0.0, -10.0, 0.0],
        "probes": {"innerApex": [-15.02, 0.0, 1.0], "outerApex": [-24.98, 0.0, 1.0]},
    }
    hook_thin_c2 = run_ngsolve_case({**hook_thin_cfg, "curveOrder": 2})
    hook_thin_ccx = run_gmsh_ccx_case(hook_thin_cfg)

    syy_c2 = hook_c2["probes"]["innerApex"]["sig6"][1]
    syy_c1 = hook_c1["probes"]["innerApex"]["sig6"][1]
    syy_cx = hook_ccx["probes"]["innerApex"]["sig6"][1]
    syy_thin_c2 = hook_thin_c2["probes"]["innerApex"]["sig6"][1]
    syy_thin_cx = hook_thin_ccx["probes"]["innerApex"]["sig6"][1]
    print(
        f"  Winkler exact inner sigma_yy = {winkler_inner:.3f} MPa (outer = {winkler_outer:.3f} MPa)\n"
        f"  [b=10mm 3D] NGSolve Curve(2): inner={syy_c2:.3f} MPa, w={hook_c2['maxDeflectionMm']:.4f}mm ({hook_c2['totalMs']:.0f}ms)\n"
        f"  [b=10mm 3D] NGSolve Curve(1): inner={syy_c1:.3f} MPa, w={hook_c1['maxDeflectionMm']:.4f}mm\n"
        f"  [b=10mm 3D] Gmsh+CalculiX:    inner={syy_cx:.3f} MPa, w={hook_ccx['maxDeflectionMm']:.4f}mm ({hook_ccx['totalMs']:.0f}ms)\n"
        f"  [b=2mm  PS] NGSolve Curve(2): inner={syy_thin_c2:.3f} MPa ({100*(syy_thin_c2-winkler_inner)/winkler_inner:+.2f}% vs Winkler), w={hook_thin_c2['maxDeflectionMm']:.4f}mm\n"
        f"  [b=2mm  PS] Gmsh+CalculiX:    inner={syy_thin_cx:.3f} MPa ({100*(syy_thin_cx-winkler_inner)/winkler_inner:+.2f}% vs Winkler), w={hook_thin_ccx['maxDeflectionMm']:.4f}mm"
    )
    results["cases"]["curved_hook"] = {
        "winklerInnerMpa": round(winkler_inner, 4),
        "winklerOuterMpa": round(winkler_outer, 4),
        "ngsolveCurve2": hook_c2,
        "ngsolveCurve1": hook_c1,
        "calculix": hook_ccx,
        "thinPlaneStress": {"ngsolveCurve2": hook_thin_c2, "calculix": hook_thin_ccx},
    }

    # --- Case 4: Hollow 2 mm thin-walled speaker enclosure with carry handle ---
    print("\nStep 6: Case 4 - Hollow 2 mm thin-walled speaker enclosure...")
    spk_step = os.path.join(STEP_DIR, "speaker_enclosure.step")
    spk_cfg_std = {
        "step": spk_step, "maxh": 7.5, "curvaturesafety": 1.5, "E": E_PLA, "nu": NU_PLA,
        "clampRules": [{"kind": "plane", "axis": 2, "value": 0.0, "tol": 0.2}],
        "loadRules": [{"kind": "plane", "axis": 2, "value": 86.0, "tol": 0.2}],
        "force": [0.0, 0.0, 30.0],
    }
    spk_cfg_fine = {
        "step": spk_step, "maxh": 5.5, "curvaturesafety": 2.0, "E": E_PLA, "nu": NU_PLA,
        "clampRules": [{"kind": "plane", "axis": 2, "value": 0.0, "tol": 0.2}],
        "loadRules": [{"kind": "plane", "axis": 2, "value": 86.0, "tol": 0.2}],
        "force": [0.0, 0.0, 30.0],
    }
    spk_ng_std = run_ngsolve_case(spk_cfg_std)
    spk_cx_std = run_gmsh_ccx_case(spk_cfg_std)
    spk_ng_fine = run_ngsolve_case(spk_cfg_fine)
    print(
        f"  [h=7.5] NGSolve: tets={spk_ng_std['tets']:6d} dofs={spk_ng_std['dofs']:7d} w={spk_ng_std['maxDeflectionMm']:.4f}mm "
        f"p99.5={spk_ng_std['p995VmMpa']:.2f}MPa mesh={spk_ng_std['meshMs']:.0f}ms total={spk_ng_std['totalMs']:.0f}ms RSS={spk_ng_std['peakRssMb']:.0f}MB\n"
        f"  [h=7.5] CCX:     tets={spk_cx_std['tets']:6d} dofs={spk_cx_std['dofs']:7d} w={spk_cx_std['maxDeflectionMm']:.4f}mm "
        f"p99.5={spk_cx_std['p995VmMpa']:.2f}MPa mesh={spk_cx_std['meshMs']:.0f}ms total={spk_cx_std['totalMs']:.0f}ms RSS={spk_cx_std['peakRssMb']:.0f}MB\n"
        f"  [h=5.5] NGSolve: tets={spk_ng_fine['tets']:6d} dofs={spk_ng_fine['dofs']:7d} w={spk_ng_fine['maxDeflectionMm']:.4f}mm "
        f"p99.5={spk_ng_fine['p995VmMpa']:.2f}MPa mesh={spk_ng_fine['meshMs']:.0f}ms total={spk_ng_fine['totalMs']:.0f}ms RSS={spk_ng_fine['peakRssMb']:.0f}MB"
    )
    results["cases"]["speaker_enclosure"] = {"standard": {"ngsolve": spk_ng_std, "calculix": spk_cx_std}, "fineNgs": spk_ng_fine}

    # --- Case 5: Fidelio X2HR desk-mount headphone hook ---
    print("\nStep 7: Case 5 - Fidelio X2HR desk-mount headphone hook...")
    fid_step = os.path.join(STEP_DIR, "fidelio_hook.step")
    import netgen.occ as _occ
    _fg = _occ.OCCGeometry(fid_step)
    _fsol = list(_fg.shape.solids)[0]
    _saddle_top_pts = []
    for _ff in _fsol.faces:
        _c = _ff.center
        _bb = _ff.bounding_box
        # Top spline face of the curved cradle: spans x in [4, 56], z_min ~ -30, z_max ~ -14
        if _bb[0].x > 3.5 and _bb[1].x > 50.0 and _bb[0].z > -31.0 and _bb[1].z > -16.0:
            _saddle_top_pts.append([float(_c.x), float(_c.y), float(_c.z)])
    fid_cfg = {
        "step": fid_step, "maxh": 3.5, "E": E_PLA, "nu": NU_PLA,
        "clampRules": [
            {"kind": "plane", "axis": 2, "value": 0.0, "xRange": [-40.0, 0.5]},
            {"kind": "plane", "axis": 2, "value": -28.0, "xRange": [-40.0, 0.5]},
        ],
        "loadRules": [{"kind": "centers", "points": _saddle_top_pts, "tol": 1.0}],
        "force": [0.0, 0.0, -25.0],
    }
    fid_ng = run_ngsolve_case(fid_cfg)
    fid_cx = run_gmsh_ccx_case(fid_cfg)
    print(
        f"  NGSolve: loadArea={fid_ng['loadAreaMm2']:.1f}mm2 tets={fid_ng['tets']:6d} dofs={fid_ng['dofs']:7d} w={fid_ng['maxDeflectionMm']:.4f}mm "
        f"p99.5={fid_ng['p995VmMpa']:.2f}MPa mesh={fid_ng['meshMs']:.0f}ms total={fid_ng['totalMs']:.0f}ms RSS={fid_ng['peakRssMb']:.0f}MB\n"
        f"  CCX:     loadArea={fid_cx['loadAreaMm2']:.1f}mm2 tets={fid_cx['tets']:6d} dofs={fid_cx['dofs']:7d} w={fid_cx['maxDeflectionMm']:.4f}mm "
        f"p99.5={fid_cx['p995VmMpa']:.2f}MPa mesh={fid_cx['meshMs']:.0f}ms total={fid_cx['totalMs']:.0f}ms RSS={fid_cx['peakRssMb']:.0f}MB"
    )
    results["cases"]["fidelio_hook"] = {"ngsolve": fid_ng, "calculix": fid_cx}

    with open(RESULTS_JSON, "w", encoding="utf-8") as f:
        json.dump(results, f, indent=2)
    print(f"\nSaved full benchmark results to {RESULTS_JSON}")


if __name__ == "__main__":
    run_all_benchmarks()

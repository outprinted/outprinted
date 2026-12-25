# Isolated persistent warm Netgen + NGSolve quadratic (P2 10-node curved tet)
# linear-elastic FEA worker (JSON-lines over stdio), running exclusively under
# `.cache/fea/python` so `netgen-occt==7.8.1` never shares an address space with
# build123d's OCCT 8.0.1 (`cadquery-ocp-novtk`).
import base64
import hashlib
import json
import math
import os
import struct
import sys
import time
import traceback
from collections import OrderedDict

import netgen.meshing as ngmeshing
import netgen.occ as occ
import ngsolve as ngs
import numpy as np

# Silence Netgen/NGSolve C++ logging before any geometry or mesh call.
ngs.ngsglobals.msg_level = 0
try:
    ngmeshing.SetMessageImportance(0)
except Exception:
    pass

DEFAULT_MAX_DOFS = int(os.environ.get("FEA_MAX_DOFS", "250000"))
DEFAULT_TIMEOUT_S = float(os.environ.get("FEA_TIMEOUT_S", "60.0"))
MESH_CACHE_LIMIT = 8
FACTOR_CACHE_LIMIT = 8

_MESH_CACHE: OrderedDict = OrderedDict()
_FACTOR_CACHE: OrderedDict = OrderedDict()
_STEP_STAT_CACHE: dict = {}  # (path, mtime_ns, size) -> sha256 hex

# Homogeneous solid assumption notice returned on every solve.
_MODEL_ASSUMPTION = {
    "mode": "homogeneous_solid",
    "validated": False,
    "note": (
        "Homogeneous solid linear-elastic P2 FEA — does not model 3D-printed "
        "walls or infill; unverified against physical break tests."
    ),
}

# Material catalog: isotropic metals and FDM polymers with interlayer limits.
# Elastomers (TPU/TPE/rubber/silicone/flex) are explicitly refused because small-strain
# linear elasticity is physically invalid for large hyperelastic deformation.
_REFUSED_MATERIAL_TOKENS = ("TPU", "TPE", "SILICONE", "RUBBER", "FLEX", "ELASTOMER")

_MATERIALS = {
    "PLA": {
        "id": "PLA",
        "name": "PLA",
        "E_mpa": 3300.0,
        "nu": 0.35,
        "yieldXyMpa": 50.0,
        "yieldZMpa": 26.0,
        "shearZMpa": 18.0,
        "brittle": True,
        "printed": True,
        "creepE": 0.65,
        "creepS": 0.55,
        "notes": "Stiff, relatively brittle FDM polymer; creeps under sustained load.",
    },
    "PETG": {
        "id": "PETG",
        "name": "PETG",
        "E_mpa": 2100.0,
        "nu": 0.38,
        "yieldXyMpa": 42.0,
        "yieldZMpa": 27.0,
        "shearZMpa": 19.0,
        "brittle": False,
        "printed": True,
        "creepE": 0.70,
        "creepS": 0.60,
        "notes": "Ductile FDM polymer with stronger layer adhesion than PLA.",
    },
    "ABS": {
        "id": "ABS",
        "name": "ABS",
        "E_mpa": 2200.0,
        "nu": 0.38,
        "yieldXyMpa": 40.0,
        "yieldZMpa": 22.0,
        "shearZMpa": 16.0,
        "brittle": False,
        "printed": True,
        "creepE": 0.75,
        "creepS": 0.65,
        "notes": "Impact-resistant polymer; lower interlayer tensile strength than PETG.",
    },
    "ASA": {
        "id": "ASA",
        "name": "ASA",
        "E_mpa": 2150.0,
        "nu": 0.38,
        "yieldXyMpa": 42.0,
        "yieldZMpa": 23.0,
        "shearZMpa": 17.0,
        "brittle": False,
        "printed": True,
        "creepE": 0.75,
        "creepS": 0.65,
        "notes": "UV-stable outdoor polymer with ABS-like mechanical properties.",
    },
    "PC-ABS": {
        "id": "PC-ABS",
        "name": "PC-ABS",
        "E_mpa": 2400.0,
        "nu": 0.37,
        "yieldXyMpa": 45.0,
        "yieldZMpa": 27.0,
        "shearZMpa": 19.0,
        "brittle": False,
        "printed": True,
        "creepE": 0.80,
        "creepS": 0.70,
        "notes": "Tough polycarbonate/ABS engineering blend.",
    },
    "PA": {
        "id": "PA",
        "name": "PA (Nylon)",
        "E_mpa": 1700.0,
        "nu": 0.40,
        "yieldXyMpa": 55.0,
        "yieldZMpa": 36.0,
        "shearZMpa": 24.0,
        "brittle": False,
        "printed": True,
        "creepE": 0.60,
        "creepS": 0.60,
        "notes": "Tough, flexible nylon; stiffness drops markedly with moisture absorption.",
    },
    "PC": {
        "id": "PC",
        "name": "PC",
        "E_mpa": 2350.0,
        "nu": 0.37,
        "yieldXyMpa": 58.0,
        "yieldZMpa": 30.0,
        "shearZMpa": 21.0,
        "brittle": False,
        "printed": True,
        "creepE": 0.80,
        "creepS": 0.72,
        "notes": "High-strength polycarbonate; sensitive to notch stress concentrations.",
    },
    "ALUMINUM": {
        "id": "ALUMINUM",
        "name": "6061-T6 Aluminum",
        "E_mpa": 68900.0,
        "nu": 0.33,
        "yieldXyMpa": 240.0,
        "yieldZMpa": None,
        "shearZMpa": None,
        "brittle": False,
        "printed": False,
        "creepE": 1.0,
        "creepS": 1.0,
        "notes": "Isotropic wrought 6061-T6 aluminum alloy.",
    },
    "STEEL": {
        "id": "STEEL",
        "name": "Mild Steel",
        "E_mpa": 200000.0,
        "nu": 0.30,
        "yieldXyMpa": 250.0,
        "yieldZMpa": None,
        "shearZMpa": None,
        "brittle": False,
        "printed": False,
        "creepE": 1.0,
        "creepS": 1.0,
        "notes": "Isotropic structural mild steel.",
    },
}

_MATERIAL_ALIASES = {
    "NYLON": "PA",
    "PA6": "PA",
    "PA12": "PA",
    "ALUMINIUM": "ALUMINUM",
    "6061": "ALUMINUM",
    "6061-T6": "ALUMINUM",
    "AL6061": "ALUMINUM",
    "MILD STEEL": "STEEL",
    "A36": "STEEL",
    "1018": "STEEL",
    "STAINLESS": "STEEL",
    "304": "STEEL",
    "POLYCARBONATE": "PC",
}


class FeaRefusal(Exception):
    """Structured hard refusal for invalid, unsupported, or numerically unsound inputs."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _cache_put(cache: OrderedDict, key, value, limit: int):
    cache[key] = value
    cache.move_to_end(key)
    while len(cache) > limit:
        cache.popitem(last=False)


def _round_vec(v, digits=4):
    return [round(float(x), digits) for x in v]


def _b64_array(arr: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(arr).tobytes()).decode("ascii")


def _file_sha256(path: str) -> str:
    st = os.stat(path)
    skey = (path, st.st_mtime_ns, st.st_size)
    cached = _STEP_STAT_CACHE.get(skey)
    if cached is not None:
        return cached
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1 << 16)
            if not chunk:
                break
            h.update(chunk)
    digest = h.hexdigest()
    if len(_STEP_STAT_CACHE) > 64:
        _STEP_STAT_CACHE.clear()
    _STEP_STAT_CACHE[skey] = digest
    return digest


def resolve_material(material_raw, material_props, print_settings):
    """Resolve material parameters or refuse elastomers / unknown materials."""
    name_in = str(material_raw or "").strip()
    upper = name_in.upper()
    for tok in _REFUSED_MATERIAL_TOKENS:
        if tok in upper:
            raise FeaRefusal(
                "unsupported_material",
                f"Material '{name_in}' is an elastomer; small-strain linear-elastic FEA "
                "cannot accurately model hyperelastic / large-deformation materials.",
            )

    base = None
    if upper in _MATERIALS:
        base = dict(_MATERIALS[upper])
    elif upper in _MATERIAL_ALIASES:
        base = dict(_MATERIALS[_MATERIAL_ALIASES[upper]])
    else:
        # Match filament preset names such as "Bambu PLA Basic" or "Generic PETG HF".
        for key in ("PC-ABS", "PETG", "PLA", "ABS", "ASA", "PA", "PC", "ALUMINUM", "STEEL"):
            if key in upper.replace("_", "-"):
                base = dict(_MATERIALS[key])
                break
        if base is None and "NYLON" in upper:
            base = dict(_MATERIALS["PA"])

    overrides = material_props if isinstance(material_props, dict) else {}
    if base is None:
        if not overrides or "E_mpa" not in overrides or "yieldXyMpa" not in overrides:
            raise FeaRefusal(
                "unsupported_material",
                f"Unsupported material '{name_in}'. Provide a supported material ID "
                f"({', '.join(_MATERIALS.keys())}) or explicit materialProps.",
            )
        base = {
            "id": upper or "CUSTOM",
            "name": str(overrides.get("name") or name_in or "Custom"),
            "E_mpa": float(overrides["E_mpa"]),
            "nu": float(overrides.get("nu", 0.35)),
            "yieldXyMpa": float(overrides["yieldXyMpa"]),
            "yieldZMpa": overrides.get("yieldZMpa"),
            "shearZMpa": overrides.get("shearZMpa"),
            "brittle": bool(overrides.get("brittle", False)),
            "printed": bool(overrides.get("printed", overrides.get("yieldZMpa") is not None)),
            "creepE": 1.0,
            "creepS": 1.0,
            "notes": str(overrides.get("notes") or "Custom user-supplied linear-elastic material."),
        }
    else:
        for k in ("name", "E_mpa", "nu", "yieldXyMpa", "yieldZMpa", "shearZMpa", "brittle", "printed", "notes"):
            if k in overrides and overrides[k] is not None:
                base[k] = overrides[k]

    try:
        E = float(base["E_mpa"])
        nu = float(base["nu"])
        yield_xy = float(base["yieldXyMpa"])
        yield_z = float(base["yieldZMpa"]) if base.get("yieldZMpa") is not None else None
        shear_z = float(base["shearZMpa"]) if base.get("shearZMpa") is not None else None
    except (TypeError, ValueError) as exc:
        raise FeaRefusal("invalid_input", f"Invalid numeric material property: {exc}")

    if not (math.isfinite(E) and E > 0.0):
        raise FeaRefusal("invalid_input", f"Young's modulus E_mpa must be > 0 (got {E}).")
    if not (math.isfinite(nu) and -0.99 < nu < 0.495):
        raise FeaRefusal("invalid_input", f"Poisson's ratio nu must be in (-0.99, 0.495) (got {nu}).")
    if not (math.isfinite(yield_xy) and yield_xy > 0.0):
        raise FeaRefusal("invalid_input", f"yieldXyMpa must be > 0 (got {yield_xy}).")
    if yield_z is not None and not (math.isfinite(yield_z) and yield_z > 0.0):
        raise FeaRefusal("invalid_input", f"yieldZMpa must be > 0 (got {yield_z}).")
    if shear_z is None and yield_z is not None:
        shear_z = round(yield_z * 0.70, 2)
    if shear_z is not None and not (math.isfinite(shear_z) and shear_z > 0.0):
        raise FeaRefusal("invalid_input", f"shearZMpa must be > 0 (got {shear_z}).")

    ps = print_settings if isinstance(print_settings, dict) else {}
    sustained = bool(ps.get("sustained", False))
    warnings = []
    if sustained and base["printed"]:
        creep_e = float(base.get("creepE", 0.70))
        creep_s = float(base.get("creepS", 0.60))
        E *= creep_e
        yield_xy *= creep_s
        if yield_z is not None:
            yield_z *= creep_s
        if shear_z is not None:
            shear_z *= creep_s
        warnings.append(
            f"Sustained-load creep derating applied for {base['name']} "
            f"(E x {creep_e:.2f}, strength x {creep_s:.2f})."
        )

    mat_out = {
        "id": base["id"],
        "name": base["name"],
        "E_mpa": round(E, 4),
        "nu": round(nu, 4),
        "yieldXyMpa": round(yield_xy, 4),
        "yieldZMpa": round(yield_z, 4) if yield_z is not None else None,
        "shearZMpa": round(shear_z, 4) if shear_z is not None else None,
        "limitMpa": round(yield_xy, 4),
        "brittle": bool(base["brittle"]),
        "printed": bool(base["printed"]),
        "sustained": sustained,
        "notes": base["notes"],
    }
    return mat_out, warnings


def _read_meshbin_groups(mesh_path: str, target_body: int):
    """Decode binary meshbin face groups for `faceId` -> geometry lookup."""
    if not mesh_path or not os.path.isfile(mesh_path):
        return {}
    with open(mesh_path, "rb") as f:
        data = f.read()
    if len(data) < 8:
        return {}
    if data[:4] == b"VXOB":
        return _read_vxob_groups(data, target_body)
    try:
        header_len = struct.unpack_from("<I", data, 0)[0]
        if 4 + header_len > len(data):
            return {}
        header = json.loads(data[4 : 4 + header_len].decode("utf-8"))
        counts = header.get("counts") or {}
        n_verts = int(counts.get("vertices", 0))
        n_tris = int(counts.get("triangles", 0))
        n_groups = int(counts.get("groups", 0))
        pos = 4 + header_len

        def uvar():
            nonlocal pos
            x = 0
            shift = 0
            while True:
                b = data[pos]
                pos += 1
                x |= (b & 0x7F) << shift
                if not (b & 0x80):
                    return x
                shift += 7

        def svar():
            u = uvar()
            return -(u + 1) // 2 if (u & 1) else u // 2

        back = [uvar() for _ in range(n_verts)]
        positions = np.empty((n_verts, 3), dtype=np.float64)
        first_at = []
        x = y = z = 0
        for v in range(n_verts):
            if back[v]:
                positions[v] = positions[first_at[len(first_at) - back[v]]]
            else:
                x += svar()
                y += svar()
                z += svar()
                positions[v] = (x / 1000.0, y / 1000.0, z / 1000.0)
                first_at.append(v)

        indices = np.empty(n_tris * 3, dtype=np.int32)
        nxt = 0
        for i in range(n_tris * 3):
            idx = nxt - uvar()
            indices[i] = idx
            if idx == nxt:
                nxt += 1

        groups = []
        start = 0
        body = 0
        for i in range(n_groups):
            cnt = uvar() * 3
            body += svar()
            _flags = uvar()
            groups.append((i, body, start, cnt))
            start += cnt

        surf_map = {}
        for item in header.get("surfaces") or []:
            if isinstance(item, list) and len(item) == 2:
                surf_map[int(item[0])] = item[1]

        out = {}
        for gi, g_body, g_start, g_cnt in groups:
            if g_cnt <= 0:
                continue
            tris = indices[g_start : g_start + g_cnt].reshape(-1, 3)
            p0 = positions[tris[:, 0]]
            p1 = positions[tris[:, 1]]
            p2 = positions[tris[:, 2]]
            cr = np.cross(p1 - p0, p2 - p0)
            w = np.linalg.norm(cr, axis=1)
            twice = float(w.sum())
            area = 0.5 * twice
            if twice > 0.0:
                center = (((p0 + p1 + p2) * w[:, None]).sum(axis=0) / (3.0 * twice)).tolist()
                n_sum = cr.sum(axis=0)
                n_len = float(np.linalg.norm(n_sum))
                normal = (n_sum / n_len).tolist() if n_len > 1e-12 else None
            else:
                center = p0.mean(axis=0).tolist()
                normal = None
            surf = surf_map.get(gi)
            if isinstance(surf, dict) and surf.get("kind") == "plane" and "normal" in surf:
                normal = [float(c) for c in surf["normal"]]
            all_pts = positions[tris.ravel()]
            bbox = all_pts.min(axis=0).tolist() + all_pts.max(axis=0).tolist()
            fid = f"m{gi}@{center[0]:.1f},{center[1]:.1f},{center[2]:.1f}"
            rec = {
                "faceId": fid,
                "groupIndex": gi,
                "body": g_body,
                "center": center,
                "normal": normal,
                "area": area,
                "bbox": bbox,
                "surface": surf,
            }
            if g_body == target_body:
                out[fid] = rec
                out[f"m{gi}"] = rec
        return out
    except Exception:
        return {}


def _read_vxob_groups(data: bytes, target_body: int):
    """Decode binary VXOB `.objects` file face groups for `faceId` lookup."""
    try:
        _ver, head_len = struct.unpack_from("<II", data, 4)
        header = json.loads(data[12 : 12 + head_len].decode("utf-8"))
        objs = header.get("objects") or []
        pos = 12 + head_len
        out = {}
        for idx, obj in enumerate(objs):
            nv = int(obj.get("vertices", 0))
            nt = int(obj.get("count", 0))
            vb_len = nv * 12
            cb_len = nt * 12
            fb_len = nt * 4
            if idx == target_body:
                verts = np.frombuffer(data, dtype=np.float32, count=nv * 3, offset=pos).reshape(-1, 3).astype(np.float64)
                tris = np.frombuffer(data, dtype=np.uint32, count=nt * 3, offset=pos + vb_len).reshape(-1, 3)
                fids = np.frombuffer(data, dtype=np.int32, count=nt, offset=pos + vb_len + cb_len)
                surfs = obj.get("surfaces") or []
                for fid_i in np.unique(fids):
                    if fid_i < 0:
                        continue
                    mask = fids == fid_i
                    t = tris[mask]
                    p0, p1, p2 = verts[t[:, 0]], verts[t[:, 1]], verts[t[:, 2]]
                    cr = np.cross(p1 - p0, p2 - p0)
                    w = np.linalg.norm(cr, axis=1)
                    twice = float(w.sum())
                    area = 0.5 * twice
                    center = (
                        (((p0 + p1 + p2) * w[:, None]).sum(axis=0) / (3.0 * twice)).tolist()
                        if twice > 0
                        else p0.mean(axis=0).tolist()
                    )
                    n_sum = cr.sum(axis=0)
                    n_len = float(np.linalg.norm(n_sum))
                    normal = (n_sum / n_len).tolist() if n_len > 1e-12 else None
                    if fid_i < len(surfs) and isinstance(surfs[fid_i], dict) and surfs[fid_i].get("kind") == "plane":
                        normal = [float(c) for c in surfs[fid_i]["normal"]]
                    pts = verts[t.ravel()]
                    bbox = pts.min(axis=0).tolist() + pts.max(axis=0).tolist()
                    tag = f"m{int(fid_i)}@{center[0]:.1f},{center[1]:.1f},{center[2]:.1f}"
                    rec = {
                        "faceId": tag,
                        "groupIndex": int(fid_i),
                        "body": target_body,
                        "center": center,
                        "normal": normal,
                        "area": area,
                        "bbox": bbox,
                    }
                    out[tag] = rec
                    out[f"m{int(fid_i)}"] = rec
                break
            pos += vb_len + cb_len + fb_len
        return out
    except Exception:
        return {}


def _bbox_of_shape(shape):
    lo, hi = shape.bounding_box
    return [float(lo.x), float(lo.y), float(lo.z), float(hi.x), float(hi.y), float(hi.z)]


def _bbox_diag(bb):
    return math.sqrt((bb[3] - bb[0]) ** 2 + (bb[4] - bb[1]) ** 2 + (bb[5] - bb[2]) ** 2)


def _bbox_dist(a, b):
    return max(abs(x - y) for x, y in zip(a, b))


def load_step_solid(step_file: str, step_solid_index, expected_bbox):
    """Load target solid from STEP via netgen.occ and tag every B-rep face f_0..f_{N-1}."""
    if not step_file or not os.path.isfile(step_file):
        raise FeaRefusal("invalid_input", f"STEP file does not exist: {step_file}")
    try:
        geo = occ.OCCGeometry(step_file)
    except Exception as exc:
        raise FeaRefusal("mesh_failed", f"Netgen failed to read STEP file '{step_file}': {exc}")

    solids = list(geo.shape.solids)
    if not solids:
        raise FeaRefusal("mesh_failed", f"STEP file '{step_file}' contains no solid bodies.")

    chosen_idx = 0
    if expected_bbox is not None and len(expected_bbox) == 6:
        exp_bb = [float(v) for v in expected_bbox]
        exp_diag = max(_bbox_diag(exp_bb), 1.0)
        if step_solid_index is not None and 0 <= int(step_solid_index) < len(solids):
            cand_idx = int(step_solid_index)
            cand_bb = _bbox_of_shape(solids[cand_idx])
            if _bbox_dist(cand_bb, exp_bb) <= max(2.0, 0.05 * exp_diag):
                chosen_idx = cand_idx
            else:
                # Search solids for matching bbox if STEP solid ordering shifted.
                best_idx, best_d = min(
                    ((i, _bbox_dist(_bbox_of_shape(s), exp_bb)) for i, s in enumerate(solids)),
                    key=lambda kv: kv[1],
                )
                if best_d > max(2.0, 0.05 * exp_diag):
                    raise FeaRefusal(
                        "mesh_failed",
                        f"No STEP solid matches expectedBbox (best mismatch {best_d:.2f} mm).",
                    )
                chosen_idx = best_idx
        else:
            best_idx, best_d = min(
                ((i, _bbox_dist(_bbox_of_shape(s), exp_bb)) for i, s in enumerate(solids)),
                key=lambda kv: kv[1],
            )
            if best_d > max(2.0, 0.05 * exp_diag):
                raise FeaRefusal(
                    "mesh_failed",
                    f"No STEP solid matches expectedBbox (best mismatch {best_d:.2f} mm).",
                )
            chosen_idx = best_idx
    elif step_solid_index is not None:
        chosen_idx = int(step_solid_index)
        if not (0 <= chosen_idx < len(solids)):
            raise FeaRefusal(
                "mesh_failed",
                f"stepSolidIndex {chosen_idx} out of range (STEP contains {len(solids)} solids).",
            )

    solid = solids[chosen_idx]
    faces = list(solid.faces)
    if not faces:
        raise FeaRefusal("mesh_failed", f"Selected solid {chosen_idx} has no B-rep faces.")

    face_records = []
    total_area = 0.0
    for i, face in enumerate(faces):
        name = f"f_{i}"
        face.name = name
        area = max(float(face.mass), 0.0)
        total_area += area
        c = face.center
        bb = _bbox_of_shape(face)
        face_records.append(
            {
                "index": i,
                "name": name,
                "face": face,
                "area": area,
                "center": np.array([float(c.x), float(c.y), float(c.z)], dtype=np.float64),
                "bbox": bb,
            }
        )

    bb = _bbox_of_shape(solid)
    diag = _bbox_diag(bb)
    vol = max(float(solid.mass), 1e-6)
    if diag <= 1e-6:
        raise FeaRefusal("mesh_failed", "Selected solid has degenerate bounding box.")

    return {
        "solid": solid,
        "solidIndex": chosen_idx,
        "faces": face_records,
        "bbox": bb,
        "diag": diag,
        "volume": vol,
        "surfaceArea": max(total_area, 1e-6),
    }


def _parse_faceid_center(fid: str):
    if "@" not in fid:
        return None
    try:
        coords = fid.split("@", 1)[1].split(",")
        if len(coords) == 3:
            return np.array([float(coords[0]), float(coords[1]), float(coords[2])], dtype=np.float64)
    except ValueError:
        return None
    return None


def _compute_occ_face_normals(mesh, face_records):
    """Compute area-weighted mean outward normal and planarity metric for each B-rep face."""
    ir1 = ngs.IntegrationRule([(1.0 / 3.0, 1.0 / 3.0)], [0.5])
    mips = mesh.MapToAllElements(ir1, ngs.BND)
    nrms = ngs.specialcf.normal(3)(mips)
    pts = ngs.CF((ngs.x, ngs.y, ngs.z))(mips)
    # Triangle area via cross product of its 3 vertices
    bnd_els = list(mesh.Elements(ngs.BND))
    n_bnd = len(bnd_els)
    el_mats = [el.mat for el in bnd_els]
    el_areas = np.zeros(n_bnd, dtype=np.float64)
    for k, el in enumerate(bnd_els):
        vs = [mesh[v].point for v in el.vertices]
        p0, p1, p2 = np.array(vs[0]), np.array(vs[1]), np.array(vs[2])
        el_areas[k] = 0.5 * float(np.linalg.norm(np.cross(p1 - p0, p2 - p0)))

    by_name = {rec["name"]: rec for rec in face_records}
    n_accum = {rec["name"]: np.zeros(3, dtype=np.float64) for rec in face_records}
    a_accum = {rec["name"]: 0.0 for rec in face_records}
    for k, mat in enumerate(el_mats):
        if mat in n_accum:
            n_accum[mat] += nrms[k] * el_areas[k]
            a_accum[mat] += el_areas[k]

    for name, rec in by_name.items():
        nv = n_accum[name]
        nlen = float(np.linalg.norm(nv))
        atot = a_accum[name]
        if nlen > 1e-12:
            rec["normal"] = nv / nlen
            rec["normalCoherence"] = min(1.0, nlen / max(atot, 1e-12))
        else:
            rec["normal"] = None
            rec["normalCoherence"] = 0.0
        rec["meshArea"] = atot

    return {
        "bndEls": bnd_els,
        "elMats": el_mats,
        "elCenters": pts,
        "elNormals": nrms,
        "elAreas": el_areas,
    }


def _collect_refinement_hints(clamps, forces, diag: float):
    """Collect local (x, y, z, h) refinement hints for small circular patch loads/clamps."""
    hints = []
    for item in list(clamps) + list(forces):
        radius = item.get("radius")
        pts = []
        regions = item.get("regions") or []
        if not item.get("faceIds") and not regions and item.get("point") is not None:
            pts.append((item["point"], radius))
        for reg in regions:
            if isinstance(reg, dict) and reg.get("kind") in ("point", "contact") and reg.get("center") is not None:
                pts.append((reg["center"], reg.get("radius") if reg.get("radius") is not None else radius))
        for p, r_raw in pts:
            if r_raw is not None and float(r_raw) > 0.0 and len(p) == 3:
                r = float(r_raw)
                hints.append((float(p[0]), float(p[1]), float(p[2]), max(diag * 0.008, min(r * 0.45, diag * 0.06))))
    return hints


def _select_maxh(solid_info, quality: str, maxh_override=None):
    diag = solid_info["diag"]
    t_eff = 2.0 * solid_info["volume"] / solid_info["surfaceArea"]
    if maxh_override is not None and float(maxh_override) > 0.0:
        return float(maxh_override), 2.0, 0.4
    if quality == "fast":
        h = max(min(diag / 14.0, diag / 6.0), min(max(t_eff * 0.95, 0.8), diag / 8.0))
        return h, 1.5, 0.5
    if quality == "fine":
        h = max(min(diag / 34.0, diag / 16.0), min(max(t_eff * 0.45, 0.45), diag / 20.0))
        return h, 2.5, 0.3
    # standard
    h = max(min(diag / 22.0, diag / 10.0), min(max(t_eff * 0.65, 0.65), diag / 12.0))
    return h, 2.0, 0.4


def _build_connected_components(mesh):
    """Return per-vertex component IDs for the tetrahedral volume mesh via union-find."""
    nv = mesh.nv
    parent = list(range(nv))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for el in mesh.Elements(ngs.VOL):
        vs = [v.nr for v in el.vertices]
        v0 = vs[0]
        for vi in vs[1:]:
            union(v0, vi)

    comp_map = {}
    comp_of_vert = np.empty(nv, dtype=np.int32)
    for i in range(nv):
        r = find(i)
        if r not in comp_map:
            comp_map[r] = len(comp_map)
        comp_of_vert[i] = comp_map[r]
    return comp_of_vert, len(comp_map)


def _extract_curved_surface_mesh(mesh):
    """Build 4x-subdivided curved P2 surface display mesh welded within each B-rep face."""
    # 6 P2 points on reference triangle: corners (0,1,2) and edge midpoints (3,4,5)
    ir_p2tri = ngs.IntegrationRule(
        [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (0.5, 0.0), (0.5, 0.5), (0.0, 0.5)],
        [1.0] * 6,
    )
    mips_bnd = mesh.MapToAllElements(ir_p2tri, ngs.BND)
    coords_cf = ngs.CF((ngs.x, ngs.y, ngs.z))
    nrm_cf = ngs.specialcf.normal(3)
    raw_pts = coords_cf(mips_bnd)  # (6 * n_bnd, 3)
    raw_nrm = nrm_cf(mips_bnd)  # (6 * n_bnd, 3)

    bnd_els = list(mesh.Elements(ngs.BND))
    n_bnd = len(bnd_els)
    if n_bnd == 0:
        raise FeaRefusal("mesh_failed", "Generated tetrahedral mesh has zero boundary triangles.")

    # Map each boundary mat name to an integer face tag so crease normals stay sharp across faces.
    mat_to_id = {}
    face_ids = np.empty(n_bnd, dtype=np.int32)
    for k, el in enumerate(bnd_els):
        m = el.mat
        if m not in mat_to_id:
            mat_to_id[m] = len(mat_to_id)
        face_ids[k] = mat_to_id[m]

    # Weld vertices sharing (face_id, quantized xyz) to reduce display payload ~4x while keeping sharp creases.
    face_ids_rep = np.repeat(face_ids, 6)
    q_xyz = np.round(raw_pts * 1e4).astype(np.int64)
    keys = np.column_stack([face_ids_rep.astype(np.int64), q_xyz])
    _, uniq_idx, inv = np.unique(keys, axis=0, return_index=True, return_inverse=True)

    n_vert = len(uniq_idx)
    positions = raw_pts[uniq_idx].astype(np.float32)

    # Smooth area/occurrence-averaged outward normals within each B-rep face.
    nrm_sum = np.zeros((n_vert, 3), dtype=np.float64)
    np.add.at(nrm_sum, inv, raw_nrm)
    nrm_len = np.linalg.norm(nrm_sum, axis=1, keepdims=True)
    normals = (nrm_sum / np.maximum(nrm_len, 1e-12)).astype(np.float32)

    # Subdivide each curved P2 triangle into 4 outward-facing sub-triangles.
    inv6 = inv.reshape(n_bnd, 6)
    pts6 = raw_pts.reshape(n_bnd, 6, 3)
    nrm6 = raw_nrm.reshape(n_bnd, 6, 3)
    cr = np.cross(pts6[:, 3] - pts6[:, 0], pts6[:, 5] - pts6[:, 0])
    flip = np.einsum("ij,ij->i", cr, nrm6[:, 0]) < 0.0

    # Local sub-tri index patterns: (0,3,5), (3,1,4), (5,4,2), (3,4,5)
    t0 = np.stack([inv6[:, 0], inv6[:, 3], inv6[:, 5]], axis=1)
    t1 = np.stack([inv6[:, 3], inv6[:, 1], inv6[:, 4]], axis=1)
    t2 = np.stack([inv6[:, 5], inv6[:, 4], inv6[:, 2]], axis=1)
    t3 = np.stack([inv6[:, 3], inv6[:, 4], inv6[:, 5]], axis=1)
    all_tris = np.stack([t0, t1, t2, t3], axis=1)  # (n_bnd, 4, 3)
    if np.any(flip):
        all_tris[flip] = all_tris[flip][:, :, [0, 2, 1]]
    indices = all_tris.reshape(-1, 3).astype(np.uint32)

    return {
        "mipsBnd": mips_bnd,
        "uniqIdx": uniq_idx,
        "positions": positions,
        "normals": normals,
        "indices": indices,
        "vertexCount": int(n_vert),
        "triangleCount": int(len(indices)),
    }


def _extract_volume_gauss_points(mesh):
    """Precompute exact 4-point Keast order-2 interior Gauss points & volume weights per tet."""
    ir_tet = ngs.IntegrationRule(ngs.ET.TET, order=2)
    mips_vol = mesh.MapToAllElements(ir_tet, ngs.VOL)
    coords_cf = ngs.CF((ngs.x, ngs.y, ngs.z))
    gp_coords = coords_cf(mips_vol).astype(np.float64)
    jac_cf = ngs.specialcf.JacobianMatrix(3)
    J = jac_cf(mips_vol).reshape(-1, 3, 3)
    det_j = np.abs(np.linalg.det(J))
    w_ref = np.array([p.weight for p in ir_tet], dtype=np.float64)
    n_tet = mesh.ne
    gp_weights = det_j * np.tile(w_ref, n_tet)

    # Characteristic element size h_e = (6 * sqrt(2) * V_e)^(1/3) (regular tet edge length).
    tet_vols = gp_weights.reshape(n_tet, len(ir_tet)).sum(axis=1)
    tet_h = np.cbrt(np.maximum(tet_vols, 1e-18) * (6.0 * math.sqrt(2.0)))
    gp_element_h = float(np.median(tet_h)) if len(tet_h) > 0 else 1.0

    return {
        "mipsVol": mips_vol,
        "gpCoords": gp_coords,
        "gpWeights": gp_weights,
        "gpCount": int(len(gp_coords)),
        "gpElementH": gp_element_h,
    }


def build_or_get_mesh(step_file, solid_index, expected_bbox, quality, hints, max_dofs, maxh_override=None):
    """Load STEP solid, mesh with curved P2 tetrahedra, and cache mesh & quadrature data."""
    t0 = time.perf_counter()
    step_hash = _file_sha256(step_file)
    hints_key = tuple((round(x, 2), round(y, 2), round(z, 2), round(h, 3)) for x, y, z, h in sorted(hints))
    exp_key = tuple(round(float(v), 2) for v in expected_bbox) if expected_bbox is not None else None
    mesh_key = (step_hash, solid_index, exp_key, quality, round(float(maxh_override), 4) if maxh_override else None, hints_key)

    cached = _MESH_CACHE.get(mesh_key)
    if cached is not None:
        _MESH_CACHE.move_to_end(mesh_key)
        if cached["ndof"] > max_dofs:
            raise FeaRefusal(
                "solver_limit",
                f"Mesh requires {cached['ndof']} DOFs, exceeding the {max_dofs} DOF cap.",
            )
        return cached, mesh_key, True, 0.0

    solid_info = load_step_solid(step_file, solid_index, expected_bbox)
    maxh, curv_safety, grading = _select_maxh(solid_info, quality, maxh_override=maxh_override)
    geo = occ.OCCGeometry(solid_info["solid"])
    mp = ngmeshing.MeshingParameters(maxh=maxh, grading=grading, curvaturesafety=curv_safety)
    for hx, hy, hz, hh in hints:
        mp.RestrictH(hx, hy, hz, hh)

    try:
        ngm = geo.GenerateMesh(mp=mp)
    except Exception as exc:
        raise FeaRefusal("mesh_failed", f"Netgen volume meshing failed: {exc}")

    mesh = ngs.Mesh(ngm)
    if mesh.ne == 0 or mesh.nv == 0:
        raise FeaRefusal("mesh_failed", "Netgen generated an empty tetrahedral mesh.")

    # Curve boundary and adjacent volume elements to true quadratic P2 geometry.
    mesh.Curve(2)

    # Check DOF budget BEFORE assembling stiffness matrices so we never OOM.
    ndof = 3 * (mesh.nv + mesh.nedge)
    if ndof > max_dofs:
        raise FeaRefusal(
            "solver_limit",
            f"Mesh requires {ndof} DOFs ({mesh.ne} P2 tets), exceeding the {max_dofs} DOF cap.",
        )

    bnd_meta = _compute_occ_face_normals(mesh, solid_info["faces"])
    vol_meta = _extract_volume_gauss_points(mesh)
    surf_meta = _extract_curved_surface_mesh(mesh)
    comp_of_vert, n_components = _build_connected_components(mesh)
    vert_coords = np.array([mesh[v].point for v in mesh.vertices], dtype=np.float64)

    mesh_ms = (time.perf_counter() - t0) * 1000.0
    entry = {
        "solidInfo": solid_info,
        "mesh": mesh,
        "ndof": int(ndof),
        "tets": int(mesh.ne),
        "nodes": int(mesh.nv + mesh.nedge),
        "hMm": float(vol_meta["gpElementH"]),
        "maxh": float(maxh),
        "diagMm": float(solid_info["diag"]),
        "bndMeta": bnd_meta,
        "volMeta": vol_meta,
        "surfMeta": surf_meta,
        "compOfVert": comp_of_vert,
        "nComponents": int(n_components),
        "vertCoords": vert_coords,
    }
    _cache_put(_MESH_CACHE, mesh_key, entry, MESH_CACHE_LIMIT)
    return entry, mesh_key, False, mesh_ms


def _match_single_face_target(faces, diag, center, normal=None, area=None, bbox=None):
    """Find best matching OCC B-rep face for a target face centroid/normal/area."""
    c_vec = np.asarray(center, dtype=np.float64)
    n_vec = None
    if normal is not None and len(normal) == 3:
        n_arr = np.asarray(normal, dtype=np.float64)
        nl = float(np.linalg.norm(n_arr))
        if nl > 1e-9:
            n_vec = n_arr / nl

    vtx = occ.Vertex((float(c_vec[0]), float(c_vec[1]), float(c_vec[2])))
    dist_tol = max(1.5, 0.03 * diag)
    best_rec = None
    best_score = float("inf")

    for rec in faces:
        # Exact B-rep distance from target point to face.
        d_surf = float(rec["face"].Distance(vtx))
        if d_surf > dist_tol:
            continue
        if n_vec is not None and rec["normal"] is not None and rec["normalCoherence"] > 0.85:
            if float(np.dot(rec["normal"], n_vec)) < 0.55:
                continue
        d_center = float(np.linalg.norm(rec["center"] - c_vec))
        area_pen = 0.0
        if area is not None and float(area) > 0.0:
            a_t = float(area)
            area_pen = abs(rec["area"] - a_t) / max(rec["area"], a_t, 1e-6)
        n_pen = 0.0
        if n_vec is not None and rec["normal"] is not None:
            n_pen = max(0.0, 1.0 - float(np.dot(rec["normal"], n_vec))) * 0.5
        score = (d_surf / max(diag, 1.0)) * 4.0 + (d_center / max(diag, 1.0)) + area_pen * 0.8 + n_pen
        if score < best_score:
            best_score = score
            best_rec = rec

    return best_rec


def _match_point_patch(faces, bnd_meta, diag, point, normal=None, radius=None):
    """Match a point (+ optional normal, radius) to OCC B-rep face(s) and optional patch spec."""
    p_vec = np.asarray(point, dtype=np.float64)
    n_vec = None
    if normal is not None and len(normal) == 3:
        n_arr = np.asarray(normal, dtype=np.float64)
        nl = float(np.linalg.norm(n_arr))
        if nl > 1e-9:
            n_vec = n_arr / nl

    r_val = float(radius) if (radius is not None and float(radius) > 0.0) else None
    vtx = occ.Vertex((float(p_vec[0]), float(p_vec[1]), float(p_vec[2])))
    # Point must actually touch or lie close to the solid surface (refuse points in empty space).
    surf_tol = max(1.5, 0.02 * diag)
    reach_tol = max(surf_tol, r_val) if r_val is not None else surf_tol

    # First check that the point itself is near the solid surface at all.
    min_d = min(float(rec["face"].Distance(vtx)) for rec in faces)
    if min_d > surf_tol:
        return [], None

    matched = []
    el_centers = bnd_meta["elCenters"]
    el_normals = bnd_meta["elNormals"]
    el_mats = bnd_meta["elMats"]

    for rec in faces:
        d = float(rec["face"].Distance(vtx))
        if d > reach_tol:
            continue
        if n_vec is not None:
            if rec["normal"] is not None and rec["normalCoherence"] > 0.85:
                if float(np.dot(rec["normal"], n_vec)) < 0.5:
                    continue
            else:
                # Curved face: verify at least one nearby boundary triangle agrees with normal.
                idxs = [k for k, m in enumerate(el_mats) if m == rec["name"]]
                if idxs:
                    sub_pts = el_centers[idxs]
                    sub_nrm = el_normals[idxs]
                    dists = np.linalg.norm(sub_pts - p_vec[None, :], axis=1)
                    near = dists <= max(reach_tol * 1.5, float(dists.min()) + diag * 0.03)
                    if not np.any((sub_nrm[near] @ n_vec) > 0.35):
                        continue
        matched.append(rec)

    if not matched:
        return [], None

    # If no radius was provided, pick only the single closest face (within small tie tolerance).
    if r_val is None:
        dists = [(float(rec["face"].Distance(vtx)), rec) for rec in matched]
        best_d = min(d for d, _ in dists)
        matched = [rec for d, rec in dists if d <= best_d + 1e-3]
        return matched, None

    # Determine whether this is a localized circular patch smaller than the matched face(s).
    total_face_area = sum(rec["area"] for rec in matched)
    disk_area = math.pi * r_val * r_val
    if total_face_area > 1.6 * disk_area:
        return matched, {"point": p_vec, "normal": n_vec, "radius": r_val}
    return matched, None


def resolve_bc_target(item, mesh_entry, mesh_face_lookup, is_clamp: bool):
    """Resolve a clamp or force spec to matched OCC B-rep face names and optional localized patches."""
    faces = mesh_entry["solidInfo"]["faces"]
    diag = mesh_entry["diagMm"]
    bnd_meta = mesh_entry["bndMeta"]
    by_name = {rec["name"]: rec for rec in faces}

    full_faces = set()
    patches = []

    # 1. faceIds (explicit OCC names "f_0" or viewport IDs "m3@x,y,z")
    for fid in item.get("faceIds") or []:
        fid_s = str(fid).strip()
        if fid_s in by_name:
            full_faces.add(fid_s)
            continue
        meta = mesh_face_lookup.get(fid_s)
        if meta is None and "@" in fid_s:
            meta = mesh_face_lookup.get(fid_s.split("@", 1)[0])
        if meta is not None:
            rec = _match_single_face_target(
                faces, diag, meta["center"], normal=meta.get("normal"), area=meta.get("area"), bbox=meta.get("bbox")
            )
            if rec is not None:
                full_faces.add(rec["name"])
            continue
        parsed_c = _parse_faceid_center(fid_s)
        if parsed_c is not None:
            rec = _match_single_face_target(faces, diag, parsed_c, normal=item.get("normal"))
            if rec is not None:
                full_faces.add(rec["name"])

    # 2. Structured regions (kind: "face" | "point" | "contact")
    item_radius = item.get("radius")
    for reg in item.get("regions") or []:
        if not isinstance(reg, dict):
            continue
        kind = reg.get("kind", "face")
        center = reg.get("center")
        if center is None or len(center) != 3:
            continue
        if kind == "face":
            rec = _match_single_face_target(
                faces, diag, center, normal=reg.get("normal"), area=reg.get("area"), bbox=reg.get("bbox")
            )
            if rec is not None:
                full_faces.add(rec["name"])
        else:
            r_eff = reg.get("radius") if reg.get("radius") is not None else item_radius
            recs, patch = _match_point_patch(
                faces, bnd_meta, diag, center, normal=reg.get("normal") or item.get("normal"), radius=r_eff
            )
            if patch is not None:
                patches.append({"faces": [r["name"] for r in recs], **patch})
            else:
                for r in recs:
                    full_faces.add(r["name"])

    # 3. Direct point (+ optional normal, radius) when neither faceIds nor regions matched
    if not full_faces and not patches and item.get("point") is not None and len(item["point"]) == 3:
        recs, patch = _match_point_patch(
            faces, bnd_meta, diag, item["point"], normal=item.get("normal"), radius=item_radius
        )
        if patch is not None:
            patches.append({"faces": [r["name"] for r in recs], **patch})
        else:
            for r in recs:
                full_faces.add(r["name"])

    all_face_names = sorted(full_faces | {fn for p in patches for fn in p["faces"]})
    if not all_face_names:
        code = "unmatched_clamp" if is_clamp else "unmatched_load"
        kind_s = "Clamp" if is_clamp else "Force"
        raise FeaRefusal(
            code,
            f"{kind_s} '{item.get('label') or item.get('id')}' matched 0 B-rep faces on the target solid.",
        )

    return {
        "fullFaces": sorted(full_faces),
        "patches": patches,
        "allFaces": all_face_names,
    }


def _parse_clamp_axes(axes_raw):
    if axes_raw is None:
        return (0, 1, 2)
    mapping = {"x": 0, "y": 1, "z": 2, 0: 0, 1: 1, 2: 2}
    out = []
    for a in axes_raw:
        key = a.lower() if isinstance(a, str) else a
        if key not in mapping:
            raise FeaRefusal("invalid_input", f"Invalid clamp axis '{a}'; expected x, y, or z.")
        if mapping[key] not in out:
            out.append(mapping[key])
    if not out:
        raise FeaRefusal("invalid_input", "Clamp axes list cannot be empty.")
    return tuple(sorted(out))


def build_clamps_and_check_constraints(clamps, mesh_entry, mesh_face_lookup):
    """Apply clamps to VectorH1 FreeDofs and strictly verify 6-DOF rigid-body rank per component."""
    if not clamps:
        raise FeaRefusal("underconstrained", "At least one clamp is required to constrain rigid-body motion.")

    mesh = mesh_entry["mesh"]
    bnd_meta = mesh_entry["bndMeta"]
    fes = ngs.VectorH1(mesh, order=2)
    free = ngs.BitArray(fes.FreeDofs())
    free[:] = True

    bnd_els = bnd_meta["bndEls"]
    el_mats = bnd_meta["elMats"]
    el_areas = bnd_meta["elAreas"]
    el_centers = bnd_meta["elCenters"]
    el_normals = bnd_meta["elNormals"]

    # Map vertex index -> coords for fast patch tests.
    vert_coords = mesh_entry["vertCoords"]

    clamp_summaries = []
    for cl in clamps:
        target = resolve_bc_target(cl, mesh_entry, mesh_face_lookup, is_clamp=True)
        axes = _parse_clamp_axes(cl.get("axes"))
        full_set = set(target["fullFaces"])
        patches = target["patches"]

        matched_dofs_set = set()
        matched_faces_set = set()
        matched_area = 0.0

        for k, el in enumerate(bnd_els):
            mat = el_mats[k]
            if mat in full_set:
                matched_faces_set.add(mat)
                matched_area += float(el_areas[k])
                for v in el.vertices:
                    vdofs = fes.GetDofNrs(v)
                    for ax in axes:
                        free[vdofs[ax]] = False
                        matched_dofs_set.add(vdofs[ax])
                for e in el.edges:
                    edofs = fes.GetDofNrs(e)
                    for ax in axes:
                        free[edofs[ax]] = False
                        matched_dofs_set.add(edofs[ax])
                continue

            for patch in patches:
                if mat not in patch["faces"]:
                    continue
                if patch["normal"] is not None and float(np.dot(el_normals[k], patch["normal"])) < 0.35:
                    continue
                p0 = patch["point"]
                r = patch["radius"]
                v_nrs = [v.nr for v in el.vertices]
                v_dists = np.linalg.norm(vert_coords[v_nrs] - p0[None, :], axis=1)
                c_dist = float(np.linalg.norm(el_centers[k] - p0))
                if not (np.any(v_dists <= r) or c_dist <= r):
                    continue
                matched_faces_set.add(mat)
                # Area fraction inside circular patch (approximate smoothly by vertex/center count)
                in_frac = (int(np.sum(v_dists <= r)) + (1 if c_dist <= r else 0)) / 4.0
                matched_area += float(el_areas[k]) * max(in_frac, 0.25)
                for idx_v, v in enumerate(el.vertices):
                    if v_dists[idx_v] <= r or c_dist <= r:
                        vdofs = fes.GetDofNrs(v)
                        for ax in axes:
                            free[vdofs[ax]] = False
                            matched_dofs_set.add(vdofs[ax])
                for e in el.edges:
                    e_vs = [mesh[ev].point for ev in mesh[e].vertices]
                    mid = 0.5 * (np.asarray(e_vs[0]) + np.asarray(e_vs[1]))
                    if float(np.linalg.norm(mid - p0)) <= r or c_dist <= r:
                        edofs = fes.GetDofNrs(e)
                        for ax in axes:
                            free[edofs[ax]] = False
                            matched_dofs_set.add(edofs[ax])

        if not matched_dofs_set or matched_area <= 1e-9:
            raise FeaRefusal(
                "unmatched_clamp",
                f"Clamp '{cl.get('label') or cl.get('id')}' matched 0 constrained DOFs or 0 area.",
            )

        clamp_summaries.append(
            {
                "id": str(cl.get("id", "")),
                "label": str(cl.get("label", "")),
                "matchedFaces": len(matched_faces_set),
                "matchedAreaMm2": round(matched_area, 3),
                "matchedDofs": len(matched_dofs_set),
            }
        )

    # Exact 6-DOF rigid-body rank check per connected mesh component.
    comp_of_vert = mesh_entry["compOfVert"]
    n_comp = mesh_entry["nComponents"]
    diag = max(mesh_entry["diagMm"], 1.0)
    free_np = np.array([bool(free[i]) for i in range(fes.ndof)], dtype=bool)
    n_scalar = fes.ndof // 3

    for comp_id in range(n_comp):
        comp_verts = np.where(comp_of_vert == comp_id)[0]
        if len(comp_verts) == 0:
            continue
        p_mean = vert_coords[comp_verts].mean(axis=0)
        rows = []
        for vn in comp_verts:
            # Vertex scalar DOF index equals vn in VectorH1(order=2) (verify via GetDofNrs).
            vdofs = fes.GetDofNrs(ngs.NodeId(ngs.VERTEX, int(vn)))
            rx, ry, rz = (vert_coords[vn] - p_mean) / diag
            if not free_np[vdofs[0]]:
                rows.append((1.0, 0.0, 0.0, 0.0, rz, -ry))
            if not free_np[vdofs[1]]:
                rows.append((0.0, 1.0, 0.0, -rz, 0.0, rx))
            if not free_np[vdofs[2]]:
                rows.append((0.0, 0.0, 1.0, ry, -rx, 0.0))

        if len(rows) < 6:
            raise FeaRefusal(
                "underconstrained",
                f"Component {comp_id} has only {len(rows)} constrained vertex DOFs "
                "(minimum 6 independent constraints required to prevent rigid-body motion).",
            )
        M = np.asarray(rows, dtype=np.float64)
        G = M.T @ M
        eigs = np.linalg.eigvalsh(G)
        s_min = math.sqrt(max(float(eigs[0]), 0.0))
        s_max = math.sqrt(max(float(eigs[-1]), 0.0))
        if s_max <= 1e-12 or (s_min / s_max) < 1e-5:
            raise FeaRefusal(
                "underconstrained",
                "Clamps do not eliminate all 6 rigid-body translation/rotation modes "
                f"(rigid-body constraint condition ratio {s_min / max(s_max, 1e-12):.2e}; "
                "clamped vertices are collinear, co-located, or missing a constraint axis).",
            )

    # Hash constrained DOF bitmask for factorization cache key.
    clamp_sig = hashlib.sha256(np.packbits(free_np).tobytes()).hexdigest()[:16]
    return fes, free, free_np, clamp_sig, clamp_summaries


def assemble_force_rhs(forces, fes, mesh_entry, mesh_face_lookup):
    """Assemble consistent P2 surface traction LinearForms for each force and verify exact area."""
    if not forces:
        raise FeaRefusal("invalid_input", "At least one force is required.")

    mesh = mesh_entry["mesh"]
    v = fes.TestFunction()
    x, y, z = ngs.x, ngs.y, ngs.z
    n_cf = ngs.specialcf.normal(3)

    # Rigid-body basis vectors for checking exact integrated force vector.
    gf_rb = ngs.GridFunction(fes)
    trans_vecs = []
    for axis in range(3):
        gf_rb.Set(ngs.CF(tuple(1.0 if j == axis else 0.0 for j in range(3))))
        vec_copy = gf_rb.vec.CreateVector()
        vec_copy.data = gf_rb.vec
        trans_vecs.append(vec_copy)

    force_vecs = []
    force_summaries = []
    total_applied_vec = np.zeros(3, dtype=np.float64)

    for fc in forces:
        target = resolve_bc_target(fc, mesh_entry, mesh_face_lookup, is_clamp=False)
        pressure = fc.get("pressureMpa")
        vec_raw = fc.get("vector")

        use_pressure = pressure is not None and abs(float(pressure)) > 0.0
        if not use_pressure:
            if vec_raw is None or len(vec_raw) != 3:
                raise FeaRefusal(
                    "invalid_input",
                    f"Force '{fc.get('label') or fc.get('id')}' requires a 3-component vector [fx, fy, fz].",
                )
            f_vec = np.array([float(c) for c in vec_raw], dtype=np.float64)
            if not np.all(np.isfinite(f_vec)):
                raise FeaRefusal("invalid_input", "Force vector contains non-finite values.")
            f_mag = float(np.linalg.norm(f_vec))
            if f_mag <= 1e-12:
                raise FeaRefusal(
                    "invalid_input",
                    f"Force '{fc.get('label') or fc.get('id')}' has zero magnitude.",
                )
        else:
            p_val = float(pressure)
            if not math.isfinite(p_val):
                raise FeaRefusal("invalid_input", "pressureMpa must be finite.")
            f_vec = None
            f_mag = 0.0

        # Build indicator CoefficientFunction over each matched full face and patch.
        full_faces = target["fullFaces"]
        patches = target["patches"]

        # Measure exact integrated area with the same quadrature order as LinearForm (order=5 for patches, 4 for full).
        area_total = 0.0
        patch_terms = []
        if full_faces:
            bnd_full = "|".join(full_faces)
            a_full = float(ngs.Integrate(ngs.CF(1.0), mesh, ngs.BND, definedon=mesh.Boundaries(bnd_full), order=4))
            if a_full > 0.0:
                area_total += a_full
                patch_terms.append((bnd_full, ngs.CF(1.0), 4))

        for patch in patches:
            p_faces = [fn for fn in patch["faces"] if fn not in full_faces]
            if not p_faces:
                continue
            bnd_p = "|".join(p_faces)
            px, py, pz = patch["point"]
            r = patch["radius"]
            ind = ngs.IfPos(r * r - ((x - px) ** 2 + (y - py) ** 2 + (z - pz) ** 2), 1.0, 0.0)
            if patch["normal"] is not None:
                nx, ny, nz = patch["normal"]
                ndot = n_cf[0] * nx + n_cf[1] * ny + n_cf[2] * nz
                ind = ind * ngs.IfPos(ndot - 0.35, 1.0, 0.0)
            a_p = float(ngs.Integrate(ind, mesh, ngs.BND, definedon=mesh.Boundaries(bnd_p), order=6))
            if a_p > 0.0:
                area_total += a_p
                patch_terms.append((bnd_p, ind, 6))

        if area_total <= 1e-9 or not patch_terms:
            raise FeaRefusal(
                "unmatched_load",
                f"Force '{fc.get('label') or fc.get('id')}' integrated to 0 mm^2 on matched B-rep faces.",
            )

        lf = ngs.LinearForm(fes)
        if use_pressure:
            # Positive pressureMpa pushes inward (-n).
            t_cf = (-p_val) * n_cf
            for bnd_s, ind_cf, q_ord in patch_terms:
                lf += ngs.InnerProduct(t_cf * ind_cf, v) * ngs.ds(definedon=mesh.Boundaries(bnd_s), bonus_intorder=max(0, q_ord - 2))
            lf.Assemble()
            f_int = np.array([ngs.InnerProduct(lf.vec, tv) for tv in trans_vecs], dtype=np.float64)
            f_mag = float(abs(p_val) * area_total)
            total_applied_vec += f_int
        else:
            t_vec = f_vec / area_total
            t_cf = ngs.CF((float(t_vec[0]), float(t_vec[1]), float(t_vec[2])))
            for bnd_s, ind_cf, q_ord in patch_terms:
                lf += ngs.InnerProduct(t_cf * ind_cf, v) * ngs.ds(definedon=mesh.Boundaries(bnd_s), bonus_intorder=max(0, q_ord - 2))
            lf.Assemble()
            # Verify discrete integrated load matches target F_vec; normalize tiny patch-quadrature drift if needed.
            f_int = np.array([ngs.InnerProduct(lf.vec, tv) for tv in trans_vecs], dtype=np.float64)
            f_int_mag = float(np.linalg.norm(f_int))
            if f_int_mag <= 1e-12:
                raise FeaRefusal(
                    "unmatched_load",
                    f"Force '{fc.get('label') or fc.get('id')}' produced zero discrete traction integral.",
                )
            if abs(f_int_mag - f_mag) / f_mag > 1e-6:
                lf.vec.data *= f_mag / f_int_mag
                f_int = f_int * (f_mag / f_int_mag)
            total_applied_vec += f_int

        force_vecs.append(lf.vec)
        force_summaries.append(
            {
                "id": str(fc.get("id", "")),
                "label": str(fc.get("label", "")),
                "matchedFaces": len(target["allFaces"]),
                "matchedAreaMm2": round(area_total, 3),
                "magnitudeN": round(f_mag, 4),
            }
        )

    return force_vecs, force_summaries, total_applied_vec


def _get_or_factor_stiffness(mesh_key, mesh_entry, fes, free, free_np, clamp_sig, E: float, nu: float):
    """Assemble and factor isotropic homogeneous linear-elastic stiffness matrix (cached)."""
    fkey = (mesh_key, round(E, 6), round(nu, 6), clamp_sig)
    cached = _FACTOR_CACHE.get(fkey)
    if cached is not None:
        _FACTOR_CACHE.move_to_end(fkey)
        return cached, True, 0.0, 0.0

    t_a0 = time.perf_counter()
    u, v = fes.TrialFunction(), fes.TestFunction()
    mu = E / (2.0 * (1.0 + nu))
    lam = E * nu / ((1.0 + nu) * (1.0 - 2.0 * nu))
    eps_u = 0.5 * (ngs.Grad(u) + ngs.Grad(u).trans)
    eps_v = 0.5 * (ngs.Grad(v) + ngs.Grad(v).trans)
    a = ngs.BilinearForm(fes, symmetric=True)
    a += (2.0 * mu * ngs.InnerProduct(eps_u, eps_v) + lam * ngs.div(u) * ngs.div(v)) * ngs.dx
    a.Assemble()
    assemble_ms = (time.perf_counter() - t_a0) * 1000.0

    t_f0 = time.perf_counter()
    try:
        inv = a.mat.Inverse(free, inverse="sparsecholesky")
    except Exception as exc:
        raise FeaRefusal("underconstrained", f"Sparse Cholesky factorization failed (singular stiffness matrix): {exc}")
    factor_ms = (time.perf_counter() - t_f0) * 1000.0

    # Precompute 6 rigid-body basis vectors in fes for exact virtual-work reaction equilibrium.
    gf_rb = ngs.GridFunction(fes)
    x, y, z = ngs.x, ngs.y, ngs.z
    rb_cfs = [
        ngs.CF((1.0, 0.0, 0.0)),
        ngs.CF((0.0, 1.0, 0.0)),
        ngs.CF((0.0, 0.0, 1.0)),
        ngs.CF((0.0, -z, y)),
        ngs.CF((z, 0.0, -x)),
        ngs.CF((-y, x, 0.0)),
    ]
    rb_vecs = []
    for cf in rb_cfs:
        gf_rb.Set(cf)
        vc = gf_rb.vec.CreateVector()
        vc.data = gf_rb.vec
        rb_vecs.append(vc)

    entry = {
        "fes": fes,
        "free": free,
        "freeNp": free_np,
        "aMat": a.mat,
        "inv": inv,
        "mu": mu,
        "lam": lam,
        "rbVecs": rb_vecs,
    }
    _cache_put(_FACTOR_CACHE, fkey, entry, FACTOR_CACHE_LIMIT)
    return entry, False, assemble_ms, factor_ms


def _effective_stress_array(sig6: np.ndarray, brittle: bool) -> np.ndarray:
    """Vectorized effective stress (MPa) matching simMath.ts exactly."""
    sxx = sig6[:, 0]
    syy = sig6[:, 1]
    szz = sig6[:, 2]
    sxy = sig6[:, 3]
    syz = sig6[:, 4]
    szx = sig6[:, 5]
    d1 = sxx - syy
    d2 = syy - szz
    d3 = szz - sxx
    vm = np.sqrt(np.maximum(0.0, 0.5 * (d1 * d1 + d2 * d2 + d3 * d3) + 3.0 * (sxy * sxy + syz * syz + szx * szx)))
    if not brittle:
        return vm
    # Exact max principal stress s1 via symmetric 3x3 eigenvalues.
    n = len(sig6)
    T = np.empty((n, 3, 3), dtype=np.float64)
    T[:, 0, 0] = sxx
    T[:, 1, 1] = syy
    T[:, 2, 2] = szz
    T[:, 0, 1] = T[:, 1, 0] = sxy
    T[:, 1, 2] = T[:, 2, 1] = syz
    T[:, 0, 2] = T[:, 2, 0] = szx
    eigs = np.linalg.eigvalsh(T)
    s1 = eigs[:, 2]
    return np.maximum(np.maximum(0.0, s1), 0.35 * vm)


def _weighted_quantile(values: np.ndarray, weights: np.ndarray, q: float) -> float:
    if len(values) == 0:
        return 0.0
    order = np.argsort(values)
    v_s = values[order]
    w_s = weights[order]
    cum = np.cumsum(w_s)
    total = float(cum[-1])
    if total <= 0.0:
        return float(np.quantile(v_s, q))
    idx = int(np.searchsorted(cum, q * total, side="left"))
    idx = min(max(idx, 0), len(v_s) - 1)
    return float(v_s[idx])


def _evaluate_orientation(sig6: np.ndarray, gp_weights: np.ndarray, normal, yield_z: float, shear_z: float, ref_ratio_xy: float, label: str):
    n = np.asarray(normal, dtype=np.float64)
    nl = float(np.linalg.norm(n))
    n = n / (nl if nl > 1e-12 else 1.0)
    nx, ny, nz = float(n[0]), float(n[1]), float(n[2])

    sxx, syy, szz, sxy, syz, szx = sig6[:, 0], sig6[:, 1], sig6[:, 2], sig6[:, 3], sig6[:, 4], sig6[:, 5]
    tx = sxx * nx + sxy * ny + szx * nz
    ty = sxy * nx + syy * ny + syz * nz
    tz = szx * nx + syz * ny + szz * nz
    sn = tx * nx + ty * ny + tz * nz
    sn_pos = np.maximum(0.0, sn)
    sx = tx - sn * nx
    sy = ty - sn * ny
    sz = tz - sn * nz
    tau = np.sqrt(np.maximum(0.0, sx * sx + sy * sy + sz * sz))

    inter_idx_arr = np.sqrt((sn_pos / yield_z) ** 2 + (tau / shear_z) ** 2)
    tension_p995 = _weighted_quantile(sn_pos, gp_weights, 0.995)
    shear_p995 = _weighted_quantile(tau, gp_weights, 0.995)
    idx_p995 = _weighted_quantile(inter_idx_arr, gp_weights, 0.995)
    ref_ratio_z = min(99.0, 1.0 / max(idx_p995, 1e-6))
    ref_ratio = min(ref_ratio_xy, ref_ratio_z)
    return (
        {
            "label": label,
            "normal": [round(nx, 4), round(ny, 4), round(nz, 4)],
            "interlayerTensionMpa": round(tension_p995, 4),
            "interlayerShearMpa": round(shear_p995, 4),
            "interactionIndex": round(idx_p995, 4),
            "referenceRatio": round(ref_ratio, 3),
            "recommended": False,
        },
        inter_idx_arr,
        ref_ratio_z,
    )


def _solve_single_pass(req, mat, mat_warnings, mesh_face_lookup, quality: str, max_dofs: int, timeout_s: float, include_fields: bool, maxh_override=None):
    t_start = time.perf_counter()
    step_file = req.get("stepFile")
    solid_index = req.get("stepSolidIndex")
    expected_bbox = req.get("expectedBbox")
    clamps = req.get("clamps") or []
    forces = req.get("forces") or []
    print_settings = req.get("printSettings") if isinstance(req.get("printSettings"), dict) else {}
    limits = req.get("limits") if isinstance(req.get("limits"), dict) else {}

    # Only probe STEP solid before mesh cache lookup when localized point/contact patch radii are present.
    has_patch_radius = any(
        (
            not it.get("faceIds")
            and not it.get("regions")
            and it.get("point") is not None
            and it.get("radius") is not None
            and float(it.get("radius") or 0.0) > 0.0
        )
        or any(
            isinstance(reg, dict) and reg.get("kind") in ("point", "contact") and (reg.get("radius") or it.get("radius"))
            for reg in (it.get("regions") or [])
        )
        for it in list(clamps) + list(forces)
    )
    if has_patch_radius:
        solid_probe = load_step_solid(step_file, solid_index, expected_bbox)
        hints = _collect_refinement_hints(clamps, forces, solid_probe["diag"])
    else:
        hints = []

    mesh_entry, mesh_key, mesh_hit, mesh_ms = build_or_get_mesh(
        step_file, solid_index, expected_bbox, quality, hints, max_dofs, maxh_override=maxh_override
    )
    if (time.perf_counter() - t_start) > timeout_s:
        raise FeaRefusal("solver_limit", f"Meshing exceeded time budget ({timeout_s:.1f}s).")

    fes, free, free_np, clamp_sig, clamp_summaries = build_clamps_and_check_constraints(
        clamps, mesh_entry, mesh_face_lookup
    )
    force_vecs, force_summaries, _ = assemble_force_rhs(forces, fes, mesh_entry, mesh_face_lookup)

    E = float(mat["E_mpa"])
    nu = float(mat["nu"])
    f_entry, factor_hit, assemble_ms, factor_ms = _get_or_factor_stiffness(
        mesh_key, mesh_entry, fes, free, free_np, clamp_sig, E, nu
    )
    if (time.perf_counter() - t_start) > timeout_s:
        raise FeaRefusal("solver_limit", f"Factorization exceeded time budget ({timeout_s:.1f}s).")

    t_s0 = time.perf_counter()
    a_mat = f_entry["aMat"]
    inv = f_entry["inv"]
    mu = f_entry["mu"]
    lam = f_entry["lam"]
    rb_vecs = f_entry["rbVecs"]
    mesh = mesh_entry["mesh"]
    vol_meta = mesh_entry["volMeta"]
    surf_meta = mesh_entry["surfMeta"]
    mips_vol = vol_meta["mipsVol"]
    mips_bnd = surf_meta["mipsBnd"]
    uniq_idx = surf_meta["uniqIdx"]

    n_forces = len(force_vecs)
    gp_count = vol_meta["gpCount"]
    v_count = surf_meta["vertexCount"]

    gp_stresses = np.empty((n_forces, gp_count, 6), dtype=np.float64)
    gp_disps = np.empty((n_forces, gp_count, 3), dtype=np.float64)
    surf_disps = np.empty((n_forces, v_count, 3), dtype=np.float64)
    surf_stresses = np.empty((n_forces, v_count, 6), dtype=np.float64) if include_fields else None

    fes_s6 = ngs.H1(mesh, order=1, dim=6) if include_fields else None
    gf_s6 = ngs.GridFunction(fes_s6) if include_fields else None

    gfu = ngs.GridFunction(fes)
    f_tot_vec = force_vecs[0].CreateVector()
    f_tot_vec[:] = 0.0
    u_tot_vec = gfu.vec.CreateVector()
    u_tot_vec[:] = 0.0

    for fi, f_vec in enumerate(force_vecs):
        f_tot_vec.data += f_vec
        gfu.vec.data = inv * f_vec
        u_np = gfu.vec.FV().NumPy()
        if not np.all(np.isfinite(u_np)):
            raise FeaRefusal("underconstrained", "Solver produced non-finite displacements (singular system).")
        # Verify positive strain energy for non-zero free RHS.
        rhs_free_norm = float(np.linalg.norm(f_vec.FV().NumPy()[free_np]))
        if rhs_free_norm > 1e-12:
            res_f = f_vec.CreateVector()
            res_f.data = a_mat * gfu.vec - f_vec
            res_free_norm = float(np.linalg.norm(res_f.FV().NumPy()[free_np]))
            if res_free_norm / rhs_free_norm > 1e-3:
                raise FeaRefusal(
                    "underconstrained",
                    f"Linear solver residual too large ({res_free_norm / rhs_free_norm:.2e}); system may be singular.",
                )
            energy = float(ngs.InnerProduct(f_vec, gfu.vec))
            if energy <= 0.0:
                raise FeaRefusal("underconstrained", f"Non-positive strain energy ({energy:.3e}); system is indefinite.")

        u_tot_vec.data += gfu.vec

        eps_u = 0.5 * (ngs.Grad(gfu) + ngs.Grad(gfu).trans)
        sig_cf = 2.0 * mu * eps_u + lam * ngs.Trace(eps_u) * ngs.Id(3)
        s6_cf = ngs.CF((sig_cf[0, 0], sig_cf[1, 1], sig_cf[2, 2], sig_cf[0, 1], sig_cf[1, 2], sig_cf[2, 0]))

        gp_disps[fi] = gfu(mips_vol)
        gp_stresses[fi] = s6_cf(mips_vol)
        surf_disps[fi] = gfu(mips_bnd)[uniq_idx]
        if include_fields:
            gf_s6.Set(s6_cf)
            surf_stresses[fi] = gf_s6(mips_bnd)[uniq_idx]

    # Exact virtual-work reaction force & moment equilibrium on combined load.
    res_tot = f_tot_vec.CreateVector()
    res_tot.data = a_mat * u_tot_vec - f_tot_vec
    r_dir = res_tot.CreateVector()
    r_dir.data = res_tot
    r_dir.FV().NumPy()[free_np] = 0.0

    f_app = np.array([ngs.InnerProduct(f_tot_vec, rb_vecs[k]) for k in range(3)], dtype=np.float64)
    m_app = np.array([ngs.InnerProduct(f_tot_vec, rb_vecs[3 + k]) for k in range(3)], dtype=np.float64)
    r_force = np.array([ngs.InnerProduct(r_dir, rb_vecs[k]) for k in range(3)], dtype=np.float64)
    r_moment = np.array([ngs.InnerProduct(r_dir, rb_vecs[3 + k]) for k in range(3)], dtype=np.float64)

    # Shift moment reference to solid centroid so moment scale is physically meaningful.
    bb = mesh_entry["solidInfo"]["bbox"]
    c_ref = np.array([(bb[0] + bb[3]) * 0.5, (bb[1] + bb[4]) * 0.5, (bb[2] + bb[5]) * 0.5], dtype=np.float64)
    m_app_c = m_app - np.cross(c_ref, f_app)
    r_mom_c = r_moment - np.cross(c_ref, r_force)

    f_scale = max(float(np.linalg.norm(f_app)), sum(fs["magnitudeN"] for fs in force_summaries), 1e-9)
    m_scale = max(float(np.linalg.norm(m_app_c)), f_scale * mesh_entry["diagMm"] * 0.1, 1e-9)
    force_err_pct = 100.0 * float(np.linalg.norm(f_app + r_force)) / f_scale
    moment_err_pct = 100.0 * float(np.linalg.norm(m_app_c + r_mom_c)) / m_scale

    if force_err_pct > 1.0 or moment_err_pct > 1.0:
        raise FeaRefusal(
            "reaction_imbalance",
            f"Reaction equilibrium check failed (force error {force_err_pct:.3f}%, "
            f"moment error {moment_err_pct:.3f}%).",
        )

    warnings = list(mat_warnings)
    if print_settings.get("mode") == "printed":
        warnings.append(
            "Solved with homogeneous solid linear-elastic stiffness; 3D-printed shell/infill "
            "compliance is not yet modeled or validated."
        )
    if force_err_pct > 0.1 or moment_err_pct > 0.1:
        warnings.append(
            f"Reaction balance drift exceeded 0.1% (force {force_err_pct:.3f}%, moment {moment_err_pct:.3f}%)."
        )

    # Combined stress & displacement across all forces (linear superposition).
    comb_gp_sig = gp_stresses.sum(axis=0)
    comb_gp_disp = gp_disps.sum(axis=0)
    comb_surf_disp = surf_disps.sum(axis=0)
    gp_coords = vol_meta["gpCoords"]
    gp_weights = vol_meta["gpWeights"]

    # Max deflection across curved surface P2 nodes and interior Gauss points.
    surf_umag = np.linalg.norm(comb_surf_disp, axis=1)
    gp_umag = np.linalg.norm(comb_gp_disp, axis=1)
    i_smax = int(np.argmax(surf_umag))
    i_gmax = int(np.argmax(gp_umag))
    if float(surf_umag[i_smax]) >= float(gp_umag[i_gmax]):
        max_defl_mm = float(surf_umag[i_smax])
        max_defl_at = surf_meta["positions"][i_smax].astype(np.float64).tolist()
    else:
        max_defl_mm = float(gp_umag[i_gmax])
        max_defl_at = gp_coords[i_gmax].tolist()

    # Volume-weighted Gauss-point effective stress statistics.
    eff_sig = _effective_stress_array(comb_gp_sig, bool(mat["brittle"]))
    p995 = _weighted_quantile(eff_sig, gp_weights, 0.995)
    p95 = _weighted_quantile(eff_sig, gp_weights, 0.95)
    i_peak = int(np.argmax(eff_sig))
    peak_stress = float(eff_sig[i_peak])
    peak_at = gp_coords[i_peak].tolist()
    peak_disp = comb_gp_disp[i_peak].tolist()
    design_stress = max(p995, 1e-6)
    limit_mpa = float(mat["limitMpa"])
    ref_ratio_xy = min(99.0, limit_mpa / design_stress)

    # Print orientation ranking (for printed polymers).
    orientations = []
    best_orientation = None
    limiting_mode = "in_plane_tension" if mat["brittle"] else "von_mises"
    ref_ratio = ref_ratio_xy
    overloaded_mask = eff_sig > limit_mpa

    if mat["printed"] and mat["yieldZMpa"] is not None and mat["shearZMpa"] is not None:
        yield_z = float(mat["yieldZMpa"])
        shear_z = float(mat["shearZMpa"])
        candidates = [
            ("Flat (Z layers)", [0.0, 0.0, 1.0]),
            ("On side (X layers)", [1.0, 0.0, 0.0]),
            ("On side (Y layers)", [0.0, 1.0, 0.0]),
        ]
        layer_n = print_settings.get("layerNormal")
        active_n = np.array([0.0, 0.0, 1.0], dtype=np.float64)
        if layer_n is not None and len(layer_n) == 3:
            ln_arr = np.asarray(layer_n, dtype=np.float64)
            ln_len = float(np.linalg.norm(ln_arr))
            if ln_len > 1e-9:
                active_n = ln_arr / ln_len
                if float(np.max(np.abs(active_n))) < 0.999:
                    candidates.append(("Current print orientation", active_n.tolist()))

        evals = []
        for lbl, nvec in candidates:
            o_rec, idx_arr, rz = _evaluate_orientation(comb_gp_sig, gp_weights, nvec, yield_z, shear_z, ref_ratio_xy, lbl)
            if abs(float(np.dot(np.asarray(o_rec["normal"], dtype=np.float64), active_n))) >= 0.999:
                o_rec["current"] = True
            evals.append((o_rec, idx_arr, rz))
            orientations.append(o_rec)

        orientations.sort(key=lambda o: (o["interactionIndex"], -o["referenceRatio"], o["label"]))
        orientations[0]["recommended"] = True
        best_orientation = dict(orientations[0])

        # Evaluate active print orientation to determine governing limiting mode & overloaded volume.
        act_rec, act_idx_arr, act_rz = _evaluate_orientation(
            comb_gp_sig, gp_weights, active_n, yield_z, shear_z, ref_ratio_xy, "Active"
        )
        overloaded_mask = overloaded_mask | (act_idx_arr > 1.0)
        if act_rz < ref_ratio_xy:
            ref_ratio = act_rz
            if (act_rec["interlayerTensionMpa"] / yield_z) >= (act_rec["interlayerShearMpa"] / shear_z):
                limiting_mode = "interlayer_tension"
            else:
                limiting_mode = "interlayer_shear"

    total_w = float(gp_weights.sum())
    overloaded_pct = 100.0 * float(gp_weights[overloaded_mask].sum()) / max(total_w, 1e-12)

    diag_mm = mesh_entry["diagMm"]
    max_defl_limit = float(limits["maxDeflectionMm"]) if limits.get("maxDeflectionMm") is not None else round(max(0.5, diag_mm * 0.01), 3)
    defl_ok = bool(max_defl_mm <= max_defl_limit)
    auto_exag = min(200.0, max(1.0, (0.08 * diag_mm) / max(max_defl_mm, 1e-9))) if max_defl_mm > 1e-9 else 1.0

    # Small-strain warning if peak deflection exceeds 5% of part diagonal.
    if max_defl_mm > 0.05 * diag_mm:
        warnings.append(
            f"Large deflection ({max_defl_mm:.2f} mm, {100.0 * max_defl_mm / diag_mm:.1f}% of part diagonal); "
            "linear small-strain theory may lose accuracy."
        )

    solve_ms = (time.perf_counter() - t_s0) * 1000.0
    total_ms = (time.perf_counter() - t_start) * 1000.0

    fields_out = None
    if include_fields:
        fields_out = {
            "vertexCount": surf_meta["vertexCount"],
            "triangleCount": surf_meta["triangleCount"],
            "forceCount": n_forces,
            "positionsB64": _b64_array(surf_meta["positions"]),
            "normalsB64": _b64_array(surf_meta["normals"]),
            "indicesB64": _b64_array(surf_meta["indices"]),
            "displacementsB64": _b64_array(surf_disps.astype(np.float32)),
            "stressesB64": _b64_array(surf_stresses.astype(np.float32)),
            "gpCount": gp_count,
            "gpCoordsB64": _b64_array(gp_coords.astype(np.float32)),
            "gpWeightsB64": _b64_array(gp_weights.astype(np.float32)),
            "gpStressesB64": _b64_array(gp_stresses.astype(np.float32)),
            "gpDisplacementsB64": _b64_array(gp_disps.astype(np.float32)),
            "gpElementH": round(float(vol_meta["gpElementH"]), 4),
        }

    return {
        "id": req.get("id"),
        "ok": True,
        "body": int(req.get("body", 0)),
        "quality": quality,
        "material": mat,
        "modelAssumption": dict(_MODEL_ASSUMPTION),
        "reactionBalance": {
            "appliedForceN": _round_vec(f_app, 5),
            "reactionForceN": _round_vec(r_force, 5),
            "forceErrorPct": round(force_err_pct, 6),
            "momentErrorPct": round(moment_err_pct, 6),
            "balanced": bool(force_err_pct <= 0.1 and moment_err_pct <= 0.1),
        },
        "metrics": {
            "maxDeflectionMm": round(max_defl_mm, 6),
            "maxDeflectionAt": _round_vec(max_defl_at, 4),
            "p995StressMpa": round(p995, 4),
            "p95StressMpa": round(p95, 4),
            "peakStressMpa": round(peak_stress, 4),
            "designStressMpa": round(design_stress, 4),
            "peakAt": _round_vec(peak_at, 4),
            "peakDisp": _round_vec(peak_disp, 6),
            "singularitySuspected": bool((peak_stress / max(p995, 1e-6)) > 2.2),
            "refinementChecked": False,
            "referenceRatio": round(ref_ratio, 4),
            "referenceRatioXy": round(ref_ratio_xy, 4),
            "limitingMode": limiting_mode,
            "overloadedPct": round(overloaded_pct, 3),
            "yieldsAtScale": round(ref_ratio, 4),
            "maxDeflectionLimitMm": round(max_defl_limit, 4),
            "deflectionWithinTarget": defl_ok,
            "autoExaggerate": round(auto_exag, 2),
        },
        "orientations": orientations,
        "bestOrientation": best_orientation,
        "clamps": clamp_summaries,
        "forces": force_summaries,
        "warnings": warnings,
        "meshStats": {
            "engine": "Netgen + NGSolve P2",
            "tets": mesh_entry["tets"],
            "nodes": mesh_entry["nodes"],
            "dofs": mesh_entry["ndof"],
            "gpCount": gp_count,
            "hMm": round(mesh_entry["hMm"], 4),
            "diagMm": round(diag_mm, 4),
            "displayVertices": surf_meta["vertexCount"],
            "meshHit": mesh_hit,
            "factorHit": factor_hit,
            "meshMs": round(mesh_ms, 2),
            "assembleMs": round(assemble_ms, 2),
            "factorMs": round(factor_ms, 2),
            "solveMs": round(solve_ms, 2),
            "totalMs": round(total_ms, 2),
        },
        "fields": fields_out,
        "_maxhUsed": mesh_entry["maxh"],
    }


def solve_request(req: dict) -> dict:
    """Execute one FEA solve request and return the exact JSON-serializable response."""
    req_id = req.get("id")
    if not isinstance(req, dict):
        return {"id": None, "ok": False, "code": "invalid_input", "error": "Request must be a JSON object."}
    try:
        quality = str(req.get("quality") or "standard").lower()
        if quality not in ("fast", "standard", "fine"):
            raise FeaRefusal("invalid_input", f"Unknown quality '{quality}'; expected fast, standard, or fine.")
        max_dofs = int(req.get("maxDofs") or DEFAULT_MAX_DOFS)
        timeout_s = float(req.get("timeoutS") or DEFAULT_TIMEOUT_S)
        include_fields = bool(req.get("includeFields", True))
        check_refinement = bool(req.get("checkRefinement", False))
        maxh_override = req.get("maxhOverride")

        mat, mat_warnings = resolve_material(req.get("material"), req.get("materialProps"), req.get("printSettings"))
        body = int(req.get("body", 0))
        mesh_face_lookup = _read_meshbin_groups(req.get("meshFile"), body)

        res = _solve_single_pass(
            req, mat, mat_warnings, mesh_face_lookup, quality, max_dofs, timeout_s, include_fields, maxh_override=maxh_override
        )
        maxh_used = res.pop("_maxhUsed")

        if check_refinement:
            try:
                fine_res = _solve_single_pass(
                    req,
                    mat,
                    mat_warnings,
                    mesh_face_lookup,
                    quality,
                    max_dofs,
                    timeout_s,
                    include_fields=False,
                    maxh_override=maxh_used * 0.65,
                )
                fine_res.pop("_maxhUsed", None)
                m0 = res["metrics"]
                m1 = fine_res["metrics"]
                peak_growth = (m1["peakStressMpa"] - m0["peakStressMpa"]) / max(m0["peakStressMpa"], 1e-6)
                disp_change = abs(m1["maxDeflectionMm"] - m0["maxDeflectionMm"]) / max(m0["maxDeflectionMm"], 1e-9)
                m0["refinementChecked"] = True
                if peak_growth > 0.15 and disp_change < 0.03:
                    m0["singularitySuspected"] = True
                    res["warnings"].append(
                        f"Mesh refinement check confirmed a stress singularity: raw peak grew "
                        f"{peak_growth * 100.0:.1f}% while deflection shifted {disp_change * 100.0:.2f}%. "
                        f"Use volume-weighted p99.5 ({m0['p995StressMpa']:.2f} MPa) or add a fillet."
                    )
            except FeaRefusal:
                # Refinement hit DOF/time budget; keep primary solve intact.
                pass

        if res["metrics"]["singularitySuspected"] and not res["metrics"]["refinementChecked"]:
            ratio = res["metrics"]["peakStressMpa"] / max(res["metrics"]["p995StressMpa"], 1e-6)
            res["warnings"].append(
                f"Localized stress spike detected (peak/p99.5 = {ratio:.2f}x); "
                "re-entrant corner or rigid clamp edge may cause mesh-dependent peak stress."
            )

        if not include_fields:
            res.pop("fields", None)
        return res
    except FeaRefusal as ref:
        return {"id": req_id, "ok": False, "code": ref.code, "error": ref.message}
    except Exception as exc:
        return {
            "id": req_id,
            "ok": False,
            "code": "mesh_failed",
            "error": f"{type(exc).__name__}: {exc}",
            "trace": traceback.format_exc(),
        }


def main():
    # Redirect OS fd 1 (C++ stdout) -> fd 2 (stderr) so Netgen/OCCT/OpenBLAS can never
    # corrupt the JSON-lines protocol stream, while keeping original fd 1 for JSON output.
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    proto_out = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            out = {"id": None, "ok": False, "code": "invalid_input", "error": f"Invalid JSON: {exc}"}
        else:
            out = solve_request(req)
        proto_out.write(json.dumps(out, separators=(",", ":")) + "\n")
        proto_out.flush()


if __name__ == "__main__":
    main()

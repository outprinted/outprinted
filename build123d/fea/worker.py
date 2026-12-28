# Persistent warm Netgen + NGSolve quadratic (P2 10-node curved tet) linear-elastic
# FEA worker (JSON-lines over stdio), running on the shared `.cache/build123d/python`
# runtime (OCCT 8.0.1) with the optional `.cache/fea/site-packages` overlay on sys.path.
import base64
import gc
import hashlib
import importlib.util
import json
import math
import os
import re
import struct
import sys
import time
import traceback
from collections import OrderedDict

os.environ.setdefault("PATH", "")
_THIS_FILE = globals().get("__file__")
if _THIS_FILE:
    _DEFAULT_SITE = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(_THIS_FILE)), "..", "..", ".cache", "fea", "site-packages"))
    if os.path.isdir(_DEFAULT_SITE) and _DEFAULT_SITE not in sys.path:
        sys.path.insert(0, _DEFAULT_SITE)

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
HOT_REGION_VOL_MM3 = 0.15
MESH_CACHE_LIMIT = 4
# How often a mesh over its DOF budget is made coarser, and how much coarser the body, and at the last its loads and
# clamps, may get: past that its numbers say too little, and the part is refused.
COARSEN_ATTEMPTS = 3
MAX_BODY_COARSENING = 2.0
MAX_LOCAL_COARSENING = 1.5
# How large the elements of a coarsened mesh may be under a load's round patch, against its radius: past that the stress
# beside it reads a third low or more. And the order its patch is integrated to there, as few points of it are inside.
MAX_FOOTPRINT_ELEMENT = 3.5
COARSE_FOOTPRINT_ORDER = 20
_FACTOR_CACHE_MAX = 2
_LARGE_DOF_THRESHOLD = 60_000

_MESH_CACHE: OrderedDict = OrderedDict()
_SOLID_CACHE: OrderedDict = OrderedDict()
_FACTOR_CACHE: OrderedDict = OrderedDict()
_STEP_STAT_CACHE: dict = {}  # (path, mtime_ns, size) -> sha256 hex
_MATERIAL_CATALOG_CACHE = None

# Homogeneous solid assumption notice returned on every solve.
_MODEL_ASSUMPTION = {
    "mode": "homogeneous_solid",
    "validated": False,
    "note": (
        "Homogeneous solid linear-elastic P2 FEA — does not model 3D-printed "
        "walls or infill; unverified against physical break tests."
    ),
}

# Elastomer tokens are explicitly refused because small-strain linear elasticity
# is physically invalid for large hyperelastic deformation.
_REFUSED_MATERIAL_TOKENS = frozenset(("TPU", "TPE", "SILICONE", "RUBBER", "FLEX", "ELASTOMER"))

# Emergency fallback ONLY when neither `sys.modules["supports"]` nor `../supports.py`
# can be loaded; values match the canonical single-source catalog.
_FALLBACK_MATERIAL_MECHANICAL = {
    "PLA": {
        "id": "PLA",
        "name": "PLA",
        "E_mpa": 3300.0,
        "nu": 0.35,
        "yield_xy_mpa": 50.0,
        "yield_z_mpa": 26.0,
        "shear_z_mpa": 18.0,
        "brittle": True,
        "sustained_factor": 0.50,
        "printed": True,
        "supported": True,
        "notes": "Stiff in XY but brittle with weak Z-layer bonding and ~50% creep knockdown under sustained load.",
    },
    "PETG": {
        "id": "PETG",
        "name": "PETG",
        "E_mpa": 2100.0,
        "nu": 0.37,
        "yield_xy_mpa": 42.0,
        "yield_z_mpa": 27.0,
        "shear_z_mpa": 19.0,
        "brittle": False,
        "sustained_factor": 0.55,
        "printed": True,
        "supported": True,
        "notes": "More ductile with stronger interlayer adhesion than PLA; moderate stiffness and ~55% sustained-load capacity.",
    },
    "ABS": {
        "id": "ABS",
        "name": "ABS",
        "E_mpa": 2200.0,
        "nu": 0.36,
        "yield_xy_mpa": 40.0,
        "yield_z_mpa": 22.0,
        "shear_z_mpa": 16.0,
        "brittle": False,
        "sustained_factor": 0.60,
        "printed": True,
        "supported": True,
        "notes": "Tough engineering thermoplastic with moderate Z-layer strength and ~60% sustained-load capacity.",
    },
    "ASA": {
        "id": "ASA",
        "name": "ASA",
        "E_mpa": 2150.0,
        "nu": 0.36,
        "yield_xy_mpa": 42.0,
        "yield_z_mpa": 23.0,
        "shear_z_mpa": 17.0,
        "brittle": False,
        "sustained_factor": 0.60,
        "printed": True,
        "supported": True,
        "notes": "UV-stable ABS-like filament with ~60% sustained-load capacity.",
    },
    "PC-ABS": {
        "id": "PC-ABS",
        "name": "PC-ABS",
        "E_mpa": 2400.0,
        "nu": 0.37,
        "yield_xy_mpa": 45.0,
        "yield_z_mpa": 27.0,
        "shear_z_mpa": 19.0,
        "brittle": False,
        "sustained_factor": 0.62,
        "printed": True,
        "supported": True,
        "notes": "Tough polycarbonate-ABS blend with stronger interlayer adhesion and creep resistance than ABS.",
    },
    "PA": {
        "id": "PA",
        "name": "PA (Nylon)",
        "E_mpa": 1700.0,
        "nu": 0.39,
        "yield_xy_mpa": 55.0,
        "yield_z_mpa": 36.0,
        "shear_z_mpa": 24.0,
        "brittle": False,
        "sustained_factor": 0.65,
        "printed": True,
        "supported": True,
        "notes": "Tough, fatigue-resistant nylon with strong Z-layer bonding; modulus depends on moisture state.",
    },
    "PC": {
        "id": "PC",
        "name": "PC",
        "E_mpa": 2350.0,
        "nu": 0.37,
        "yield_xy_mpa": 58.0,
        "yield_z_mpa": 30.0,
        "shear_z_mpa": 21.0,
        "brittle": False,
        "sustained_factor": 0.65,
        "printed": True,
        "supported": True,
        "notes": "High-strength engineering thermoplastic with ~65% sustained-load capacity.",
    },
    "TPU": {
        "id": "TPU",
        "name": "TPU (Elastomer)",
        "E_mpa": 40.0,
        "nu": 0.48,
        "yield_xy_mpa": 25.0,
        "yield_z_mpa": 20.0,
        "shear_z_mpa": 14.0,
        "brittle": False,
        "sustained_factor": 0.50,
        "printed": True,
        "supported": False,
        "notes": "Elastomeric TPU undergoes large nonlinear hyperelastic strain and is out of scope for linear-elastic FEA.",
    },
    "ALUMINUM": {
        "id": "ALUMINUM",
        "name": "6061-T6 Aluminum",
        "E_mpa": 68900.0,
        "nu": 0.33,
        "yield_xy_mpa": 240.0,
        "yield_z_mpa": None,
        "shear_z_mpa": None,
        "brittle": False,
        "sustained_factor": 1.0,
        "printed": False,
        "supported": True,
        "notes": "Isotropic wrought 6061-T6 aluminum alloy (no layer anisotropy or room-temperature creep knockdown).",
    },
    "STEEL": {
        "id": "STEEL",
        "name": "Mild Steel",
        "E_mpa": 200000.0,
        "nu": 0.30,
        "yield_xy_mpa": 250.0,
        "yield_z_mpa": None,
        "shear_z_mpa": None,
        "brittle": False,
        "sustained_factor": 1.0,
        "printed": False,
        "supported": True,
        "notes": "Isotropic mild structural steel (no layer anisotropy or room-temperature creep knockdown).",
    },
}

_ALUMINUM_TOKENS = frozenset(("ALUMINUM", "ALUMINIUM", "ALU", "6061", "AL6061", "7075", "5052"))
_STEEL_TOKENS = frozenset(("STEEL", "STAINLESS", "A36", "1018", "304", "316"))


def _load_material_catalog():
    """Load single-source `MATERIAL_MECHANICAL` from `supports` or `../supports.py`."""
    global _MATERIAL_CATALOG_CACHE
    if _MATERIAL_CATALOG_CACHE is not None:
        return _MATERIAL_CATALOG_CACHE

    raw_cat = None
    sup_mod = sys.modules.get("supports")
    if sup_mod is not None and hasattr(sup_mod, "MATERIAL_MECHANICAL"):
        raw_cat = getattr(sup_mod, "MATERIAL_MECHANICAL")
    else:
        this_file = globals().get("__file__")
        if this_file:
            sup_path = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(this_file)), "..", "supports.py"))
            if os.path.isfile(sup_path):
                try:
                    spec = importlib.util.spec_from_file_location("_fea_supports", sup_path)
                    if spec and spec.loader:
                        mod = importlib.util.module_from_spec(spec)
                        spec.loader.exec_module(mod)
                        if hasattr(mod, "MATERIAL_MECHANICAL"):
                            raw_cat = getattr(mod, "MATERIAL_MECHANICAL")
                except Exception:
                    raw_cat = None

    if not isinstance(raw_cat, dict) or not raw_cat:
        raw_cat = _FALLBACK_MATERIAL_MECHANICAL

    catalog = {}
    for mat_id, spec in raw_cat.items():
        if not isinstance(spec, dict):
            continue
        key = str(mat_id).upper()
        sustained_s = float(spec.get("sustained_factor", spec.get("creepS", 1.0)))
        printed = bool(spec.get("printed", spec.get("yield_z_mpa") is not None))
        creep_e = float(spec.get("creepE", min(0.85, sustained_s + 0.15) if printed else 1.0))
        catalog[key] = {
            "id": str(spec.get("id", key)),
            "name": str(spec.get("name", key)),
            "E_mpa": float(spec["E_mpa"]),
            "nu": float(spec["nu"]),
            "yieldXyMpa": float(spec.get("yield_xy_mpa", spec.get("yieldXyMpa"))),
            "yieldZMpa": float(spec["yield_z_mpa"]) if spec.get("yield_z_mpa") is not None else spec.get("yieldZMpa"),
            "shearZMpa": float(spec["shear_z_mpa"]) if spec.get("shear_z_mpa") is not None else spec.get("shearZMpa"),
            "brittle": bool(spec.get("brittle", False)),
            "printed": printed,
            "supported": bool(spec.get("supported", True)),
            "creepE": creep_e,
            "creepS": sustained_s,
            "notes": str(spec.get("notes", "")),
        }

    _MATERIAL_CATALOG_CACHE = catalog
    return catalog


def _match_material_key(name_upper: str, catalog: dict):
    """Strict word-boundary/token material lookup (never substring matching)."""
    if not name_upper:
        return None
    if name_upper in catalog:
        return name_upper

    # Check compound blend tokens before constituent tokens so PC-ABS is not split into PC or ABS.
    if re.search(r"(?:^|[^A-Z0-9])PC[\s/_-]*ABS(?:[^A-Z0-9]|$)", name_upper):
        return "PC-ABS" if "PC-ABS" in catalog else None

    tokens = re.findall(r"[A-Z0-9]+", name_upper)
    if not tokens:
        return None
    tok_set = set(tokens)

    # Check exact single-word/family tokens only (rejects PCTG, PCL, Transparent Resin, PP, PEEK, Titanium, etc.).
    if "PETG" in tok_set:
        return "PETG"
    if "PLA" in tok_set:
        return "PLA"
    if "ASA" in tok_set:
        return "ASA"
    if "ABS" in tok_set:
        return "ABS"
    if "NYLON" in tok_set or any(re.fullmatch(r"PA\d*", t) for t in tokens):
        return "PA"
    if "PC" in tok_set or "POLYCARBONATE" in tok_set:
        return "PC"
    if tok_set & _ALUMINUM_TOKENS:
        return "ALUMINUM"
    if tok_set & _STEEL_TOKENS:
        return "STEEL"
    return None


class FeaRefusal(Exception):
    """Structured hard refusal for invalid, unsupported, or numerically unsound inputs."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _evict_cache_to(cache: OrderedDict, max_keep: int):
    evicted = False
    while len(cache) > max(0, max_keep):
        _, val = cache.popitem(last=False)
        if isinstance(val, dict):
            val.clear()
        del val
        evicted = True
    if evicted:
        gc.collect()


def _cache_put(cache: OrderedDict, key, value, limit: int):
    cache[key] = value
    cache.move_to_end(key)
    _evict_cache_to(cache, limit)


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
    """Resolve material parameters from single-source catalog or refuse unsupported materials."""
    catalog = _load_material_catalog()
    name_in = str(material_raw or "").strip()
    upper = name_in.upper()
    tokens = re.findall(r"[A-Z0-9]+", upper)
    for tok in tokens:
        if tok in _REFUSED_MATERIAL_TOKENS or re.fullmatch(r"(?:TPU|TPE)\d*[A-Z]?", tok):
            raise FeaRefusal(
                "unsupported_material",
                f"Material '{name_in}' is an elastomer; small-strain linear-elastic FEA "
                "cannot accurately model hyperelastic / large-deformation materials.",
            )

    matched_key = _match_material_key(upper, catalog)
    base = None
    if matched_key is not None and matched_key in catalog:
        entry = catalog[matched_key]
        if not entry.get("supported", True):
            raise FeaRefusal(
                "unsupported_material",
                f"Material '{name_in}' is not supported for small-strain linear-elastic FEA.",
            )
        base = dict(entry)

    overrides = material_props if isinstance(material_props, dict) else {}
    if base is None:
        if not overrides or "E_mpa" not in overrides or "yieldXyMpa" not in overrides:
            supported_ids = ", ".join(k for k, v in catalog.items() if v.get("supported", True))
            raise FeaRefusal(
                "unsupported_material",
                f"Unsupported material '{name_in}'. Provide a supported material ID "
                f"({supported_ids}) or explicit materialProps.",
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
                break
            pos += vb_len + cb_len + fb_len
        return out
    except Exception:
        return {}


def _load_face_lookup(mesh_path: str, faces_path: str, target_body: int):
    """Load exact `faceId` -> geometry lookup from staged faces JSON and/or meshbin."""
    out = _read_meshbin_groups(mesh_path, target_body)
    if faces_path and os.path.isfile(faces_path):
        try:
            with open(faces_path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                for fid, desc in raw.items():
                    if not isinstance(desc, dict):
                        continue
                    if int(desc.get("body", target_body)) != target_body:
                        continue
                    if fid not in out:
                        out[fid] = {
                            "faceId": fid,
                            "body": target_body,
                            "center": desc.get("center"),
                            "normal": desc.get("normal"),
                            "area": desc.get("area"),
                            "bbox": desc.get("bbox"),
                        }
        except Exception:
            pass
    return out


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


def _get_solid_info_cached(step_file: str, step_solid_index, expected_bbox):
    """Read-only cached solid topology for pre-mesh hint detection without re-parsing STEP on hits."""
    if not step_file or not os.path.isfile(step_file):
        raise FeaRefusal("invalid_input", f"STEP file does not exist: {step_file}")
    step_hash = _file_sha256(step_file)
    exp_key = tuple(round(float(v), 2) for v in expected_bbox) if expected_bbox is not None else None
    skey = (step_hash, step_solid_index, exp_key)
    cached = _SOLID_CACHE.get(skey)
    if cached is not None:
        _SOLID_CACHE.move_to_end(skey)
        return cached
    info = load_step_solid(step_file, step_solid_index, expected_bbox)
    _cache_put(_SOLID_CACHE, skey, info, MESH_CACHE_LIMIT)
    return info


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
    """Compute area-weighted mean outward normal and exact planarity flag for each B-rep face."""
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
    el_by_mat = {rec["name"]: [] for rec in face_records}
    for k, mat in enumerate(el_mats):
        if mat in n_accum:
            n_accum[mat] += nrms[k] * el_areas[k]
            a_accum[mat] += el_areas[k]
            el_by_mat[mat].append(k)

    for name, rec in by_name.items():
        nv = n_accum[name]
        nlen = float(np.linalg.norm(nv))
        atot = a_accum[name]
        idxs = el_by_mat[name]
        if nlen > 1e-12:
            mean_n = nv / nlen
            coherence = min(1.0, nlen / max(atot, 1e-12))
            min_dot = float(np.min(nrms[idxs] @ mean_n)) if idxs else 0.0
            rec["normal"] = mean_n
            rec["normalCoherence"] = coherence
            rec["isPlanar"] = bool(coherence > 0.998 and min_dot > 0.995)
        else:
            rec["normal"] = None
            rec["normalCoherence"] = 0.0
            rec["isPlanar"] = False
        rec["meshArea"] = atot

    return {
        "bndEls": bnd_els,
        "elMats": el_mats,
        "elByMat": el_by_mat,
        "elCenters": pts,
        "elNormals": nrms,
        "elAreas": el_areas,
    }


def _default_point_radius(diag: float) -> float:
    return max(1.5, min(5.0, 0.05 * diag))


def _contact_region_boxes(reg: dict):
    """Extract one or more contact bounding boxes from a `kind == 'contact'` region."""
    raw_boxes = reg.get("boxes")
    out = []
    if isinstance(raw_boxes, list):
        for b in raw_boxes:
            if isinstance(b, (list, tuple)) and len(b) == 6:
                out.append(b)
    if not out:
        bb = reg.get("bbox")
        if bb is not None and len(bb) == 6:
            out.append(bb)
    return out


def _contact_region_cylinders(reg: dict):
    """Extract validated cylindrical contact bands from a `kind == 'contact'` region."""
    raw = reg.get("cylinders")
    out = []
    if isinstance(raw, list):
        for c in raw:
            if not isinstance(c, dict):
                continue
            center = c.get("center")
            axis = c.get("axis")
            radius = c.get("radius")
            lo = c.get("min")
            hi = c.get("max")
            if (
                isinstance(center, (list, tuple))
                and len(center) == 3
                and axis in (0, 1, 2)
                and radius is not None
                and lo is not None
                and hi is not None
            ):
                r_f = float(radius)
                lo_f, hi_f = float(lo), float(hi)
                if hi_f < lo_f:
                    lo_f, hi_f = hi_f, lo_f
                if r_f > 0.0 and math.isfinite(r_f) and math.isfinite(lo_f) and math.isfinite(hi_f):
                    out.append(
                        {
                            "center": [float(center[0]), float(center[1]), float(center[2])],
                            "axis": int(axis),
                            "radius": r_f,
                            "min": lo_f,
                            "max": hi_f,
                        }
                    )
    return out


def _contact_region_primitives(reg: dict):
    """Return `(cylinders, remaining_boxes)` for a contact region without double-matching covered bands."""
    cyls = _contact_region_cylinders(reg)
    if cyls:
        rem_boxes = []
        raw_boxes = reg.get("boxes")
        if isinstance(raw_boxes, list):
            for b in raw_boxes:
                if not (isinstance(b, (list, tuple)) and len(b) == 6):
                    continue
                covered = any(
                    float(b[c["axis"]]) >= c["min"] - 0.15 and float(b[c["axis"] + 3]) <= c["max"] + 0.15
                    for c in cyls
                )
                if not covered:
                    rem_boxes.append(b)
        return cyls, rem_boxes
    return [], _contact_region_boxes(reg)


def _collect_loaded_faces_premesh(forces, solid_info, mesh_face_lookup):
    """Best-effort pre-mesh lookup of B-rep face records targeted by forces for small-feature meshing."""
    faces = solid_info["faces"]
    diag = solid_info["diag"]
    by_name = {rec["name"]: rec for rec in faces}
    surf_tol = max(1.5, 0.02 * diag)
    seen = {}

    def add_rec(rec):
        if rec is not None and rec["index"] not in seen:
            seen[rec["index"]] = rec

    def add_point_faces(pt, radius=None):
        if pt is None or len(pt) != 3:
            return
        vtx = occ.Vertex((float(pt[0]), float(pt[1]), float(pt[2])))
        reach = max(surf_tol, float(radius)) if (radius is not None and float(radius) > 0.0) else surf_tol
        best_d = float("inf")
        cands = []
        for rec in faces:
            d = float(rec["face"].Distance(vtx))
            if d < best_d:
                best_d = d
            if d <= reach:
                cands.append((d, rec))
        if best_d <= surf_tol:
            for _, rec in cands:
                add_rec(rec)

    for item in forces:
        r_raw = item.get("radius")
        r_item = float(r_raw) if (r_raw is not None and float(r_raw) > 0.0) else None
        face_ids = item.get("faceIds") or []
        regions = item.get("regions") or []

        for fid in face_ids:
            fid_s = str(fid).strip()
            if not fid_s:
                continue
            if fid_s in by_name:
                add_rec(by_name[fid_s])
                continue
            meta = mesh_face_lookup.get(fid_s)
            if meta is not None and meta.get("center") is not None:
                add_rec(
                    _match_single_face_target(
                        faces, diag, meta["center"], normal=meta.get("normal"), area=meta.get("area"), bbox=meta.get("bbox")
                    )
                )
                continue
            pc = _parse_faceid_center(fid_s)
            if pc is not None:
                add_point_faces(pc.tolist(), radius=r_item)

        for reg in regions:
            if not isinstance(reg, dict):
                continue
            kind = reg.get("kind", "face")
            r_reg_raw = reg.get("radius")
            r_eff = float(r_reg_raw) if (r_reg_raw is not None and float(r_reg_raw) > 0.0) else r_item
            if kind == "face" and reg.get("center") is not None and len(reg["center"]) == 3:
                add_rec(
                    _match_single_face_target(
                        faces, diag, reg["center"], normal=reg.get("normal"), area=reg.get("area"), bbox=reg.get("bbox")
                    )
                )
            elif kind == "contact":
                cyls, boxes = _contact_region_primitives(reg)
                if cyls or boxes:
                    reg_bb = reg.get("bbox")
                    for cyl in cyls:
                        ax = cyl["axis"]
                        ax_bounds = (float(reg_bb[ax]), float(reg_bb[ax + 3])) if (reg_bb is not None and len(reg_bb) == 6) else None
                        contained, clipped, _ = _match_contact_cylinder(faces, diag, cyl, axial_bounds=ax_bounds)
                        for rec in contained + clipped:
                            add_rec(rec)
                    for sub_bb in boxes:
                        contained, clipped, _ = _match_contact_box(faces, diag, sub_bb)
                        for rec in contained + clipped:
                            add_rec(rec)
                elif reg.get("center") is not None:
                    add_point_faces(reg["center"], radius=r_eff)
            elif kind == "point" and reg.get("center") is not None:
                add_point_faces(reg["center"], radius=r_eff)

        if not face_ids and not regions and item.get("point") is not None:
            add_point_faces(item["point"], radius=r_item)

    return list(seen.values())


def _collect_refinement_hints(clamps, forces, solid_info, mesh_face_lookup, quality: str, maxh_override=None):
    """Collect local (x, y, z, h) RestrictH hints and small-feature face maxh targets."""
    diag = solid_info["diag"]
    base_maxh, _, _, _ = _select_maxh(solid_info, quality, maxh_override=maxh_override)
    r_default = _default_point_radius(diag)
    hints = []
    face_maxh_map = {}

    def maybe_add(pt, r_val, explicit: bool, is_force: bool = False):
        if pt is None or len(pt) != 3 or r_val <= 0.0:
            return
        if explicit and is_force:
            # Allow explicit small force radii (e.g. radius=0.5 mm at fast quality) to refine locally
            # at the single target point so surface quadrature always resolves the disk.
            hh = max(0.25, min(r_val * 0.75, max(diag * 0.008, min(base_maxh * 0.45, diag * 0.06))))
        else:
            hh = max(diag * 0.008, min(max(r_val * 0.45, base_maxh * 0.45), diag * 0.06))
        # Always refine explicit patches when finer than base mesh; for default-radius
        # point patches only remesh when the baseline mesh is coarser than the patch radius.
        if (explicit and hh < base_maxh * 0.95) or (not explicit and r_val < base_maxh):
            hints.append((float(pt[0]), float(pt[1]), float(pt[2]), float(hh)))

    for is_force, item in [(False, c) for c in clamps] + [(True, f) for f in forces]:
        r_item_raw = item.get("radius")
        r_item = float(r_item_raw) if (r_item_raw is not None and float(r_item_raw) > 0.0) else None
        regions = item.get("regions") or []
        face_ids = item.get("faceIds") or []

        if regions:
            for reg in regions:
                if not isinstance(reg, dict):
                    continue
                kind = reg.get("kind", "face")
                r_reg_raw = reg.get("radius")
                r_eff = float(r_reg_raw) if (r_reg_raw is not None and float(r_reg_raw) > 0.0) else r_item
                if kind == "face":
                    if r_eff is not None:
                        pt = item.get("point") if (len(regions) == 1 and item.get("point") is not None) else reg.get("center")
                        maybe_add(pt, r_eff, explicit=True, is_force=is_force)
                elif kind == "point":
                    pt = reg.get("center")
                    if r_eff is not None:
                        maybe_add(pt, r_eff, explicit=True, is_force=is_force)
                    else:
                        maybe_add(pt, r_default, explicit=False, is_force=is_force)
                elif kind == "contact":
                    cyls, boxes = _contact_region_primitives(reg)
                    if cyls or boxes:
                        for cyl in cyls:
                            r_cyl = float(cyl["radius"])
                            h_cyl = abs(float(cyl["max"]) - float(cyl["min"]))
                            c_pt = list(cyl["center"])
                            c_pt[cyl["axis"]] = 0.5 * (float(cyl["min"]) + float(cyl["max"]))
                            r_band = min(r_cyl, 0.5 * h_cyl) if h_cyl > 1e-3 else r_cyl
                            if r_band < base_maxh * 0.85:
                                maybe_add(c_pt, max(r_band, 1.0), explicit=True)
                        for bb in boxes:
                            spans = [abs(float(bb[3]) - float(bb[0])), abs(float(bb[4]) - float(bb[1])), abs(float(bb[5]) - float(bb[2]))]
                            pos_spans = [s for s in spans if s > 1e-3]
                            c_pt = [0.5 * (float(bb[0]) + float(bb[3])), 0.5 * (float(bb[1]) + float(bb[4])), 0.5 * (float(bb[2]) + float(bb[5]))]
                            if pos_spans:
                                r_box = 0.5 * min(pos_spans)
                                if r_box < base_maxh * 0.85:
                                    maybe_add(c_pt, max(r_box, 1.0), explicit=True)
                    elif reg.get("center") is not None:
                        maybe_add(reg["center"], r_eff if r_eff is not None else r_default, explicit=(r_eff is not None), is_force=is_force)
        elif face_ids:
            if r_item is not None:
                if item.get("point") is not None:
                    maybe_add(item["point"], r_item, explicit=True, is_force=is_force)
                else:
                    for fid in face_ids:
                        pc = _parse_faceid_center(str(fid))
                        if pc is not None:
                            maybe_add(pc.tolist(), r_item, explicit=True, is_force=is_force)
        elif item.get("point") is not None:
            if r_item is not None:
                maybe_add(item["point"], r_item, explicit=True, is_force=is_force)
            else:
                maybe_add(item["point"], r_default, explicit=False, is_force=is_force)

    # Detect genuinely small localized loaded features (thin snap hooks, small pegs/bosses)
    # sitting on larger bodies so Netgen resolves thickness and root bending without ever
    # over-refining long chamfers, fillets, lips, or large parent walls.
    surf_area = solid_info["surfaceArea"]
    max_loaded_ext = min(16.0, 0.25 * diag)
    max_loaded_area = min(120.0, 0.05 * surf_area)
    max_adj_ext = min(20.0, 0.35 * diag)
    max_adj_area = min(250.0, 0.06 * surf_area)
    loaded_recs = _collect_loaded_faces_premesh(forces, solid_info, mesh_face_lookup)
    feat_pts = []
    max_feat_pts = 48

    for rec in loaded_recs:
        fbb = rec["bbox"]
        exts = [abs(fbb[3] - fbb[0]), abs(fbb[4] - fbb[1]), abs(fbb[5] - fbb[2])]
        pos_e = [e for e in exts if e > 1e-3]
        if not pos_e:
            continue
        min_pos = min(pos_e)
        max_load_ext = max(pos_e)
        if not (max_load_ext <= max_loaded_ext and min_pos < base_maxh and rec["area"] <= max_loaded_area):
            continue

        adj = []
        pad_a = 1e-2
        for other in solid_info["faces"]:
            if other["index"] == rec["index"]:
                continue
            obb = other["bbox"]
            opos = [e for e in (abs(obb[3] - obb[0]), abs(obb[4] - obb[1]), abs(obb[5] - obb[2])) if e > 1e-3]
            if not opos or max(opos) > max_adj_ext or other["area"] > max_adj_area:
                continue
            c_dist = float(np.linalg.norm(other["center"] - rec["center"]))
            if c_dist <= 2.5 * max_load_ext:
                adj.append((other, min(opos)))
            elif not (
                obb[3] < fbb[0] - pad_a
                or obb[0] > fbb[3] + pad_a
                or obb[4] < fbb[1] - pad_a
                or obb[1] > fbb[4] + pad_a
                or obb[5] < fbb[2] - pad_a
                or obb[2] > fbb[5] + pad_a
            ):
                if float(rec["face"].Distance(other["face"])) <= 1e-3:
                    adj.append((other, min(opos)))

        refined_small_faces = [rec] + [o for (o, _) in adj]
        t_cands = [min_pos] + [omin for (o, omin) in adj if omin > 0.3 and o["area"] >= 0.2 * rec["area"]]
        feat_thickness = min(t_cands)
        h_feat = max(0.35, min(base_maxh * 0.4, feat_thickness * 0.65))
        total_small_area = sum(f["area"] for f in refined_small_faces)
        h_feat = max(h_feat, math.sqrt(2.5 * total_small_area / 2500.0))

        for f_rec in refined_small_faces:
            idx = f_rec["index"]
            prev_h = face_maxh_map.get(idx)
            if prev_h is None or h_feat < prev_h:
                face_maxh_map[idx] = h_feat

        cand_pts = [rec["center"].tolist()]
        for o, _ in adj:
            cand_pts.append(o["center"].tolist())
            for edge in o["face"].edges:
                if float(edge.mass) > 0.1:
                    ec = edge.center
                    cand_pts.append([float(ec.x), float(ec.y), float(ec.z)])
        for pt in cand_pts:
            if len(feat_pts) >= max_feat_pts:
                break
            if not any(math.dist(pt, q[:3]) < h_feat * 0.45 and q[3] <= h_feat * 1.05 for q in feat_pts):
                feat_pts.append((float(pt[0]), float(pt[1]), float(pt[2]), float(h_feat)))

    if face_maxh_map:
        all_small_area = sum(solid_info["faces"][fi]["area"] for fi in face_maxh_map)
        h_budget_floor = math.sqrt(2.5 * all_small_area / 2500.0)
        for fi in list(face_maxh_map.keys()):
            if face_maxh_map[fi] < h_budget_floor:
                face_maxh_map[fi] = h_budget_floor
        feat_pts = [(x, y, z, max(h, h_budget_floor)) for (x, y, z, h) in feat_pts]

    hints.extend(feat_pts)
    face_maxh_targets = sorted(face_maxh_map.items())
    return hints, face_maxh_targets


def _select_maxh(solid_info, quality: str, maxh_override=None):
    diag = solid_info["diag"]
    vol = solid_info["volume"]
    surf_area = solid_info["surfaceArea"]
    bb = solid_info["bbox"]
    dims = sorted([bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2]])
    t_est = min(2.0 * vol / max(surf_area, 1e-6), max(dims[0], 1e-6))

    if maxh_override is not None and float(maxh_override) > 0.0:
        return float(maxh_override), 2.0, 0.4, None

    if quality == "fast":
        h_diag, curv_safety, grading, target_dofs, thin_mult = diag / 14.0, 1.5, 0.5, 35_000.0, 1.45
    elif quality == "fine":
        h_diag, curv_safety, grading, target_dofs, thin_mult = diag / 34.0, 2.5, 0.3, 145_000.0, 0.75
    else:
        h_diag, curv_safety, grading, target_dofs, thin_mult = diag / 22.0, 2.0, 0.4, 75_000.0, 1.15

    if t_est < diag / 8.0:
        target_tets = max(400.0, target_dofs / 6.5)
        h_vol = (vol / (0.118 * target_tets)) ** (1.0 / 3.0)
        h_surf = math.sqrt(1.5 * surf_area / (0.433 * target_tets))
        h_floor = max(h_vol, h_surf, 0.35)
        h = min(h_diag, max(t_est * thin_mult, h_floor))
        closeedgefac = 1.0 if quality != "fast" else None
        thin_grading = min(grading, 0.35) if quality == "standard" else grading
        return h, curv_safety, thin_grading, closeedgefac

    return h_diag, curv_safety, grading, None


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
    """Precompute exact order-2 skin-inclusive 5-point Lobatto quadrature points & volume weights per tet.

    Places 4 slightly pulled-back vertices (a = 0.005) plus the tet centroid with exact order-2 positive
    weights so outer bending fibers are evaluated directly on thin sections without singular vertex bloat.
    """
    a_pull = 0.005
    b_pull = 1.0 - 3.0 * a_pull
    # Solve w_v * (b^2 + 3 a^2) + (1 - 4 w_v) / 16 = 1/10 for exact quadratic integration.
    w_v = (3.0 / 80.0) / (b_pull * b_pull + 3.0 * a_pull * a_pull - 0.25)
    w_c = 1.0 - 4.0 * w_v
    ir_tet = ngs.IntegrationRule(
        [
            (a_pull, a_pull, a_pull),
            (b_pull, a_pull, a_pull),
            (a_pull, b_pull, a_pull),
            (a_pull, a_pull, b_pull),
            (0.25, 0.25, 0.25),
        ],
        [w_v / 6.0, w_v / 6.0, w_v / 6.0, w_v / 6.0, w_c / 6.0],
    )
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

    # Map each pulled-back vertex GP (slots 0..3) to its nearest mesh vertex index; centroid slot 4 -> -1.
    el_verts = np.array([[v.nr for v in el.vertices] for el in mesh.Elements(ngs.VOL)], dtype=np.int32)
    vert_pts = np.array([mesh[v].point for v in mesh.vertices], dtype=np.float64)
    gp_vert_idx = np.full((n_tet, len(ir_tet)), -1, dtype=np.int32)
    if n_tet > 0:
        el_v_pts = vert_pts[el_verts]
        v_gp_pts = gp_coords.reshape(n_tet, len(ir_tet), 3)[:, :4, :]
        d2 = np.sum((v_gp_pts[:, :, None, :] - el_v_pts[:, None, :, :]) ** 2, axis=3)
        gp_vert_idx[:, :4] = np.take_along_axis(el_verts, np.argmin(d2, axis=2), axis=1)
    gp_vert_idx = gp_vert_idx.reshape(-1)
    gp_tet_idx = np.repeat(np.arange(n_tet, dtype=np.int32), len(ir_tet))

    return {
        "mipsVol": mips_vol,
        "gpCoords": gp_coords,
        "gpWeights": gp_weights,
        "gpCount": int(len(gp_coords)),
        "gpElementH": gp_element_h,
        "tetH": tet_h,
        "nGpPerTet": len(ir_tet),
        "gpVertIdx": gp_vert_idx,
        "gpTetIdx": gp_tet_idx,
    }


def build_or_get_mesh(step_file, solid_index, expected_bbox, quality, hints, max_dofs, maxh_override=None, face_maxh_targets=()):
    """Load STEP solid, mesh with curved P2 tetrahedra, and cache mesh & quadrature data."""
    t0 = time.perf_counter()
    step_hash = _file_sha256(step_file)
    hints_key = tuple((round(x, 2), round(y, 2), round(z, 2), round(h, 3)) for x, y, z, h in sorted(hints))
    fmaxh_key = tuple((int(fi), round(float(h), 3)) for fi, h in sorted(face_maxh_targets))
    exp_key = tuple(round(float(v), 2) for v in expected_bbox) if expected_bbox is not None else None
    mesh_key = (
        step_hash,
        solid_index,
        exp_key,
        quality,
        round(float(maxh_override), 4) if maxh_override else None,
        hints_key,
        fmaxh_key,
        # A mesh is as coarse as its budget made it: neither a coarser nor a finer one is another budget's.
        int(max_dofs),
    )

    cached = _MESH_CACHE.get(mesh_key)
    if cached is not None:
        _MESH_CACHE.move_to_end(mesh_key)
        return cached, mesh_key, True, 0.0

    solid_info = load_step_solid(step_file, solid_index, expected_bbox)
    maxh, curv_safety, grading, closeedgefac = _select_maxh(solid_info, quality, maxh_override=maxh_override)

    def _generate_curved_mesh(cur_maxh, cur_curv, cur_grading, cur_close, local_scale):
        # Netgen keeps a face's cap between meshes of the same solid: begin from none.
        for f_info in solid_info["faces"]:
            f_info["face"].maxh = 1e99
        for fi, fh in face_maxh_targets:
            if 0 <= int(fi) < len(solid_info["faces"]):
                solid_info["faces"][int(fi)]["face"].maxh = float(fh) * local_scale
        geo = occ.OCCGeometry(solid_info["solid"])
        mp_kw = {"maxh": cur_maxh, "grading": cur_grading, "curvaturesafety": cur_curv}
        if cur_close is not None:
            mp_kw["closeedgefac"] = cur_close
        mp = ngmeshing.MeshingParameters(**mp_kw)
        for hx, hy, hz, hh in hints:
            mp.RestrictH(hx, hy, hz, hh * local_scale)
        try:
            ngm = geo.GenerateMesh(mp=mp)
        except Exception as exc:
            raise FeaRefusal("mesh_failed", f"Netgen volume meshing failed: {exc}")
        m = ngs.Mesh(ngm)
        if m.ne == 0 or m.nv == 0:
            raise FeaRefusal("mesh_failed", "Netgen generated an empty tetrahedral mesh.")
        # Curve boundary and adjacent volume elements to true quadratic P2 geometry.
        m.Curve(2)
        return m, 3 * (m.nv + m.nedge)

    mesh, ndof = _generate_curved_mesh(maxh, curv_safety, grading, closeedgefac, 1.0)

    # Thin fillets and close edges can take an ordinary part past the budget: mesh the body coarser before refusing.
    # An explicit maxh is a refinement check, which a coarser mesh would falsify.
    coarsened_from = None
    if ndof > max_dofs and maxh_override is None:
        full_dofs, coarsest, local_scale = int(ndof), min(solid_info["diag"] / 4.0, maxh * MAX_BODY_COARSENING), 1.0
        for attempt in range(COARSEN_ATTEMPTS):
            factor = max(1.25, (ndof / (0.75 * max_dofs)) ** (1.0 / 3.0))
            maxh = max(maxh, min(coarsest, maxh * factor))
            curv_safety = max(0.8, curv_safety * 0.65)
            # Where it is loaded and held is what the stress is read by: that stays as asked till the body alone does not do.
            # So does the grading: elements that grow faster from a load outgrow a small patch of it.
            if attempt == COARSEN_ATTEMPTS - 1:
                local_scale = min(MAX_LOCAL_COARSENING, factor)
                grading = max(grading, 0.7)
            mesh, ndof = _generate_curved_mesh(maxh, curv_safety, grading, None, local_scale)
            if ndof <= max_dofs:
                coarsened_from = full_dofs
                break

    # Check DOF budget BEFORE assembling stiffness matrices so we never OOM.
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
        "coarsenedFrom": coarsened_from,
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
    mesh_limit = 1 if ndof > _LARGE_DOF_THRESHOLD else MESH_CACHE_LIMIT
    _cache_put(_MESH_CACHE, mesh_key, entry, mesh_limit)
    return entry, mesh_key, False, mesh_ms


def _unit_vec(vec):
    if vec is None or len(vec) != 3:
        return None
    arr = np.asarray(vec, dtype=np.float64)
    nl = float(np.linalg.norm(arr))
    return (arr / nl) if nl > 1e-9 else None


def _match_single_face_target(faces, diag, center, normal=None, area=None, bbox=None):
    """Find best matching OCC B-rep face by bbox/centroid/area (works on ring faces and bores)."""
    c_vec = np.asarray(center, dtype=np.float64)
    n_vec = _unit_vec(normal)
    has_bbox = bbox is not None and len(bbox) == 6
    t_bb = [float(v) for v in bbox] if has_bbox else None
    t_area = float(area) if (area is not None and float(area) > 0.0) else None

    bbox_tol = max(1.5, 0.04 * diag)
    center_tol = max(1.5, 0.04 * diag)
    vtx = None
    best_rec = None
    best_score = float("inf")

    for rec in faces:
        # Never require occ_face.Distance(center) <= tol because ring faces have centroids in empty space.
        # Conversely, build123d Face.center() returns parametric UV midpoint on cylinders (on the wall, R away
        # from OCC's axis center-of-mass), so accept when bbox agrees and center lies inside/near the face bbox.
        d_center = float(np.linalg.norm(rec["center"] - c_vec))
        d_bbox = 0.0
        if has_bbox:
            d_bbox = _bbox_dist(rec["bbox"], t_bb)
            if d_bbox > bbox_tol:
                continue
            fb = rec["bbox"]
            in_fb = (
                (fb[0] - center_tol) <= c_vec[0] <= (fb[3] + center_tol)
                and (fb[1] - center_tol) <= c_vec[1] <= (fb[4] + center_tol)
                and (fb[2] - center_tol) <= c_vec[2] <= (fb[5] + center_tol)
            )
            if d_center > center_tol and not in_fb:
                continue
        else:
            if d_center > center_tol:
                if rec.get("isPlanar"):
                    continue
                if vtx is None:
                    vtx = occ.Vertex((float(c_vec[0]), float(c_vec[1]), float(c_vec[2])))
                if float(rec["face"].Distance(vtx)) > center_tol:
                    continue

        area_pen = 0.0
        if t_area is not None:
            area_pen = abs(rec["area"] - t_area) / max(rec["area"], t_area, 1e-6)
            if area_pen > 0.35:
                continue
        # Check normal alignment ONLY on planar faces; curved faces/bores have undefined centroid normals.
        n_pen = 0.0
        if rec.get("isPlanar") and n_vec is not None and rec["normal"] is not None:
            dot = float(np.dot(rec["normal"], n_vec))
            if abs(dot) < 0.92:
                continue
            # Prefer same-sign outward normal over opposite parallel face on thin plates.
            n_pen = max(0.0, 1.0 - dot) * 0.5
        c_term = (d_center / max(diag, 1.0)) * (1.5 if rec.get("isPlanar") else 0.25)
        score = (d_bbox / max(diag, 1.0)) * 6.0 + area_pen * 2.5 + c_term + n_pen
        if score < best_score:
            best_score = score
            best_rec = rec

    return best_rec


def _match_surface_point_face(faces, bnd_meta, diag, point, normal=None, tol=None):
    """Strictly match a surface point (e.g. parsed from @x,y,z) that lies directly on a B-rep face."""
    p_vec = np.asarray(point, dtype=np.float64)
    n_vec = _unit_vec(normal)
    vtx = occ.Vertex((float(p_vec[0]), float(p_vec[1]), float(p_vec[2])))
    dist_tol = float(tol) if tol is not None else max(0.25, min(0.6, 0.004 * diag))

    el_centers = bnd_meta["elCenters"]
    el_normals = bnd_meta["elNormals"]
    el_by_mat = bnd_meta["elByMat"]

    best_rec = None
    best_score = float("inf")
    for rec in faces:
        d_surf = float(rec["face"].Distance(vtx))
        if d_surf > dist_tol:
            continue
        n_pen = 0.0
        if n_vec is not None:
            if rec.get("isPlanar") and rec["normal"] is not None:
                dot = float(np.dot(rec["normal"], n_vec))
                if dot < 0.75:
                    continue
                n_pen = max(0.0, 1.0 - dot) * 0.5
            else:
                idxs = el_by_mat.get(rec["name"]) or []
                if idxs:
                    sub_pts = el_centers[idxs]
                    sub_nrm = el_normals[idxs]
                    dists = np.linalg.norm(sub_pts - p_vec[None, :], axis=1)
                    near = dists <= max(dist_tol * 2.0, float(dists.min()) + diag * 0.03)
                    max_dot = float(np.max(sub_nrm[near] @ n_vec))
                    if max_dot < 0.35:
                        continue
                    n_pen = max(0.0, 1.0 - max_dot) * 0.5
        d_center = float(np.linalg.norm(rec["center"] - p_vec))
        score = (d_surf / max(diag, 1.0)) * 8.0 + (d_center / max(diag, 1.0)) * 0.2 + n_pen
        if score < best_score:
            best_score = score
            best_rec = rec
    return best_rec


def _match_contact_box(faces, diag, bbox):
    """Match all OCC B-rep faces touching a bought-part contact bounding box."""
    x0, y0, z0, x1, y1, z1 = [float(v) for v in bbox]
    if x1 < x0:
        x0, x1 = x1, x0
    if y1 < y0:
        y0, y1 = y1, y0
    if z1 < z0:
        z0, z1 = z1, z0
    # Pad zero-thickness dimensions so OCC Box is always a valid solid.
    bx0, bx1 = (x0 - 5e-4, x1 + 5e-4) if (x1 - x0) < 1e-3 else (x0, x1)
    by0, by1 = (y0 - 5e-4, y1 + 5e-4) if (y1 - y0) < 1e-3 else (y0, y1)
    bz0, bz1 = (z0 - 5e-4, z1 + 5e-4) if (z1 - z0) < 1e-3 else (z0, z1)

    contact_box = occ.Box(occ.Pnt(bx0, by0, bz0), occ.Pnt(bx1, by1, bz1))
    touch_tol = max(0.35, min(1.5, 0.004 * diag))
    bore_tol = max(0.65, min(1.8, 0.006 * diag))
    clip_pad = min(0.12, 0.002 * diag)
    clip_box = [x0 - clip_pad, y0 - clip_pad, z0 - clip_pad, x1 + clip_pad, y1 + clip_pad, z1 + clip_pad]

    contained = []
    clipped_cand = []
    for rec in faces:
        # Use radial clearance tolerance for curved/cylindrical bores (e.g. Ø3.24 screw shank in Ø4.2 hole)
        # while keeping planar clip matching strictly tight.
        c_tol = bore_tol if (not rec.get("isPlanar")) else touch_tol
        # Fast AABB rejection before exact B-rep distance.
        fb = rec["bbox"]
        if (
            fb[3] < x0 - c_tol
            or fb[0] > x1 + c_tol
            or fb[4] < y0 - c_tol
            or fb[1] > y1 + c_tol
            or fb[5] < z0 - c_tol
            or fb[2] > z1 + c_tol
        ):
            continue
        d_box = float(rec["face"].Distance(contact_box))
        if d_box > c_tol:
            continue
        # Faces fully inside the inflated contact box (e.g. screw bore wall, countersink cone)
        # match as full faces; larger intersecting walls/plates clip cleanly to the tight clip box.
        if (
            fb[0] >= x0 - c_tol
            and fb[1] >= y0 - c_tol
            and fb[2] >= z0 - c_tol
            and fb[3] <= x1 + c_tol
            and fb[4] <= y1 + c_tol
            and fb[5] <= z1 + c_tol
        ):
            contained.append(rec)
        elif d_box <= clip_pad:
            clipped_cand.append(rec)

    # Filter out phantom clipped contacts on planar faces where the contact box either sits solely
    # on the inward side of the face (e.g. a flush shank ending at a plate underside) or is a shaft
    # passing straight through a contained bore whose square AABB corners poke outside the circular hole.
    clipped = []
    for rec in clipped_cand:
        if rec.get("isPlanar") and rec.get("normal") is not None:
            n = rec["normal"]
            c = rec["center"]
            s_vals = [
                (px - c[0]) * n[0] + (py - c[1]) * n[1] + (pz - c[2]) * n[2]
                for px in (x0, x1)
                for py in (y0, y1)
                for pz in (z0, z1)
            ]
            s_min, s_max = min(s_vals), max(s_vals)
            if (s_max - s_min) > clip_pad and s_max <= clip_pad:
                continue
            if contained:
                touching_c = [cr for cr in contained if float(cr["face"].Distance(rec["face"])) <= clip_pad]
                if touching_c:
                    u_bb = [
                        min(cr["bbox"][0] for cr in touching_c),
                        min(cr["bbox"][1] for cr in touching_c),
                        min(cr["bbox"][2] for cr in touching_c),
                        max(cr["bbox"][3] for cr in touching_c),
                        max(cr["bbox"][4] for cr in touching_c),
                        max(cr["bbox"][5] for cr in touching_c),
                    ]
                    axes_perp = [ax for ax in range(3) if abs(float(n[ax])) < 0.7]
                    if axes_perp and all(
                        (b_min >= u_bb[ax] - clip_pad) and (b_max <= u_bb[ax + 3] + clip_pad)
                        for ax, b_min, b_max in ((0, x0, x1), (1, y0, y1), (2, z0, z1))
                        if ax in axes_perp
                    ):
                        continue
        clipped.append(rec)

    return contained, clipped, clip_box


def _match_contact_cylinder(faces, diag, cyl, axial_bounds=None):
    """Match all OCC B-rep faces touching an axially-symmetric cylindrical contact band."""
    ax = int(cyl["axis"])
    t0, t1 = (1, 2) if ax == 0 else ((0, 2) if ax == 1 else (0, 1))
    center = [float(v) for v in cyl["center"]]
    cu, cv = center[t0], center[t1]
    r = float(cyl["radius"])
    lo, hi = float(cyl["min"]), float(cyl["max"])
    if hi < lo:
        lo, hi = hi, lo
    ax_lo, ax_hi = (min(lo, float(axial_bounds[0])), max(hi, float(axial_bounds[1]))) if axial_bounds is not None else (lo, hi)
    # Pad zero-height disks so OCC Cylinder is always a valid solid.
    c_lo, c_h = (lo - 5e-4, 1e-3) if (hi - lo) < 1e-3 else (lo, hi - lo)
    base_pt = list(center)
    base_pt[ax] = c_lo
    axis_dir = (occ.X, occ.Y, occ.Z)[ax]
    contact_cyl = occ.Cylinder(occ.Pnt(base_pt[0], base_pt[1], base_pt[2]), axis_dir, r=max(r, 1e-3), h=c_h)

    touch_tol = max(0.35, min(1.5, 0.004 * diag))
    bore_tol = max(0.65, min(1.8, 0.006 * diag))
    clip_pad = min(0.12, 0.002 * diag)

    c_bb = [0.0] * 6
    c_bb[ax], c_bb[ax + 3] = lo, hi
    c_bb[t0], c_bb[t0 + 3] = cu - r, cu + r
    c_bb[t1], c_bb[t1 + 3] = cv - r, cv + r

    contained = []
    clipped_cand = []
    for rec in faces:
        is_curved = not rec.get("isPlanar")
        c_tol = bore_tol if is_curved else touch_tol
        fb = rec["bbox"]
        if (
            fb[3] < c_bb[0] - c_tol
            or fb[0] > c_bb[3] + c_tol
            or fb[4] < c_bb[1] - c_tol
            or fb[1] > c_bb[4] + c_tol
            or fb[5] < c_bb[2] - c_tol
            or fb[2] > c_bb[5] + c_tol
        ):
            continue
        d_cyl = float(rec["face"].Distance(contact_cyl))
        if d_cyl > c_tol:
            continue
        # For curved bore faces touched by multi-band shanks (e.g. unthreaded neck + threaded tip),
        # check transverse containment against this band and axial containment against the full fastener span.
        c_ax_lo = ax_lo if is_curved else lo
        c_ax_hi = ax_hi if is_curved else hi
        if (
            fb[t0] >= c_bb[t0] - c_tol
            and fb[t0 + 3] <= c_bb[t0 + 3] + c_tol
            and fb[t1] >= c_bb[t1] - c_tol
            and fb[t1 + 3] <= c_bb[t1 + 3] + c_tol
            and fb[ax] >= c_ax_lo - c_tol
            and fb[ax + 3] <= c_ax_hi + c_tol
        ):
            contained.append(rec)
        elif d_cyl <= clip_pad:
            clipped_cand.append(rec)

    clipped = []
    for rec in clipped_cand:
        if rec.get("isPlanar") and rec.get("normal") is not None:
            n = rec["normal"]
            c = rec["center"]
            n_ax = float(n[ax])
            n_perp = math.hypot(float(n[t0]), float(n[t1]))
            s_c_lo = (lo - float(c[ax])) * n_ax + (cu - float(c[t0])) * float(n[t0]) + (cv - float(c[t1])) * float(n[t1])
            s_c_hi = (hi - float(c[ax])) * n_ax + (cu - float(c[t0])) * float(n[t0]) + (cv - float(c[t1])) * float(n[t1])
            s_min = min(s_c_lo, s_c_hi) - r * n_perp
            s_max = max(s_c_lo, s_c_hi) + r * n_perp
            if (s_max - s_min) > clip_pad and s_max <= clip_pad:
                continue
            if contained:
                touching_c = [cr for cr in contained if float(cr["face"].Distance(rec["face"])) <= clip_pad]
                if touching_c:
                    u_bb = [
                        min(cr["bbox"][0] for cr in touching_c),
                        min(cr["bbox"][1] for cr in touching_c),
                        min(cr["bbox"][2] for cr in touching_c),
                        max(cr["bbox"][3] for cr in touching_c),
                        max(cr["bbox"][4] for cr in touching_c),
                        max(cr["bbox"][5] for cr in touching_c),
                    ]
                    axes_perp = [a for a in range(3) if abs(float(n[a])) < 0.7]
                    if axes_perp and all(
                        (c_bb[a] >= u_bb[a] - clip_pad) and (c_bb[a + 3] <= u_bb[a + 3] + clip_pad)
                        for a in axes_perp
                    ):
                        continue
        clipped.append(rec)

    clip_cyl = {
        "axis": ax,
        "center": center,
        "radius": r + 0.05,
        "min": lo - clip_pad,
        "max": hi + clip_pad,
    }
    return contained, clipped, clip_cyl


def _local_surface_normal(rec, bnd_meta, p_vec):
    if rec.get("isPlanar") and rec["normal"] is not None:
        return rec["normal"]
    idxs = bnd_meta["elByMat"].get(rec["name"]) or []
    if not idxs:
        return None
    sub_pts = bnd_meta["elCenters"][idxs]
    dists = np.linalg.norm(sub_pts - p_vec[None, :], axis=1)
    k_near = idxs[int(np.argmin(dists))]
    return _unit_vec(bnd_meta["elNormals"][k_near])


def _match_point_patch(faces, bnd_meta, diag, point, normal=None, radius=None):
    """Match a surface point (+ optional normal, radius) to OCC face(s) and ALWAYS return a circular patch."""
    p_vec = np.asarray(point, dtype=np.float64)
    n_vec = _unit_vec(normal)
    used_default_radius = False
    if radius is not None and float(radius) > 0.0:
        r_val = float(radius)
    else:
        r_val = _default_point_radius(diag)
        used_default_radius = True

    vtx = occ.Vertex((float(p_vec[0]), float(p_vec[1]), float(p_vec[2])))
    # Point must actually touch or lie close to the solid surface (refuse points in empty space).
    surf_tol = max(1.5, 0.02 * diag)
    reach_tol = max(surf_tol, r_val)

    dists_all = [(float(rec["face"].Distance(vtx)), rec) for rec in faces]
    min_d = min(d for d, _ in dists_all)
    if min_d > surf_tol:
        return [], None, False

    el_centers = bnd_meta["elCenters"]
    el_normals = bnd_meta["elNormals"]
    el_by_mat = bnd_meta["elByMat"]

    def face_agrees_with_normal(rec, ref_n):
        if ref_n is None:
            return True
        if rec.get("isPlanar") and rec["normal"] is not None:
            return float(np.dot(rec["normal"], ref_n)) >= 0.5
        idxs = el_by_mat.get(rec["name"]) or []
        if not idxs:
            return True
        sub_pts = el_centers[idxs]
        sub_nrm = el_normals[idxs]
        dists = np.linalg.norm(sub_pts - p_vec[None, :], axis=1)
        near = dists <= max(reach_tol * 1.5, float(dists.min()) + diag * 0.03)
        return bool(np.any((sub_nrm[near] @ ref_n) > 0.35))

    # When no explicit normal is given, infer outward normal from the touched face(s) so a
    # circular patch on a thin plate does not bleed onto the opposite face across thickness.
    touch_tol = min_d + max(0.15, 0.002 * diag)
    touched = [rec for d, rec in dists_all if d <= touch_tol]
    ref_normal = n_vec
    if ref_normal is None and len(touched) == 1:
        ref_normal = _local_surface_normal(touched[0], bnd_meta, p_vec)

    matched = []
    for d, rec in dists_all:
        if d > reach_tol:
            continue
        if n_vec is not None:
            if not face_agrees_with_normal(rec, n_vec):
                continue
        elif d > touch_tol and ref_normal is not None:
            if not face_agrees_with_normal(rec, ref_normal):
                continue
        matched.append(rec)

    if not matched:
        return [], None, False

    patch = {"kind": "circle", "point": p_vec, "normal": n_vec, "radius": r_val}
    return matched, patch, used_default_radius


def _dedup_patches(patches):
    seen = set()
    out = []
    for p in patches:
        f_key = tuple(sorted(p["faces"]))
        if p["kind"] == "box":
            key = ("box", f_key, tuple(round(float(v), 4) for v in p["bbox"]))
        elif p["kind"] == "cylinder":
            key = (
                "cylinder",
                f_key,
                int(p["axis"]),
                tuple(round(float(v), 4) for v in p["center"]),
                round(float(p["radius"]), 4),
                round(float(p["min"]), 4),
                round(float(p["max"]), 4),
            )
        else:
            key = (
                "circle",
                f_key,
                tuple(round(float(v), 4) for v in p["point"]),
                round(float(p["radius"]), 4),
            )
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def resolve_bc_target(item, mesh_entry, mesh_face_lookup, is_clamp: bool):
    """Resolve a clamp or force spec to matched OCC B-rep face names and localized patches."""
    faces = mesh_entry["solidInfo"]["faces"]
    diag = mesh_entry["diagMm"]
    bnd_meta = mesh_entry["bndMeta"]
    by_name = {rec["name"]: rec for rec in faces}
    code = "unmatched_clamp" if is_clamp else "unmatched_load"
    kind_s = "Clamp" if is_clamp else "Force"
    label = item.get("label") or item.get("id")

    full_faces = set()
    patches = []
    warnings = []

    item_radius_raw = item.get("radius")
    item_radius = float(item_radius_raw) if (item_radius_raw is not None and float(item_radius_raw) > 0.0) else None
    item_point = item.get("point") if (item.get("point") is not None and len(item["point"]) == 3) else None

    def add_face_match(rec, r_eff, center_hint, single_face_context: bool):
        if r_eff is not None and r_eff > 0.0:
            p_center = np.asarray(center_hint, dtype=np.float64)
            if single_face_context and item_point is not None:
                v_pt = occ.Vertex((float(item_point[0]), float(item_point[1]), float(item_point[2])))
                if float(rec["face"].Distance(v_pt)) <= max(1.0, 0.02 * diag):
                    p_center = np.asarray(item_point, dtype=np.float64)
            patches.append(
                {
                    "kind": "circle",
                    "faces": [rec["name"]],
                    "point": p_center,
                    "normal": None,
                    "radius": float(r_eff),
                }
            )
        else:
            full_faces.add(rec["name"])

    face_ids = item.get("faceIds") or []
    regions = item.get("regions") or []

    # 1. faceIds: exact OCC names ("f_0") or exact staged viewport IDs ("m3@x,y,z").
    # Never fall back to bare prefix `m3` after a rebuild; match stale @x,y,z strictly as a surface point.
    for fid in face_ids:
        fid_s = str(fid).strip()
        if not fid_s:
            raise FeaRefusal(code, f"{kind_s} '{label}' contains an empty faceId.")
        if fid_s in by_name:
            rec = by_name[fid_s]
            add_face_match(rec, item_radius, rec["center"], single_face_context=(len(face_ids) == 1))
            continue
        meta = mesh_face_lookup.get(fid_s)
        if meta is not None and meta.get("center") is not None:
            rec = _match_single_face_target(
                faces, diag, meta["center"], normal=meta.get("normal"), area=meta.get("area"), bbox=meta.get("bbox")
            )
            if rec is None:
                raise FeaRefusal(
                    code,
                    f"{kind_s} '{label}' faceId '{fid_s}' matched 0 B-rep faces on the target solid.",
                )
            add_face_match(rec, item_radius, meta["center"], single_face_context=(len(face_ids) == 1))
            continue
        parsed_c = _parse_faceid_center(fid_s)
        if parsed_c is not None:
            rec = _match_surface_point_face(faces, bnd_meta, diag, parsed_c, normal=item.get("normal"))
            if rec is None:
                raise FeaRefusal(
                    code,
                    f"{kind_s} '{label}' stale faceId '{fid_s}' matched 0 B-rep faces at its recorded coordinates.",
                )
            add_face_match(rec, item_radius, parsed_c, single_face_context=(len(face_ids) == 1))
            continue
        raise FeaRefusal(
            code,
            f"{kind_s} '{label}' faceId '{fid_s}' matched 0 B-rep faces on the target solid.",
        )

    # 2. Structured regions (kind: "face" | "point" | "contact") — every sub-region must match.
    for r_idx, reg in enumerate(regions):
        if not isinstance(reg, dict):
            raise FeaRefusal(code, f"{kind_s} '{label}' region #{r_idx} is malformed.")
        kind = reg.get("kind", "face")
        center = reg.get("center")
        r_reg_raw = reg.get("radius")
        r_eff = float(r_reg_raw) if (r_reg_raw is not None and float(r_reg_raw) > 0.0) else item_radius

        if kind == "face":
            if center is None or len(center) != 3:
                raise FeaRefusal(code, f"{kind_s} '{label}' face region #{r_idx} is missing a 3D center.")
            rec = _match_single_face_target(
                faces, diag, center, normal=reg.get("normal"), area=reg.get("area"), bbox=reg.get("bbox")
            )
            if rec is None:
                raise FeaRefusal(
                    code,
                    f"{kind_s} '{label}' face region #{r_idx} matched 0 B-rep faces on the target solid.",
                )
            add_face_match(rec, r_eff, center, single_face_context=(len(regions) == 1))
        elif kind == "contact":
            cyl_list, box_list = _contact_region_primitives(reg)
            if cyl_list or box_list:
                any_hit = False
                reg_bb = reg.get("bbox")
                for cyl in cyl_list:
                    ax = cyl["axis"]
                    if reg_bb is not None and len(reg_bb) == 6:
                        ax_bounds = (float(reg_bb[ax]), float(reg_bb[ax + 3]))
                    else:
                        same_ax = [c for c in cyl_list if c["axis"] == ax]
                        ax_bounds = (min(c["min"] for c in same_ax), max(c["max"] for c in same_ax))
                    contained, clipped, clip_cyl = _match_contact_cylinder(faces, diag, cyl, axial_bounds=ax_bounds)
                    if contained or clipped:
                        any_hit = True
                    for rec in contained:
                        full_faces.add(rec["name"])
                    if clipped:
                        patches.append(
                            {
                                "kind": "cylinder",
                                "faces": [r["name"] for r in clipped],
                                **clip_cyl,
                            }
                        )
                for sub_bb in box_list:
                    contained, clipped, clip_box = _match_contact_box(faces, diag, sub_bb)
                    if contained or clipped:
                        any_hit = True
                    for rec in contained:
                        full_faces.add(rec["name"])
                    if clipped:
                        patches.append(
                            {
                                "kind": "box",
                                "faces": [r["name"] for r in clipped],
                                "bbox": clip_box,
                            }
                        )
                if not any_hit:
                    raise FeaRefusal(
                        code,
                        f"{kind_s} '{label}' contact region #{r_idx} matched 0 B-rep faces on the target solid.",
                    )
            elif center is not None and len(center) == 3:
                recs, patch, used_def = _match_point_patch(
                    faces, bnd_meta, diag, center, normal=reg.get("normal") or item.get("normal"), radius=r_eff
                )
                if not recs or patch is None:
                    raise FeaRefusal(
                        code,
                        f"{kind_s} '{label}' contact region #{r_idx} matched 0 B-rep faces on the target solid.",
                    )
                patches.append({"faces": [r["name"] for r in recs], **patch})
                if used_def:
                    warnings.append(
                        f"{kind_s} '{label}' applied as a localized circular patch "
                        f"(default radius {patch['radius']:.2f} mm; specify radius=... to override)."
                    )
            else:
                raise FeaRefusal(code, f"{kind_s} '{label}' contact region #{r_idx} is missing bbox and center.")
        elif kind == "point":
            if center is None or len(center) != 3:
                raise FeaRefusal(code, f"{kind_s} '{label}' point region #{r_idx} is missing a 3D center.")
            recs, patch, used_def = _match_point_patch(
                faces, bnd_meta, diag, center, normal=reg.get("normal") or item.get("normal"), radius=r_eff
            )
            if not recs or patch is None:
                raise FeaRefusal(
                    code,
                    f"{kind_s} '{label}' point region #{r_idx} matched 0 B-rep faces on the target solid.",
                )
            patches.append({"faces": [r["name"] for r in recs], **patch})
            if used_def:
                warnings.append(
                    f"{kind_s} '{label}' applied as a localized circular patch "
                    f"(default radius {patch['radius']:.2f} mm; specify radius=... to override)."
                )
        else:
            raise FeaRefusal("invalid_input", f"{kind_s} '{label}' has unsupported region kind '{kind}'.")

    # 3. Point-only target (e.g. UI anchor-moved force) when neither faceIds nor regions were provided.
    if not face_ids and not regions and item_point is not None:
        recs, patch, used_def = _match_point_patch(
            faces, bnd_meta, diag, item_point, normal=item.get("normal"), radius=item_radius
        )
        if not recs or patch is None:
            raise FeaRefusal(
                code,
                f"{kind_s} '{label}' point matched 0 B-rep faces on the target solid.",
            )
        patches.append({"faces": [r["name"] for r in recs], **patch})
        if used_def:
            warnings.append(
                f"{kind_s} '{label}' applied as a localized circular patch "
                f"(default radius {patch['radius']:.2f} mm; specify radius=... to override)."
            )

    patches = _dedup_patches(patches)
    all_face_names = sorted(full_faces | {fn for p in patches for fn in p["faces"]})
    if not all_face_names:
        raise FeaRefusal(
            code,
            f"{kind_s} '{label}' matched 0 B-rep faces on the target solid.",
        )

    return {
        "fullFaces": sorted(full_faces),
        "patches": patches,
        "allFaces": all_face_names,
        "warnings": warnings,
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
    clamp_warnings = []
    for cl in clamps:
        target = resolve_bc_target(cl, mesh_entry, mesh_face_lookup, is_clamp=True)
        clamp_warnings.extend(target["warnings"])
        axes = _parse_clamp_axes(cl.get("axes"))
        full_set = set(target["fullFaces"])
        patches = target["patches"]

        matched_dofs_set = set()
        matched_faces_set = set()
        matched_area = 0.0

        def pt_in_box(pt, bb):
            return bb[0] <= pt[0] <= bb[3] and bb[1] <= pt[1] <= bb[4] and bb[2] <= pt[2] <= bb[5]

        def pt_in_cyl(pt, cp):
            ax = int(cp["axis"])
            t0, t1 = (1, 2) if ax == 0 else ((0, 2) if ax == 1 else (0, 1))
            w = pt[ax]
            if w < cp["min"] or w > cp["max"]:
                return False
            c = cp["center"]
            du = pt[t0] - c[t0]
            dv = pt[t1] - c[t1]
            return (du * du + dv * dv) <= (cp["radius"] * cp["radius"])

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
                if patch["kind"] in ("box", "cylinder"):
                    in_fn = (lambda pt, _p=patch: pt_in_box(pt, _p["bbox"])) if patch["kind"] == "box" else (lambda pt, _p=patch: pt_in_cyl(pt, _p))
                    v_nrs = [v.nr for v in el.vertices]
                    v_in = [in_fn(vert_coords[vn]) for vn in v_nrs]
                    c_in = in_fn(el_centers[k])
                    if not (any(v_in) or c_in):
                        continue
                    matched_faces_set.add(mat)
                    in_frac = (sum(1 for b in v_in if b) + (1 if c_in else 0)) / 4.0
                    matched_area += float(el_areas[k]) * max(in_frac, 0.25)
                    for idx_v, v in enumerate(el.vertices):
                        if v_in[idx_v] or c_in:
                            vdofs = fes.GetDofNrs(v)
                            for ax in axes:
                                free[vdofs[ax]] = False
                                matched_dofs_set.add(vdofs[ax])
                    for e in el.edges:
                        e_vs = [mesh[ev].point for ev in mesh[e].vertices]
                        mid = 0.5 * (np.asarray(e_vs[0]) + np.asarray(e_vs[1]))
                        if in_fn(mid) or c_in:
                            edofs = fes.GetDofNrs(e)
                            for ax in axes:
                                free[edofs[ax]] = False
                                matched_dofs_set.add(edofs[ax])
                else:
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

    # Track vertices with all 3 translational DOFs fixed (rigid clamps, not 1-axis symmetry sliders).
    clamped_vert_mask = np.zeros(mesh.nv, dtype=bool)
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
            fx_c = not free_np[vdofs[0]]
            fy_c = not free_np[vdofs[1]]
            fz_c = not free_np[vdofs[2]]
            if fx_c and fy_c and fz_c:
                clamped_vert_mask[vn] = True
            if fx_c:
                rows.append((1.0, 0.0, 0.0, 0.0, rz, -ry))
            if fy_c:
                rows.append((0.0, 1.0, 0.0, -rz, 0.0, rx))
            if fz_c:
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
    return fes, free, free_np, clamp_sig, clamp_summaries, clamp_warnings, clamped_vert_mask


def _check_footprint(label, mesh, faces, ind, radius: float, area: float):
    """Refuse a load whose round patch is lost in the elements of a coarsened mesh."""
    across = float(ngs.Integrate(ind * ngs.specialcf.mesh_size, mesh, ngs.BND, definedon=faces, order=COARSE_FOOTPRINT_ORDER)) / area if area > 1e-6 else math.inf
    if across <= MAX_FOOTPRINT_ELEMENT * radius:
        return
    raise FeaRefusal(
        "solver_limit",
        f"The part is too large to solve in full, and a mesh coarse enough does not resolve force '{label}', "
        f"{radius:g} mm in radius. Give it a larger radius, or solve a smaller piece of the part.",
    )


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
    force_warnings = []
    total_applied_vec = np.zeros(3, dtype=np.float64)

    for fc in forces:
        target = resolve_bc_target(fc, mesh_entry, mesh_face_lookup, is_clamp=False)
        force_warnings.extend(target["warnings"])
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
        full_set = set(full_faces)
        patches = target["patches"]

        area_total = 0.0
        patch_terms = []
        if full_faces:
            bnd_full = "|".join(full_faces)
            a_full = float(ngs.Integrate(ngs.CF(1.0), mesh, ngs.BND, definedon=mesh.Boundaries(bnd_full), order=4))
            if a_full <= 1e-6:
                raise FeaRefusal(
                    "unmatched_load",
                    f"Force '{fc.get('label') or fc.get('id')}' full-face target integrated to 0 mm^2.",
                )
            area_total += a_full
            patch_terms.append((bnd_full, ngs.CF(1.0), 4))

        patch_order = COARSE_FOOTPRINT_ORDER if mesh_entry["coarsenedFrom"] else 6
        per_face_inds = {}
        for patch in patches:
            p_faces = [fn for fn in patch["faces"] if fn not in full_set]
            if not p_faces:
                continue
            if patch["kind"] == "box":
                bx0, by0, bz0, bx1, by1, bz1 = patch["bbox"]
                ind = (
                    ngs.IfPos(x - bx0, 1.0, 0.0)
                    * ngs.IfPos(bx1 - x, 1.0, 0.0)
                    * ngs.IfPos(y - by0, 1.0, 0.0)
                    * ngs.IfPos(by1 - y, 1.0, 0.0)
                    * ngs.IfPos(z - bz0, 1.0, 0.0)
                    * ngs.IfPos(bz1 - z, 1.0, 0.0)
                )
            elif patch["kind"] == "cylinder":
                coords = (x, y, z)
                ax = int(patch["axis"])
                t0, t1 = (1, 2) if ax == 0 else ((0, 2) if ax == 1 else (0, 1))
                u_c, v_c, w_c = coords[t0], coords[t1], coords[ax]
                cu, cv = float(patch["center"][t0]), float(patch["center"][t1])
                r_eff = float(patch["radius"])
                w_lo, w_hi = float(patch["min"]), float(patch["max"])
                ind = (
                    ngs.IfPos(r_eff * r_eff - ((u_c - cu) ** 2 + (v_c - cv) ** 2), 1.0, 0.0)
                    * ngs.IfPos(w_c - w_lo, 1.0, 0.0)
                    * ngs.IfPos(w_hi - w_c, 1.0, 0.0)
                )
            else:
                px, py, pz = patch["point"]
                r = patch["radius"]
                ind = ngs.IfPos(r * r - ((x - px) ** 2 + (y - py) ** 2 + (z - pz) ** 2), 1.0, 0.0)
                if patch["normal"] is not None:
                    nx, ny, nz = patch["normal"]
                    ndot = n_cf[0] * nx + n_cf[1] * ny + n_cf[2] * nz
                    ind = ind * ngs.IfPos(ndot - 0.35, 1.0, 0.0)
            if patch["kind"] in ("box", "cylinder"):
                for fn in p_faces:
                    a_fn_p = float(ngs.Integrate(ind, mesh, ngs.BND, definedon=mesh.Boundaries(fn), order=6))
                    if a_fn_p > 1e-3:
                        per_face_inds.setdefault(fn, []).append(ind)
            else:
                bnd_p = "|".join(p_faces)
                a_p = float(ngs.Integrate(ind, mesh, ngs.BND, definedon=mesh.Boundaries(bnd_p), order=patch_order))
                if mesh_entry["coarsenedFrom"]:
                    _check_footprint(fc.get("label") or fc.get("id"), mesh, mesh.Boundaries(bnd_p), ind, float(r), a_p)
                if a_p <= 1e-6:
                    raise FeaRefusal(
                        "unmatched_load",
                        f"Force '{fc.get('label') or fc.get('id')}' localized patch integrated to 0 mm^2 on matched B-rep faces.",
                    )
                for fn in p_faces:
                    per_face_inds.setdefault(fn, []).append(ind)

        for fn, inds in per_face_inds.items():
            if len(inds) == 1:
                ind_u = inds[0]
            else:
                acc = inds[0]
                for other in inds[1:]:
                    acc = acc + other
                ind_u = ngs.IfPos(acc - 0.5, 1.0, 0.0)
            a_fn = float(ngs.Integrate(ind_u, mesh, ngs.BND, definedon=mesh.Boundaries(fn), order=patch_order))
            if a_fn > 1e-6:
                area_total += a_fn
                patch_terms.append((fn, ind_u, patch_order))

        if area_total <= 1e-6 or not patch_terms:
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
                "matchedFaces": len(full_set | set(per_face_inds.keys())),
                "matchedAreaMm2": round(area_total, 3),
                "magnitudeN": round(f_mag, 4),
            }
        )

    return force_vecs, force_summaries, total_applied_vec, force_warnings


def _get_or_factor_stiffness(mesh_key, mesh_entry, fes, free, free_np, clamp_sig, nu: float):
    """Assemble and factor unit-modulus (E = 1 MPa) stiffness matrix K_unit(nu) with bounded RSS cache."""
    fkey = (mesh_key, round(nu, 6), clamp_sig)
    cached = _FACTOR_CACHE.get(fkey)
    if cached is not None:
        _FACTOR_CACHE.move_to_end(fkey)
        return cached, True, 0.0, 0.0

    # Evict BEFORE assembling/factoring so peak RSS never holds extra Cholesky factors simultaneously.
    ndof = int(mesh_entry["ndof"])
    has_large_cached = any(int(v.get("ndof", 0)) > _LARGE_DOF_THRESHOLD for v in _FACTOR_CACHE.values())
    max_entries = 1 if (ndof > _LARGE_DOF_THRESHOLD or has_large_cached) else _FACTOR_CACHE_MAX
    _evict_cache_to(_FACTOR_CACHE, max_entries - 1)

    t_a0 = time.perf_counter()
    u, v = fes.TrialFunction(), fes.TestFunction()
    mu_unit = 1.0 / (2.0 * (1.0 + nu))
    lam_unit = nu / ((1.0 + nu) * (1.0 - 2.0 * nu))
    eps_u = 0.5 * (ngs.Grad(u) + ngs.Grad(u).trans)
    eps_v = 0.5 * (ngs.Grad(v) + ngs.Grad(v).trans)
    a = ngs.BilinearForm(fes, symmetric=True)
    a += (2.0 * mu_unit * ngs.InnerProduct(eps_u, eps_v) + lam_unit * ngs.div(u) * ngs.div(v)) * ngs.dx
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
        "ndof": ndof,
        "fes": fes,
        "free": free,
        "freeNp": free_np,
        "aUnitMat": a.mat,
        "invUnit": inv,
        "muUnit": mu_unit,
        "lamUnit": lam_unit,
        "rbVecs": rb_vecs,
    }
    _cache_put(_FACTOR_CACHE, fkey, entry, 1 if ndof > _LARGE_DOF_THRESHOLD else _FACTOR_CACHE_MAX)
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


def _evaluate_orientation(sig6: np.ndarray, gp_weights: np.ndarray, normal, yield_z: float, shear_z: float, ref_ratio_xy: float, label: str, q_design: float):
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
    tension_design = _weighted_quantile(sn_pos, gp_weights, q_design)
    shear_design = _weighted_quantile(tau, gp_weights, q_design)
    idx_design = _weighted_quantile(inter_idx_arr, gp_weights, q_design)
    ref_ratio_z = min(99.0, 1.0 / max(idx_design, 1e-6))
    ref_ratio = min(ref_ratio_xy, ref_ratio_z)
    return (
        {
            "label": label,
            "normal": [round(nx, 4), round(ny, 4), round(nz, 4)],
            "interlayerTensionMpa": round(tension_design, 4),
            "interlayerShearMpa": round(shear_design, 4),
            "interactionIndex": round(idx_design, 4),
            "referenceRatio": round(ref_ratio, 3),
            "recommended": False,
        },
        inter_idx_arr,
        ref_ratio_z,
    )


def _solve_single_pass(
    req,
    mat,
    mat_warnings,
    mesh_face_lookup,
    quality: str,
    max_dofs: int,
    timeout_s: float,
    include_fields: bool,
    maxh_override=None,
    extra_hints=None,
):
    t_start = time.perf_counter()
    step_file = req.get("stepFile")
    solid_index = req.get("stepSolidIndex")
    expected_bbox = req.get("expectedBbox")
    clamps = req.get("clamps") or []
    forces = req.get("forces") or []
    print_settings = req.get("printSettings") if isinstance(req.get("printSettings"), dict) else {}
    limits = req.get("limits") if isinstance(req.get("limits"), dict) else {}

    # Inspect cached solid topology to collect patch and small-feature refinement hints before meshing.
    solid_probe = _get_solid_info_cached(step_file, solid_index, expected_bbox)
    hints, face_maxh_targets = _collect_refinement_hints(
        clamps, forces, solid_probe, mesh_face_lookup, quality, maxh_override=maxh_override
    )
    if extra_hints:
        hints = list(hints) + list(extra_hints)

    mesh_entry, mesh_key, mesh_hit, mesh_ms = build_or_get_mesh(
        step_file,
        solid_index,
        expected_bbox,
        quality,
        hints,
        max_dofs,
        maxh_override=maxh_override,
        face_maxh_targets=face_maxh_targets,
    )
    if (time.perf_counter() - t_start) > timeout_s:
        raise FeaRefusal("solver_limit", f"Meshing exceeded time budget ({timeout_s:.1f}s).")

    fes, free, free_np, clamp_sig, clamp_summaries, clamp_warnings, clamped_vert_mask = build_clamps_and_check_constraints(
        clamps, mesh_entry, mesh_face_lookup
    )
    force_vecs, force_summaries, _, force_warnings = assemble_force_rhs(forces, fes, mesh_entry, mesh_face_lookup)

    E = float(mat["E_mpa"])
    nu = float(mat["nu"])
    f_entry, factor_hit, assemble_ms, factor_ms = _get_or_factor_stiffness(
        mesh_key, mesh_entry, fes, free, free_np, clamp_sig, nu
    )
    if (time.perf_counter() - t_start) > timeout_s:
        raise FeaRefusal("solver_limit", f"Factorization exceeded time budget ({timeout_s:.1f}s).")

    t_s0 = time.perf_counter()
    a_unit_mat = f_entry["aUnitMat"]
    inv_unit = f_entry["invUnit"]
    mu = E * f_entry["muUnit"]
    lam = E * f_entry["lamUnit"]
    inv_E = 1.0 / E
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
        gfu.vec.data = inv_unit * f_vec
        gfu.vec.data *= inv_E
        u_np = gfu.vec.FV().NumPy()
        if not np.all(np.isfinite(u_np)):
            raise FeaRefusal("underconstrained", "Solver produced non-finite displacements (singular system).")
        # Verify positive strain energy for non-zero free RHS.
        rhs_free_norm = float(np.linalg.norm(f_vec.FV().NumPy()[free_np]))
        if rhs_free_norm > 1e-12:
            res_f = f_vec.CreateVector()
            res_f.data = a_unit_mat * gfu.vec
            res_f.data *= E
            res_f.data -= f_vec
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
    res_tot.data = a_unit_mat * u_tot_vec
    res_tot.data *= E
    res_tot.data -= f_tot_vec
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

    warnings = list(mat_warnings) + clamp_warnings + force_warnings
    coarsened = None
    if mesh_entry["coarsenedFrom"]:
        coarsened = (
            f"Mesh made coarser to fit the solver's budget: {mesh_entry['ndof']:,} degrees of freedom of the "
            f"{mesh_entry['coarsenedFrom']:,} it asked for. "
            "Stress may read low at small fillets, at corners and right beside small loads."
        )
        warnings.append(coarsened)
    if print_settings.get("mode") == "printed":
        warnings.append(
            "Solved with homogeneous solid linear-elastic stiffness; 3D-printed shell/infill "
            "compliance is not yet modeled or validated."
        )
    if force_err_pct > 0.1 or moment_err_pct > 0.1:
        warnings.append(
            f"Reaction balance drift exceeded 0.1% (force {force_err_pct:.3f}%, moment {moment_err_pct:.3f}%)."
        )

    # Transfer pulled-back vertex GPs sitting 0.005*h from a rigidly fixed 3-DOF clamp vertex
    # onto their own tet's interior centroid GP to conserve exact volume while avoiding artificial
    # Dirichlet-Neumann Poisson lock-in at the rigid clamp edge.
    gp_vert_idx = vol_meta["gpVertIdx"]
    gp_tet_idx = vol_meta["gpTetIdx"]
    n_gp_tet = int(vol_meta.get("nGpPerTet", 5))
    clamped_gp = (gp_vert_idx >= 0) & clamped_vert_mask[np.maximum(gp_vert_idx, 0)]
    if np.any(clamped_gp):
        gp_weights = vol_meta["gpWeights"].copy()
        clamped_idx = np.where(clamped_gp)[0]
        centroid_idx = gp_tet_idx[clamped_idx] * n_gp_tet + (n_gp_tet - 1)
        np.add.at(gp_weights, centroid_idx, gp_weights[clamped_idx])
        keep_mask = ~clamped_gp
        gp_weights = gp_weights[keep_mask]
        gp_coords = vol_meta["gpCoords"][keep_mask]
        gp_tet_idx_kept = gp_tet_idx[keep_mask]
        gp_stresses = gp_stresses[:, keep_mask, :]
        gp_disps = gp_disps[:, keep_mask, :]
        gp_count = int(gp_weights.shape[0])
    else:
        gp_weights = vol_meta["gpWeights"]
        gp_coords = vol_meta["gpCoords"]
        gp_tet_idx_kept = gp_tet_idx

    # Combined stress & displacement across all forces (linear superposition).
    comb_gp_sig = gp_stresses.sum(axis=0)
    comb_gp_disp = gp_disps.sum(axis=0)
    comb_surf_disp = surf_disps.sum(axis=0)
    total_w = float(gp_weights.sum())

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

    # Volume-weighted effective stress statistics: whole-body p99.5 plus physical 0.15 mm^3 hot-region cutoff.
    eff_sig = _effective_stress_array(comb_gp_sig, bool(mat["brittle"]))
    p995 = _weighted_quantile(eff_sig, gp_weights, 0.995)
    q_design = 1.0 - min(0.005, HOT_REGION_VOL_MM3 / max(total_w, 1e-6))
    hot_region_eff = _weighted_quantile(eff_sig, gp_weights, q_design)
    p95 = _weighted_quantile(eff_sig, gp_weights, 0.95)
    i_peak = int(np.argmax(eff_sig))
    peak_stress = float(eff_sig[i_peak])
    peak_at = gp_coords[i_peak].tolist()
    peak_disp = comb_gp_disp[i_peak].tolist()
    design_stress = max(p995, hot_region_eff)
    limit_mpa = float(mat["limitMpa"])
    yield_xy = float(mat["yieldXyMpa"])
    ref_ratio_xy = min(99.0, limit_mpa / max(design_stress, 1e-6))

    peak_gp_w = float(gp_weights[i_peak])
    spike_base = p995 if peak_gp_w >= 0.8 * HOT_REGION_VOL_MM3 else hot_region_eff
    singularity_suspected = bool(
        (peak_stress / max(spike_base, 1e-6)) > 2.2 and peak_stress > max(3.0, 0.12 * yield_xy)
    )
    tet_h_arr = vol_meta["tetH"]
    peak_tet_idx = int(gp_tet_idx_kept[i_peak]) if len(gp_tet_idx_kept) > 0 else 0
    peak_local_h = float(tet_h_arr[peak_tet_idx]) if len(tet_h_arr) > 0 else float(mesh_entry["hMm"])

    # Print orientation ranking (for printed polymers), evaluated at q_design so small overloaded features count.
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
            o_rec, idx_arr, rz = _evaluate_orientation(
                comb_gp_sig, gp_weights, nvec, yield_z, shear_z, ref_ratio_xy, lbl, q_design
            )
            if abs(float(np.dot(np.asarray(o_rec["normal"], dtype=np.float64), active_n))) >= 0.999:
                o_rec["current"] = True
            evals.append((o_rec, idx_arr, rz))
            orientations.append(o_rec)

        orientations.sort(key=lambda o: (o["interactionIndex"], -o["referenceRatio"], o["label"]))
        orientations[0]["recommended"] = True
        best_orientation = dict(orientations[0])

        # Evaluate active print orientation to determine governing limiting mode & overloaded volume.
        act_rec, act_idx_arr, act_rz = _evaluate_orientation(
            comb_gp_sig, gp_weights, active_n, yield_z, shear_z, ref_ratio_xy, "Active", q_design
        )
        overloaded_mask = overloaded_mask | (act_idx_arr > 1.0)
        if act_rz < ref_ratio_xy:
            ref_ratio = act_rz
            if (act_rec["interlayerTensionMpa"] / yield_z) >= (act_rec["interlayerShearMpa"] / shear_z):
                limiting_mode = "interlayer_tension"
            else:
                limiting_mode = "interlayer_shear"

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

    metrics_out = {
        "maxDeflectionMm": round(max_defl_mm, 6),
        "maxDeflectionAt": _round_vec(max_defl_at, 4),
        "p995StressMpa": round(p995, 4),
        "hotRegionStressMpa": round(hot_region_eff, 4),
        "p95StressMpa": round(p95, 4),
        "peakStressMpa": round(peak_stress, 4),
        "designStressMpa": round(design_stress, 4),
        "peakAt": _round_vec(peak_at, 4),
        "peakDisp": _round_vec(peak_disp, 6),
        "singularitySuspected": singularity_suspected,
        "refinementChecked": False,
        "referenceRatio": round(ref_ratio, 4),
        "referenceRatioXy": round(ref_ratio_xy, 4),
        "limitingMode": limiting_mode,
        "overloadedPct": round(overloaded_pct, 3),
        "yieldsAtScale": round(ref_ratio, 4),
        "maxDeflectionLimitMm": round(max_defl_limit, 4),
        "deflectionWithinTarget": defl_ok,
        "autoExaggerate": round(auto_exag, 2),
    }
    if limits.get("requiredSafetyFactor") is not None:
        metrics_out["requiredSafetyFactor"] = round(float(limits["requiredSafetyFactor"]), 4)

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
        "metrics": metrics_out,
        "orientations": orientations,
        "bestOrientation": best_orientation,
        "clamps": clamp_summaries,
        "forces": force_summaries,
        "warnings": warnings,
        "coarsened": coarsened,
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
        "_peakLocalH": min(peak_local_h, float(mesh_entry["maxh"])),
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
        mesh_face_lookup = _load_face_lookup(req.get("meshFile"), req.get("facesFile"), body)

        res = _solve_single_pass(
            req, mat, mat_warnings, mesh_face_lookup, quality, max_dofs, timeout_s, include_fields, maxh_override=maxh_override
        )
        maxh_used = res.pop("_maxhUsed")
        peak_local_h = res.pop("_peakLocalH")

        if check_refinement:
            m0 = res["metrics"]
            diag_mm = float(res["meshStats"]["diagMm"])
            pk_at = m0["peakAt"]
            h_peak_ref = max(peak_local_h * 0.42, diag_mm * 0.004)
            peak_hint = [(float(pk_at[0]), float(pk_at[1]), float(pk_at[2]), float(h_peak_ref))]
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
                    maxh_override=maxh_used * 0.72,
                    extra_hints=peak_hint,
                )
                fine_res.pop("_maxhUsed", None)
                fine_res.pop("_peakLocalH", None)
                m1 = fine_res["metrics"]
                disp_change = abs(m1["maxDeflectionMm"] - m0["maxDeflectionMm"]) / max(m1["maxDeflectionMm"], 1e-9)
                p995_change = abs(m1["p995StressMpa"] - m0["p995StressMpa"]) / max(m1["p995StressMpa"], 1e-9)
                design_change = abs(m1["designStressMpa"] - m0["designStressMpa"]) / max(m1["designStressMpa"], 1e-9)
                peak_growth = (m1["peakStressMpa"] - m0["peakStressMpa"]) / max(m0["peakStressMpa"], 1e-9)
                m0["refinementChecked"] = True
                if disp_change < 0.05 and p995_change < 0.10 and peak_growth > 0.20:
                    m0["singularitySuspected"] = True
                    m0["refinementStatus"] = "confirmed_singularity"
                    if m0["hotRegionStressMpa"] > m0["p995StressMpa"] * 1.15:
                        stress_advice = (
                            f"Governing hot-region ({HOT_REGION_VOL_MM3:g} mm³) stress is "
                            f"{m0['designStressMpa']:.2f} MPa (whole-body p99.5 is {m0['p995StressMpa']:.2f} MPa); "
                            "add a fillet at the peak rather than trusting raw corner stress."
                        )
                    else:
                        stress_advice = (
                            f"Governing design stress is {m0['designStressMpa']:.2f} MPa; "
                            "add a fillet at the peak rather than trusting raw corner stress."
                        )
                    note = (
                        f"Mesh refinement check confirmed a stress singularity: raw peak grew "
                        f"{peak_growth * 100.0:.1f}% while deflection shifted {disp_change * 100.0:.2f}% "
                        f"and p99.5 shifted {p995_change * 100.0:.2f}%. {stress_advice}"
                    )
                    m0["refinementNote"] = note
                    res["warnings"].append(note)
                elif disp_change < 0.05 and p995_change < 0.10 and design_change < 0.10 and abs(peak_growth) < 0.12:
                    m0["singularitySuspected"] = False
                    m0["refinementStatus"] = "converged"
                    m0["refinementNote"] = (
                        f"Mesh refinement check converged (deflection shifted {disp_change * 100.0:.2f}%, "
                        f"p99.5 shifted {p995_change * 100.0:.2f}%, design stress shifted {design_change * 100.0:.1f}%, "
                        f"peak shifted {peak_growth * 100.0:+.1f}%); no singularity confirmed."
                    )
                else:
                    m0["singularitySuspected"] = False
                    m0["refinementStatus"] = "not_converged"
                    note = (
                        f"Mesh refinement check did not converge (deflection shifted {disp_change * 100.0:.2f}%, "
                        f"p99.5 shifted {p995_change * 100.0:.2f}%, design stress shifted {design_change * 100.0:.1f}%, "
                        f"peak shifted {peak_growth * 100.0:+.1f}%); rerun at higher quality."
                    )
                    m0["refinementNote"] = note
                    res["warnings"].append(note)
            except FeaRefusal as ref_exc:
                m0["refinementChecked"] = False
                m0["refinementStatus"] = "skipped"
                m0["refinementSkippedReason"] = ref_exc.message
                res["warnings"].append(f"Mesh-refinement check was skipped: {ref_exc.message}")

        if res["metrics"]["singularitySuspected"] and not res["metrics"]["refinementChecked"]:
            m0 = res["metrics"]
            hot_ratio = m0["peakStressMpa"] / max(m0["hotRegionStressMpa"], 1e-6)
            if hot_ratio > 2.2:
                base_lbl, ratio = "hot-region", hot_ratio
            else:
                base_lbl, ratio = "p99.5", m0["peakStressMpa"] / max(m0["p995StressMpa"], 1e-6)
            res["warnings"].append(
                f"Localized stress spike detected (peak/{base_lbl} = {ratio:.2f}x); "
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

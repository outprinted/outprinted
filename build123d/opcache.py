# OCCT operation, query answer, imported STEP and mesh disk caches, deterministic TShape tagging, spline knot
# alignment, patched Shape/Compound/Solid/Mixin3D operations, booleans' inside-out tests made
# once per solid, and chained boolean coalescing.
import ast
import hashlib
import io
import json
import math
import os
import platform
import struct
import sys
import time

import build123d as bd
import build123d.importers as importers_mod
import build123d.topology.composite as comp_mod
import build123d.topology.one_d as one_d
import build123d.topology.shape_core as shape_core
import build123d.topology.three_d as three_d
from OCP.BinTools import BinTools, BinTools_FormatVersion_CURRENT
from OCP.Bnd import Bnd_Box
from OCP.BOPTools import BOPTools_AlgoTools
from OCP.BRep import BRep_Builder
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepAlgoAPI import BRepAlgoAPI_BooleanOperation, BRepAlgoAPI_Common
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire
from OCP.collections import IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher
from OCP.GeomAbs import GeomAbs_BSplineCurve
from OCP.GeomAPI import GeomAPI_Interpolate
from OCP.gp import gp_Identity, gp_Pnt, gp_Trsf
from OCP.TopAbs import TopAbs_COMPOUND, TopAbs_EDGE, TopAbs_FACE, TopAbs_SOLID
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Compound, TopoDS_Iterator, TopoDS_Shape

# In the caches' folder name, so an entry laid out as an earlier runner wrote it is never read as this layout.
_OPCACHE_VER = "v6"
MIN_CACHE_S = 0.004
_PACK_12D = struct.Struct("<12d").pack
_TAG = 16
_ZERO_DIGEST = b"\x00" * _TAG

_uses_select = False
_get_warn_count = lambda: 0  # noqa: E731
project = ""

_tshape_keys = {}  # hash(TShape) -> list[(TShape, 16-byte digest)]
_mem_ops = {}  # 16-byte op digest -> TopoDS_Shape (local frame)
_mem_steps = {}  # 16-byte key -> (meta_dict, leaf_raw_shapes)
# Solids OpenCascade's inside-out test passed, by TShape, orientation and whether its placement
# mirrors it; holding each TShape keeps it alive, and the oldest are let go past _RIGHT_SIDE_OUT_KEPT.
_right_side_out = {}  # (TShape, orientation, mirrored) -> None
_RIGHT_SIDE_OUT_KEPT = 512


def _touch_quiet(path):
    try:
        st = os.stat(path)
        if time.time() - st.st_mtime > 60:
            os.utime(path, None)
    except OSError:
        pass


def _drop_quiet(path):
    try:
        os.unlink(path)
    except OSError:
        pass


class DiskCache:
    """
    Entries of one kind kept on disk across builds, in folders by their key's first
    byte: a magic, each section's length, then the sections. Each is written whole or
    not at all, since another build may be reading it, and one that does not read is
    removed, so the next build that makes it keeps it again.
    """

    def __init__(self, magic, ext, sections):
        self.magic = magic
        self.ext = ext
        self.head = struct.Struct(f"<4s{sections}I")
        self.dir = ""

    def _path(self, key):
        return os.path.join(self.dir, key[:2], key + self.ext)

    def read(self, key, decode):
        """`decode(*sections)` of the entry under the hex `key`; None where none is kept or it does not read."""
        if not self.dir:
            return None
        path = self._path(key)
        if not os.path.isfile(path):
            return None
        try:
            with open(path, "rb") as f:
                data = f.read()
            magic, *lengths = self.head.unpack_from(data)
            if magic != self.magic or self.head.size + sum(lengths) != len(data):
                raise ValueError(f"{path} is not a whole {self.magic.decode()} entry")
            sections = []
            at = self.head.size
            for n in lengths:
                sections.append(data[at : at + n])
                at += n
            value = decode(*sections)
        except Exception:
            _drop_quiet(path)
            return None
        _touch_quiet(path)
        return value

    def write(self, key, sections):
        """Keep the sections `sections()` makes under the hex `key`, made only where none is kept; it makes None for nothing to keep."""
        if not self.dir:
            return
        path = self._path(key)
        if os.path.exists(path):
            return
        tmp = f"{path}.tmp.{os.getpid()}.{os.urandom(4).hex()}"
        try:
            parts = sections()
            if parts is None:
                return
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(tmp, "wb") as f:
                f.write(self.head.pack(self.magic, *(len(p) for p in parts)))
                for p in parts:
                    f.write(p)
            os.replace(tmp, path)
        except Exception:
            _drop_quiet(tmp)


_ops = DiskCache(b"VXOP", ".brep", 2)  # tags, BRep
_steps = DiskCache(b"VXST", ".vxst", 3)  # tree JSON, tags, BRep of its leaves
_values = DiskCache(b"VXVL", ".json", 1)  # a query's answer, as JSON
meshes = DiskCache(b"VXMC", ".vxmesh", 5)  # mesh.py's: surfaces JSON, exact JSON, vertices, corners, faces
_mem_values = {}  # 16-byte key -> a query's answer, as JSON data


def configure(cache_dir, uses_select, get_warn_count, project_key=""):
    """
    Initialize on-disk cache paths and per-build state for this run; `project_key`, the key of what the build may
    read besides main.py (runner.ts spawnProgram), is in the key of every piece kept.py keeps.
    """
    global _uses_select, _get_warn_count, project
    _uses_select = bool(uses_select)
    _get_warn_count = get_warn_count
    project = project_key
    _tshape_keys.clear()
    _mem_ops.clear()
    _mem_steps.clear()
    _mem_values.clear()
    _right_side_out.clear()
    ops_dir = mesh_dir = ""
    if cache_dir:
        ns = hashlib.blake2b(f"{sys.platform}:{platform.machine()}:{bd.__version__}:{_OPCACHE_VER}".encode(), digest_size=6).hexdigest()
        ops_dir = os.path.join(cache_dir, ns, "ops")
        mesh_dir = os.path.join(cache_dir, ns, "mesh")
        try:
            os.makedirs(ops_dir, exist_ok=True)
            os.makedirs(mesh_dir, exist_ok=True)
        except OSError:
            ops_dir = mesh_dir = ""
    _ops.dir = _steps.dir = _values.dir = ops_dir
    meshes.dir = mesh_dir


def _brep_bytes(raw):
    buf = io.BytesIO()
    BinTools.Write_s(raw, buf, False, False, BinTools_FormatVersion_CURRENT)
    return buf.getvalue()


def _brep_shape(blob):
    sh = TopoDS_Shape()
    BinTools.Read_s(sh, io.BytesIO(blob))
    if sh.IsNull():
        raise ValueError("the BRep holds no shape")
    return shape_core.downcast(sh)


def _tags_of(blob):
    if len(blob) % _TAG:
        raise ValueError("the tags end inside one")
    return [blob[i : i + _TAG] for i in range(0, len(blob), _TAG)]


def loc_bytes(loc):
    if loc.IsIdentity():
        return b""
    t = loc.Transformation()
    return _PACK_12D(*(t.Value(r, c) + 0.0 for r in (1, 2, 3) for c in (1, 2, 3, 4)))


def _tshape_get(raw):
    ts = raw.TShape()
    bucket = _tshape_keys.get(hash(ts))
    if bucket is None:
        return None
    for cached_ts, digest in bucket:
        if cached_ts == ts:
            return digest
    return None


def _tshape_put(raw, digest):
    ts = raw.TShape()
    th = hash(ts)
    bucket = _tshape_keys.get(th)
    if bucket is None:
        _tshape_keys[th] = [(ts, digest)]
        return
    for i, (cached_ts, _) in enumerate(bucket):
        if cached_ts == ts:
            bucket[i] = (ts, digest)
            return
    bucket.append((ts, digest))


def _collect_tags(raw, digest, out):
    """Tag untagged nodes in raw deterministically and record every node's 16-byte tag in preorder."""
    if raw is None or raw.IsNull():
        return
    hit = _tshape_get(raw)
    if hit is None:
        tag = digest
        _tshape_put(raw, tag)
    else:
        tag = hit
    out.append(tag)
    if raw.ShapeType() == TopAbs_COMPOUND:
        it = TopoDS_Iterator(raw.Located(TopLoc_Location()))
        idx = 0
        while it.More():
            _collect_tags(it.Value(), hashlib.blake2b(digest + struct.pack("<I", idx), digest_size=16).digest(), out)
            it.Next()
            idx += 1


def _apply_tags(raw, tags, pos=0):
    """Restore saved preorder 16-byte tags onto a freshly loaded TopoDS_Shape."""
    if raw is None or raw.IsNull() or pos >= len(tags):
        return pos
    _tshape_put(raw, tags[pos])
    pos += 1
    if raw.ShapeType() == TopAbs_COMPOUND:
        it = TopoDS_Iterator(raw.Located(TopLoc_Location()))
        while it.More():
            pos = _apply_tags(it.Value(), tags, pos)
            it.Next()
    return pos


def _copy_tags(src_raw, dst_raw):
    if src_raw is None or dst_raw is None or src_raw.IsNull() or dst_raw.IsNull():
        return
    hit = _tshape_get(src_raw)
    if hit is not None and _tshape_get(dst_raw) is None:
        _tshape_put(dst_raw, hit)
    if src_raw.ShapeType() == TopAbs_COMPOUND and dst_raw.ShapeType() == TopAbs_COMPOUND:
        it1 = TopoDS_Iterator(src_raw.Located(TopLoc_Location()))
        it2 = TopoDS_Iterator(dst_raw.Located(TopLoc_Location()))
        while it1.More() and it2.More():
            _copy_tags(it1.Value(), it2.Value())
            it1.Next()
            it2.Next()


def tshape_key(raw):
    if raw is None or raw.IsNull():
        return _ZERO_DIGEST
    hit = _tshape_get(raw)
    if hit is not None:
        return hit
    if raw.ShapeType() == TopAbs_COMPOUND:
        # Compounds can be mutated via BRep_Builder.Add unless explicitly tagged from a cached op.
        h = hashlib.blake2b(b"C", digest_size=16)
        it = TopoDS_Iterator(raw.Located(TopLoc_Location()))
        while it.More():
            h.update(raw_key(it.Value()))
            it.Next()
        return h.digest()
    d = hashlib.blake2b(_brep_bytes(raw.Located(TopLoc_Location())), digest_size=16).digest()
    _tshape_put(raw, d)
    return d


def raw_key(raw):
    if raw is None or raw.IsNull():
        return _ZERO_DIGEST
    h = hashlib.blake2b(tshape_key(raw), digest_size=16)
    h.update(loc_bytes(raw.Location()))
    h.update(bytes((int(raw.Orientation()),)))
    return h.digest()


def make_op_key(*parts):
    h = hashlib.blake2b(digest_size=16)
    for p in parts:
        if isinstance(p, bytes):
            h.update(struct.pack("<I", len(p)))
            h.update(p)
        elif isinstance(p, str):
            b = p.encode("utf-8")
            h.update(struct.pack("<I", len(b)))
            h.update(b)
        elif isinstance(p, bool):
            h.update(b"T" if p else b"F")
        elif isinstance(p, int):
            h.update(struct.pack("<q", p))
        elif isinstance(p, float):
            h.update(struct.pack("<d", p + 0.0))
        elif p is None:
            h.update(b"N")
        else:
            b = repr(p).encode("utf-8")
            h.update(struct.pack("<I", len(b)))
            h.update(b)
        h.update(b"\x1f")
    return h.digest()


def _op_load(key_bytes):
    hit = _mem_ops.get(key_bytes)
    if hit is not None:
        return shape_core.downcast(hit.Located(hit.Location()))

    def decode(tags, brep):
        sh = _brep_shape(brep)
        _apply_tags(sh, _tags_of(tags))
        return sh

    sh = _ops.read(key_bytes.hex(), decode)
    if sh is not None:
        _mem_ops[key_bytes] = sh
        return shape_core.downcast(sh.Located(sh.Location()))
    return sh


def _op_remember(key_bytes, raw_shape, elapsed_s):
    if raw_shape is None or raw_shape.IsNull():
        return
    raw_shape = shape_core.downcast(raw_shape)
    tags = []
    _collect_tags(raw_shape, key_bytes, tags)
    _mem_ops[key_bytes] = shape_core.downcast(raw_shape.Located(raw_shape.Location()))
    if elapsed_s < MIN_CACHE_S:
        return

    def sections():
        brep = _brep_bytes(raw_shape)
        return [b"".join(tags), brep] if brep else None

    _ops.write(key_bytes.hex(), sections)


def _made(make, keep):
    """`make()`, handed to `keep` with the seconds it took unless something warned while it was made."""
    t0 = time.perf_counter()
    w0 = _get_warn_count()
    res = make()
    if _get_warn_count() == w0:
        keep(res, time.perf_counter() - t0)
    return res


def _raw_of(res):
    return None if res is None else res._wrapped


def kept(key_bytes, make, cast=lambda raw: raw, raw=_raw_of):
    """
    What `make()` makes, kept under `key_bytes`: `cast` of the raw shape kept by an
    earlier build or this one, else made now and kept as `raw` of it, once it is a
    shape and nothing warned while it was made.
    """
    hit = _op_load(key_bytes)
    if hit is not None:
        return cast(hit)
    return _made(make, lambda res, elapsed_s: _op_remember(key_bytes, raw(res), elapsed_s))


def load_value(key_bytes):
    """Read a cached JSON value under `key_bytes` without populating on miss."""
    data = _mem_values.get(key_bytes)
    if data is None:
        data = _values.read(key_bytes.hex(), lambda blob: json.loads(blob.decode("utf-8")))
        if data is not None:
            _mem_values[key_bytes] = data
    return data


def remember_value(key_bytes, data, persist=True):
    """Store a JSON-serializable value in memory and optionally on disk."""
    _mem_values[key_bytes] = data
    if persist:
        _values.write(key_bytes.hex(), lambda: [json.dumps(data, separators=(",", ":")).encode("utf-8")])


def kept_value(key_bytes, make, saved, restored):
    """
    What `make()` answers, kept under `key_bytes` as the JSON data `saved` makes
    of it: `restored` of what an earlier build or this one kept, else answered
    now and kept once nothing warned while it was made. A query of shapes no
    setting since changed (a print setting turned, a color) answers at once.
    """
    data = load_value(key_bytes)
    if data is not None:
        return restored(data)

    def keep(res, elapsed_s):
        remember_value(key_bytes, saved(res), elapsed_s >= MIN_CACHE_S)

    return _made(make, keep)


def _file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.digest()


# What a program says of a part by an attribute, which every copy of the part keeps.
MARKS = ("bought", "finish", "press_fit", "one_piece", "print_material", "url", "have", "price", "pack", "specs", "listings", "fixed", "gives_way", "snaps_over", "print_in_place", "support", "pause_z", "made_by")
_VXPT_HEAD = struct.Struct("<4s3I")


def _json_safe(v):
    if isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, (list, tuple, set)):
        items = [_json_safe(x) for x in v]
        return [x for x in items if x is not None]
    if isinstance(v, dict):
        out = {}
        for dk, dv in v.items():
            if not isinstance(dk, str):
                continue
            sv = _json_safe(dv)
            if sv is not None:
                out[dk] = sv
        return out
    return None


def _node_attrs(node):
    attrs = {}
    for k in MARKS:
        v = getattr(node, k, None)
        if v is None:
            continue
        sv = _json_safe(v)
        if sv is not None:
            attrs[k] = sv
    return attrs or None


def _serialize_step_node(node, leaf_shapes):
    label = getattr(node, "label", "") or ""
    col = getattr(node, "color", None)
    color = [float(c) for c in tuple(col)] if col is not None else None
    attrs = _node_attrs(node)
    kids = list(getattr(node, "children", ()))
    if kids:
        trsf = node.location.wrapped.Transformation()
        m = [trsf.Value(r, c) for r in (1, 2, 3) for c in (1, 2, 3, 4)] if trsf.Form() != gp_Identity else None
        out = {"l": label, "c": color, "m": m, "k": [_serialize_step_node(ch, leaf_shapes) for ch in kids]}
    else:
        idx = len(leaf_shapes)
        leaf_shapes.append(shape_core.downcast(node.wrapped))
        out = {"l": label, "c": color, "i": idx}
    if attrs is not None:
        out["a"] = attrs
    return out


def _serialize_step_tree(shape):
    leaf_shapes = []
    meta = _serialize_step_node(shape, leaf_shapes)
    return meta, leaf_shapes


def location_of(values):
    """The location of a placement's twelve numbers, row by row."""
    trsf = gp_Trsf()
    trsf.SetValues(*values)
    return bd.Location(TopLoc_Location(trsf))


def same_shape(raw):
    """The same shape by a handle of its own, which moves alone."""
    return shape_core.downcast(raw.Located(raw.Location()))


def _rebuild_step_node(meta, leaf_shapes):
    if "k" in meta:
        sh = bd.Compound()
        sh.children = [_rebuild_step_node(ch, leaf_shapes) for ch in meta["k"]]
        if meta.get("m"):
            sh.move(location_of(meta["m"]))
    else:
        src = leaf_shapes[meta["i"]]
        # Fresh TopoDS_Shape wrapper sharing immutable TShape so caller mutations never alias cache.
        sh = bd.Shape.cast(same_shape(src))
    sh.label = meta["l"]
    if meta["c"] is not None:
        sh.color = bd.Color(*meta["c"])
    if meta.get("a"):
        for k, v in meta["a"].items():
            setattr(sh, k, v)
    return sh


def _rebuild_step_tree(meta, leaf_shapes):
    root = _rebuild_step_node(meta, leaf_shapes)
    root.parent = None
    return root


def _tagged_leaves(leaf_shapes, tag_seed):
    """The leaf shapes as one compound, as they are written, and the tags of it and of all in it."""
    comp = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(comp)
    for ls in leaf_shapes:
        builder.Add(comp, ls)
    tags = []
    _collect_tags(comp, tag_seed, tags)
    return comp, tags


def _unpack_tree(meta_bytes, tag_bytes, brep_bytes):
    comp = _brep_shape(brep_bytes)
    _apply_tags(comp, _tags_of(tag_bytes))
    leaf_shapes = []
    it = TopoDS_Iterator(comp, False, False)
    while it.More():
        leaf_shapes.append(shape_core.downcast(it.Value()))
        it.Next()
    return json.loads(meta_bytes.decode("utf-8")), leaf_shapes


def write_vxpart(path, shape):
    """Write a build123d shape tree with all metadata and content-keyed TShape tags as binary `.vxpart`."""
    meta, leaf_shapes = _serialize_step_tree(shape)
    comp = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(comp)
    for ls in leaf_shapes:
        builder.Add(comp, ls)
    meta_bytes = json.dumps(meta, separators=(",", ":")).encode("utf-8")
    brep_bytes = _brep_bytes(comp)
    # Seed untagged primitives from the BRep + metadata bytes so distinct shapes never collide on filename.
    seed = hashlib.blake2b(meta_bytes + brep_bytes, digest_size=16).digest()
    tags = []
    _collect_tags(comp, seed, tags)
    tag_bytes = b"".join(tags)
    with open(path, "wb") as f:
        f.write(_VXPT_HEAD.pack(b"VXPT", len(meta_bytes), len(tag_bytes), len(brep_bytes)))
        f.write(meta_bytes)
        f.write(tag_bytes)
        f.write(brep_bytes)


def read_vxpart(path):
    """Read a binary `.vxpart` file into a build123d tree with full metadata and pre-tagged TShapes."""
    vkey = make_op_key("read_vxpart", _file_sha256(path))
    hit = _mem_steps.get(vkey)
    if hit is not None:
        return _rebuild_step_tree(hit[0], hit[1])
    with open(path, "rb") as f:
        data = f.read()
    magic, mlen, tlen, blen = _VXPT_HEAD.unpack_from(data)
    if magic != b"VXPT" or _VXPT_HEAD.size + mlen + tlen + blen != len(data):
        raise ValueError(f"{path} is not a whole VXPT part")
    at = _VXPT_HEAD.size
    meta, leaf_shapes = _unpack_tree(data[at : at + mlen], data[at + mlen : at + mlen + tlen], data[at + mlen + tlen :])
    _mem_steps[vkey] = (meta, leaf_shapes)
    return _rebuild_step_tree(meta, leaf_shapes)


def write_tree(key_bytes, meta, leaf_shapes, persist=True):
    """Tag the `leaf_shapes` by `key_bytes` and keep them under it, with the JSON `meta` that says what they are of."""
    comp, tags = _tagged_leaves(leaf_shapes, key_bytes)
    if not persist:
        return

    def sections():
        brep = _brep_bytes(comp)
        return [json.dumps(meta, separators=(",", ":")).encode("utf-8"), b"".join(tags), brep] if brep else None

    _steps.write(key_bytes.hex(), sections)


def read_tree(key_bytes):
    """The meta and leaf shapes `write_tree` kept under `key_bytes`; None where none are."""
    return _steps.read(key_bytes.hex(), _unpack_tree)


def _step_load(key_bytes):
    hit = _mem_steps.get(key_bytes)
    if hit is not None:
        return _rebuild_step_tree(hit[0], hit[1])

    read = read_tree(key_bytes)
    if read is None:
        return None
    _mem_steps[key_bytes] = read
    return _rebuild_step_tree(*read)


def _step_remember(key_bytes, shape, elapsed_s):
    raw = _raw_of(shape)
    if raw is None or raw.IsNull():
        return
    meta, leaf_shapes = _serialize_step_tree(shape)
    _mem_steps[key_bytes] = (meta, leaf_shapes)
    write_tree(key_bytes, meta, leaf_shapes, elapsed_s >= MIN_CACHE_S)


def _coarse_box(raw):
    box = Bnd_Box()
    BRepBndLib.Add_s(raw, box, False)
    return box


def _solids(raw):
    exp = TopExp_Explorer(raw, TopAbs_SOLID)
    while exp.More():
        yield exp.Current()
        exp.Next()


def _solid_sense(solid):
    loc = solid.Location()
    return (solid.TShape(), int(solid.Orientation()), not loc.IsIdentity() and loc.Transformation().IsNegative())


def _known_right_side_out(solid):
    key = _solid_sense(solid)
    if key not in _right_side_out:
        _right_side_out[key] = None
        if len(_right_side_out) > _RIGHT_SIDE_OUT_KEPT:
            del _right_side_out[next(iter(_right_side_out))]


def _right_side_out_test(solid):
    """Whether OpenCascade's inside-out test passes `solid`, made once per solid, orientation and mirroring."""
    if _solid_sense(solid) in _right_side_out:
        return True
    try:
        if BOPTools_AlgoTools.IsInvertedSolid_s(TopoDS.Solid(solid)):
            return False
    except Exception:
        return False
    _known_right_side_out(solid)
    return True


def _tested_once(operation, raws):
    """Turns a boolean's own inside-out test off where each solid among its operands is known to pass it; whether it did.

    A boolean makes the test (a line from the solid out to infinity, met with each of its faces) of each closed solid
    it is given, the call _right_side_out_test makes, at every boolean the solid is an operand of: 2-5% of the
    builds that cut most. Its oriented-box filter (SetUseOBB) is left off: its boxes cost builds more than the
    pairs they spare, up to 9%.
    """
    if not isinstance(operation, BRepAlgoAPI_BooleanOperation):
        return False
    if not all(_right_side_out_test(solid) for raw in raws for solid in _solids(raw)):
        return False
    operation.SetCheckInverted(False)
    return True


def _align_bspline_wires(objs):
    """Align slightly drifted chord-length knots across closed C2 degree-3 spline sections.

    Used only as a fallback when direct OCCT loft/sweep fails on the original wires,
    re-interpolating sections onto a shared knot vector when drift is within 0.05.
    """
    wires = [o for o in objs if isinstance(o, bd.Wire)]
    if len(wires) < 2 or len(wires) != len(objs):
        return objs
    curves = []
    for w in wires:
        edges = w.edges()
        if len(edges) != 1:
            return objs
        c = BRepAdaptor_Curve(edges[0].wrapped)
        if c.GetType() != GeomAbs_BSplineCurve:
            return objs
        bs = c.BSpline()
        if not bs.IsClosed() or bs.Degree() != 3:
            return objs
        nk = bs.NbKnots()
        if nk < 8:
            return objs
        # Only C2 smooth splines (all interior knot multiplicities == 1); skip sharp corners.
        for i in range(2, nk):
            if bs.Multiplicity(i) != 1:
                return objs
        curves.append(bs)
    nk = curves[0].NbKnots()
    if any(bs.NbKnots() != nk for bs in curves):
        return objs
    k0s = []
    for bs in curves:
        u0, u1 = bs.Knot(1), bs.Knot(nk)
        span = u1 - u0
        if span <= 0:
            return objs
        k0s.append([(bs.Knot(i) - u0) / span for i in range(1, nk + 1)])
    mean_k = [sum(k[i] for k in k0s) / len(k0s) for i in range(nk)]
    max_drift = max(abs(k[i] - mean_k[i]) for k in k0s for i in range(nk))
    if not (1e-6 < max_drift <= 0.05):
        return objs
    pars = one_d.HArray1_double(1, nk)
    for i in range(nk):
        pars.SetValue(i + 1, mean_k[i])
    n_pts = nk - 1
    new_wires = []
    for bs in curves:
        pnts = one_d.HArray1_gp_Pnt(1, n_pts)
        for i in range(n_pts):
            pnts.SetValue(i + 1, bs.Value(bs.Knot(i + 1)))
        interp = GeomAPI_Interpolate(pnts, pars, True, 1e-6)
        interp.Perform()
        if not interp.IsDone():
            return objs
        new_wires.append(bd.Wire(BRepBuilderAPI_MakeWire(BRepBuilderAPI_MakeEdge(interp.Curve()).Edge()).Wire()))
    return new_wires


def install_patches():
    """Patch build123d Shape/Compound/Solid/Mixin3D ops for caching, fast moves, and AABB pruning."""
    if getattr(shape_core, "_cad_patched", False):
        return

    COPY = shape_core.BRepBuilderAPI_Copy

    class Shared:
        def __init__(self, shape):
            self.shape = shape.Located(shape.Location())

        def Shape(self):
            return self.shape

    def keeping(move, itself):
        def moving(self, loc):
            own = {id(n._wrapped) for n in (*self.descendants, *((self,) if itself else ())) if n._wrapped is not None}
            shape_core.BRepBuilderAPI_Copy = lambda shape: COPY(shape) if id(shape) in own else Shared(shape)
            try:
                res = move(self, loc)
            finally:
                shape_core.BRepBuilderAPI_Copy = COPY
            if res is not None and self._wrapped is not None and res._wrapped is not None:
                _copy_tags(self._wrapped, res._wrapped)
            return res

        return moving

    shape_core.Shape.moved = keeping(shape_core.Shape.moved, False)
    shape_core.Shape.located = keeping(shape_core.Shape.located, True)

    _orig_deepcopy = shape_core.Shape.__deepcopy__

    def _tagged_deepcopy(self, memo):
        res = _orig_deepcopy(self, memo)
        if res is not None and self._wrapped is not None and res._wrapped is not None:
            _copy_tags(self._wrapped, res._wrapped)
        return res

    shape_core.Shape.__deepcopy__ = _tagged_deepcopy

    _orig_clean, _orig_and = shape_core.Shape.clean, shape_core.Shape.__and__
    _intersecting = []

    def _attributed(base, res):
        base.copy_attributes_to(res, ["wrapped", "_NodeMixin__children"])
        return res

    def _clean_once(self):
        if _intersecting:
            return self
        if _uses_select or self._wrapped is None or self._wrapped.IsNull():
            return _orig_clean(self)
        return kept(make_op_key("clean", raw_key(self._wrapped)), lambda: _orig_clean(self), lambda hit: _attributed(self, shape_core.Shape.cast(hit)))

    def _and_once(self, other):
        _intersecting.append(self)
        try:
            return _orig_and(self, other)
        finally:
            _intersecting.pop()

    shape_core.Shape.clean = _clean_once
    shape_core.Shape.__and__ = _and_once

    _orig_volume = shape_core.Shape.compute_volume

    # A program that checks its pieces asks their volumes at every build: 120 of them took 2.8 s of a mouse's 7.5.
    def _kept_volume(self):
        if self._wrapped is None or self._wrapped.IsNull():
            return _orig_volume(self)
        return kept_value(make_op_key("volume", raw_key(self._wrapped)), lambda: _orig_volume(self), float, float)

    shape_core.Shape.compute_volume = _kept_volume

    # Cached Shape._bool_op (Cut / Fuse / Common / Splitter).
    _orig_bool_op = shape_core.Shape._bool_op

    def _tested_bool_op(self, args, tools, operation):
        tested = _tested_once(operation, [o._wrapped for o in (*args, *tools) if o._wrapped is not None and not o._wrapped.IsNull()])
        res = _orig_bool_op(self, args, tools, operation)
        # A boolean of solids right side out makes solids right side out.
        if tested and operation.IsDone() and res._wrapped is not None:
            for solid in _solids(res._wrapped):
                _known_right_side_out(solid)
        return res

    def _cached_bool_op(self, args, tools, operation):
        args = list(args)
        tools = list(tools)
        if _uses_select or not args or not tools:
            return _tested_bool_op(self, args, tools, operation)
        arg_raws = [o._wrapped for o in args if o._wrapped is not None]
        tool_raws = [o._wrapped for o in tools if o._wrapped is not None]
        if not arg_raws or not tool_raws:
            return _tested_bool_op(self, args, tools, operation)
        a_keys = b"".join(sorted(raw_key(r) for r in arg_raws))
        t_keys = b"".join(sorted(raw_key(r) for r in tool_raws))
        bkey = make_op_key(
            "bool",
            type(operation).__name__,
            int(operation.Glue()),
            float(operation.FuzzyValue()),
            bool(shape_core.SkipClean.clean),
            a_keys,
            t_keys,
        )

        # As _bool_op makes its result of the raw one: in the highest-order class of its operands, attributed as its first argument.
        def cast(topo_result):
            order_dict = {type(s): type(s).order for s in [self] + args + tools if hasattr(type(s), "order")}
            highest_order = sorted(order_dict.items(), key=lambda item: item[1])[-1]
            base = args[0]
            if isinstance(topo_result, TopoDS_Compound) and highest_order[1] != 4:
                results = shape_core.ShapeList(_attributed(base, highest_order[0].cast(s)) for s in shape_core.get_top_level_topods_shapes(topo_result))
                return _attributed(base, shape_core.Shape.make_composite(results, highest_order[1]))
            return _attributed(base, highest_order[0].cast(topo_result))

        return kept(bkey, lambda: _tested_bool_op(self, args, tools, operation), cast)

    shape_core.Shape._bool_op = _cached_bool_op

    # Skip AABB-disjoint tools in 3D cuts.
    _orig_sub = shape_core.Shape.__sub__

    def _fast_sub(self, other):
        if self._wrapped is not None and not self._wrapped.IsNull() and self._dim == 3 and isinstance(other, (shape_core.Shape, list, tuple)):
            items = [other] if isinstance(other, shape_core.Shape) else other
            if all(isinstance(o, shape_core.Shape) and o._wrapped is not None and not o._wrapped.IsNull() for o in items):
                subs = [shape for o in items for shape in o.get_top_level_shapes()]
                if subs and all(s._wrapped is not None and not s._wrapped.IsNull() and s._dim == 3 for s in subs):
                    sbox = _coarse_box(self._wrapped)
                    kept_subs = [s for s in subs if not sbox.IsOut(_coarse_box(s._wrapped))]
                    if not kept_subs:
                        return self.moved(bd.Location())
                    if len(kept_subs) < len(subs):
                        return self.cut(*kept_subs)
        return _orig_sub(self, other)

    shape_core.Shape.__sub__ = _fast_sub

    # Batched & AABB-filtered Solid-Compound intersection.
    _orig_comp_intersect = comp_mod.Compound._intersect

    def _fast_comp_intersect(self, other, tolerance=1e-6, include_touched=False):
        if include_touched:
            return _orig_comp_intersect(self, other, tolerance, include_touched)
        other_sh = shape_core.Shape.as_shape(other)
        s_elems = [c.moved(c.location.inverse() * c.global_location) for c in self.children] if self.children else list(self)
        if not s_elems:
            return None
        if isinstance(other_sh, comp_mod.Compound):
            o_elems = [c.moved(c.location.inverse() * c.global_location) for c in other_sh.children] if other_sh.children else list(other_sh)
        else:
            o_elems = [other_sh]
        if not o_elems:
            return None
        if all(isinstance(e, bd.Solid) and e._wrapped is not None for e in s_elems) and all(isinstance(e, bd.Solid) and e._wrapped is not None for e in o_elems):
            tol = max(0.0, float(tolerance)) if tolerance is not None else 0.0

            def _box(raw):
                b = _coarse_box(raw)
                if tol > 0.0:
                    b.Enlarge(tol)
                return b

            s_boxes = [_box(e._wrapped) for e in s_elems]
            o_boxes = [_box(e._wrapped) for e in o_elems]
            # Fast single-BOP path when one solid intersects multiple pairwise-disjoint solids (e.g. text letters).
            one = (s_elems, s_boxes, o_elems, o_boxes) if len(s_elems) == 1 else (o_elems, o_boxes, s_elems, s_boxes) if len(o_elems) == 1 else None
            if one is not None:
                (solid,), (box,), many, many_boxes = one
                ov = [(e, b) for e, b in zip(many, many_boxes) if not box.IsOut(b)]
                if not ov:
                    return None
                if all(ov[i][1].IsOut(ov[j][1]) for i in range(len(ov)) for j in range(i + 1, len(ov))):
                    r = solid._bool_op_list((solid,), [x[0] for x in ov], BRepAlgoAPI_Common())
                    if not r:
                        return None

                    # One boolean's pieces come in the order of OpenCascade's maps, by address: put back in
                    # the order of the shapes they are of, as a boolean of each in turn gives them.
                    def place(piece):
                        box = _coarse_box(piece.wrapped)
                        mid = gp_Pnt((box.CornerMin().XYZ() + box.CornerMax().XYZ()) * 0.5)
                        return next((k for k, (_, b) in enumerate(ov) if not b.IsOut(mid)), len(ov)), round(mid.X(), 6), round(mid.Y(), 6), round(mid.Z(), 6)

                    return shape_core.ShapeList(sorted(r.expand(), key=place))
            results = shape_core.ShapeList()
            for i, se in enumerate(s_elems):
                sb = s_boxes[i]
                for j, oe in enumerate(o_elems):
                    if sb.IsOut(o_boxes[j]):
                        continue
                    inter = se._bool_op_list((se,), (oe,), BRepAlgoAPI_Common())
                    if inter:
                        results.extend(inter.expand())
            unique = shape_core.ShapeList()
            seen_u = set()
            for item in results:
                if item not in seen_u:
                    seen_u.add(item)
                    unique.append(item)
            return unique if unique else None
        return _orig_comp_intersect(self, other, tolerance, include_touched)

    comp_mod.Compound._intersect = _fast_comp_intersect

    # Cached loft; try exact user wires first and fall back to knot alignment only if OCCT loft fails.
    _orig_make_loft = three_d._make_loft

    def _loft_with_fallback(objs, solid, ruled):
        try:
            res = _orig_make_loft(objs, solid, ruled)
            if res is not None and not (hasattr(res, "IsNull") and res.IsNull()):
                return res
        except Exception:
            aligned = _align_bspline_wires(objs)
            if aligned is objs:
                raise
            return _orig_make_loft(aligned, solid, ruled)
        aligned = _align_bspline_wires(objs)
        return _orig_make_loft(aligned, solid, ruled) if aligned is not objs else res

    def _cached_make_loft(objs, solid=True, ruled=False):
        objs = list(objs)
        raws = [o.wrapped for o in objs if hasattr(o, "wrapped") and o.wrapped is not None]
        if _uses_select or len(raws) != len(objs) or not raws:
            return _loft_with_fallback(objs, solid, ruled)
        lkey = make_op_key("loft", bool(solid), bool(ruled), b"".join(raw_key(r) for r in raws))
        return kept(lkey, lambda: _loft_with_fallback(objs, solid, ruled), raw=lambda res_raw: res_raw)

    three_d._make_loft = _cached_make_loft

    # Cached Solid.extrude / Solid.revolve / Solid.sweep / Solid.sweep_multi.
    _orig_extrude = three_d.Solid.extrude.__func__

    @classmethod
    def _cached_extrude(cls, obj, direction):
        if _uses_select or not hasattr(obj, "wrapped") or obj.wrapped is None:
            return _orig_extrude(cls, obj, direction)
        d = bd.Vector(direction)
        ekey = make_op_key("extrude", raw_key(obj.wrapped), float(d.X), float(d.Y), float(d.Z))
        return kept(ekey, lambda: _orig_extrude(cls, obj, direction), shape_core.Shape.cast)

    three_d.Solid.extrude = _cached_extrude

    _orig_extrude_taper = three_d.Solid.extrude_taper.__func__

    # LocOpe_DPrism's seam parameters differ run to run, so an uncached tapered solid's BRep
    # bytes, and every key made of them, change with each build of the same inputs.
    @classmethod
    def _cached_extrude_taper(cls, profile, direction, taper, flip_inner=True):
        if _uses_select or not hasattr(profile, "wrapped") or profile.wrapped is None:
            return _orig_extrude_taper(cls, profile, direction, taper, flip_inner)
        d = bd.Vector(direction)
        tkey = make_op_key("extrude_taper", raw_key(profile.wrapped), float(d.X), float(d.Y), float(d.Z), float(taper), bool(flip_inner))
        return kept(tkey, lambda: _orig_extrude_taper(cls, profile, direction, taper, flip_inner), shape_core.Shape.cast)

    three_d.Solid.extrude_taper = _cached_extrude_taper

    _orig_revolve = three_d.Solid.revolve.__func__

    @classmethod
    def _cached_revolve(cls, section, angle, axis, inner_wires=None):
        if _uses_select or not hasattr(section, "wrapped") or section.wrapped is None:
            return _orig_revolve(cls, section, angle, axis, inner_wires)
        iw_keys = b"".join(raw_key(w.wrapped) for w in (inner_wires or ()))
        rkey = make_op_key(
            "revolve",
            raw_key(section.wrapped),
            float(angle),
            float(axis.position.X),
            float(axis.position.Y),
            float(axis.position.Z),
            float(axis.direction.X),
            float(axis.direction.Y),
            float(axis.direction.Z),
            iw_keys,
        )
        return kept(rkey, lambda: _orig_revolve(cls, section, angle, axis, inner_wires), shape_core.Shape.cast)

    three_d.Solid.revolve = _cached_revolve

    _orig_sweep = three_d.Solid.sweep.__func__

    @classmethod
    def _cached_sweep(cls, section, path, inner_wires=None, make_solid=True, is_frenet=False, mode=None, transition=bd.Transition.TRANSFORMED):
        if _uses_select or not hasattr(section, "wrapped") or not hasattr(path, "wrapped"):
            return _orig_sweep(cls, section, path, inner_wires, make_solid, is_frenet, mode, transition)
        m_key = raw_key(mode.wrapped) if hasattr(mode, "wrapped") and mode.wrapped is not None else repr(mode)
        iw_keys = b"".join(raw_key(w.wrapped) for w in (inner_wires or ()))
        skey = make_op_key("sweep", raw_key(section.wrapped), raw_key(path.wrapped), iw_keys, bool(make_solid), bool(is_frenet), m_key, str(transition))
        return kept(skey, lambda: _orig_sweep(cls, section, path, inner_wires, make_solid, is_frenet, mode, transition), shape_core.Shape.cast)

    three_d.Solid.sweep = _cached_sweep

    _orig_sweep_multi = three_d.Solid.sweep_multi.__func__

    def _sweep_multi_with_fallback(cls, prof_list, path, make_solid, is_frenet, binormal):
        try:
            return _orig_sweep_multi(cls, prof_list, path, make_solid, is_frenet, binormal)
        except Exception:
            if not all(isinstance(p, bd.Wire) for p in prof_list):
                raise
            aligned = _align_bspline_wires(prof_list)
            if aligned is prof_list:
                raise
            return _orig_sweep_multi(cls, aligned, path, make_solid, is_frenet, binormal)

    @classmethod
    def _cached_sweep_multi(cls, profiles, path, make_solid=True, is_frenet=False, binormal=None):
        prof_list = list(profiles)
        if _uses_select or not hasattr(path, "wrapped") or not all(hasattr(p, "wrapped") and p.wrapped is not None for p in prof_list):
            return _sweep_multi_with_fallback(cls, prof_list, path, make_solid, is_frenet, binormal)
        b_key = raw_key(binormal.wrapped) if hasattr(binormal, "wrapped") and binormal.wrapped is not None else repr(binormal)
        skey = make_op_key("sweep_multi", b"".join(raw_key(p.wrapped) for p in prof_list), raw_key(path.wrapped), bool(make_solid), bool(is_frenet), b_key)
        return kept(skey, lambda: _sweep_multi_with_fallback(cls, prof_list, path, make_solid, is_frenet, binormal), shape_core.Shape.cast)

    three_d.Solid.sweep_multi = _cached_sweep_multi

    # Cached Mixin3D.fillet & Mixin3D.chamfer keyed by parent shape + TopExp edge indices.
    _orig_fillet = three_d.Mixin3D.fillet

    def _cached_fillet(self, radius, edge_list):
        edges = list(edge_list)
        if _uses_select or self.wrapped is None or not edges or not isinstance(radius, (int, float)):
            return _orig_fillet(self, radius, edges)
        emap = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
        TopExp.MapShapes_s(self.wrapped, TopAbs_EDGE, emap)
        idxs = [emap.FindIndex(e.wrapped) for e in edges]
        if any(i <= 0 for i in idxs):
            return _orig_fillet(self, radius, edges)
        fkey = make_op_key("fillet", raw_key(self.wrapped), float(radius), struct.pack(f"<{len(idxs)}I", *sorted(idxs)))
        return kept(fkey, lambda: _orig_fillet(self, radius, edges), self._make_3d_result)

    three_d.Mixin3D.fillet = _cached_fillet

    _orig_chamfer = three_d.Mixin3D.chamfer

    def _cached_chamfer(self, length, length2, edge_list, face=None):
        edges = list(edge_list)
        if _uses_select or self.wrapped is None or not edges or not isinstance(length, (int, float)) or (length2 is not None and not isinstance(length2, (int, float))):
            return _orig_chamfer(self, length, length2, edges, face)
        emap = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
        TopExp.MapShapes_s(self.wrapped, TopAbs_EDGE, emap)
        idxs = [emap.FindIndex(e.wrapped) for e in edges]
        fidx = 0
        if face is not None:
            fmap = IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher()
            TopExp.MapShapes_s(self.wrapped, TopAbs_FACE, fmap)
            fidx = fmap.FindIndex(face.wrapped)
            if fidx <= 0:
                return _orig_chamfer(self, length, length2, edges, face)
        if any(i <= 0 for i in idxs):
            return _orig_chamfer(self, length, length2, edges, face)
        ckey = make_op_key(
            "chamfer",
            raw_key(self.wrapped),
            float(length),
            None if length2 is None else float(length2),
            fidx,
            struct.pack(f"<{len(idxs)}I", *sorted(idxs)),
        )
        return kept(ckey, lambda: _orig_chamfer(self, length, length2, edges, face), self._make_3d_result)

    three_d.Mixin3D.chamfer = _cached_chamfer

    # Cached Compound.make_text.
    _orig_make_text = comp_mod.Compound.make_text.__func__

    @classmethod
    def _cached_make_text(
        cls,
        txt,
        font_size,
        font="Arial",
        font_path=None,
        font_style=bd.FontStyle.REGULAR,
        text_align=(bd.TextAlign.CENTER, bd.TextAlign.CENTER),
        align=None,
        position_on_path=0.0,
        text_path=None,
        single_line_width=0.0,
    ):
        fp_key = ""
        if font_path is not None:
            fp = os.fspath(font_path)
            try:
                st = os.stat(fp)
                fp_key = f"{os.path.abspath(fp)}:{st.st_size}:{st.st_mtime_ns}"
            except OSError:
                fp_key = str(fp)
        tp_key = raw_key(text_path.wrapped) if text_path is not None and hasattr(text_path, "wrapped") else b""
        tkey = make_op_key(
            "text",
            str(txt),
            float(font_size),
            str(font),
            fp_key,
            str(font_style),
            str(text_align),
            str(align),
            float(position_on_path),
            tp_key,
            float(single_line_width),
        )
        return kept(tkey, lambda: _orig_make_text(cls, txt, font_size, font, font_path, font_style, text_align, align, position_on_path, text_path, single_line_width), cls)

    comp_mod.Compound.make_text = _cached_make_text

    # Cached import_step keyed by file content SHA-256, keeping assembly tree/labels/colors.
    _orig_import_step = importers_mod.import_step

    def _cached_import_step(filename):
        try:
            fp = os.fspath(filename)
        except TypeError:
            return _orig_import_step(filename)
        if not isinstance(fp, (str, bytes)) or not os.path.isfile(fp):
            return _orig_import_step(filename)
        skey = make_op_key("import_step", _file_sha256(fp))
        hit = _step_load(skey)
        if hit is not None:
            return hit
        return _made(lambda: _orig_import_step(filename), lambda res, elapsed_s: _step_remember(skey, res, elapsed_s))

    importers_mod.import_step = _cached_import_step
    bd.import_step = _cached_import_step
    shape_core._cad_patched = True


def _all_3d(shapes):
    return all(isinstance(x, shape_core.Shape) and x._wrapped is not None and not x._wrapped.IsNull() and x._dim == 3 for x in shapes)


# Two bodies, not one shared: errors.py finds a chain's failing operand by these functions' names and their locals
# `acc`, `rest` and `idx`. A multi-tool operation that fails runs again one operand at a time, as written, which
# builds or fails at the operand errors.py names.
def cad_sub(first, *rest):
    """Coalesce chained 3D Shape subtractions (a - b - c) into one multi-tool OCCT Cut."""
    if _all_3d((first, *rest)):
        try:
            return first - list(rest)
        except Exception:
            pass
    acc = first
    for idx, x in enumerate(rest):
        acc = acc - x
    return acc


def cad_add(first, *rest):
    """Coalesce chained 3D Shape additions (a + b + c) into one multi-tool OCCT Fuse."""
    if _all_3d((first, *rest)):
        try:
            return first + list(rest)
        except Exception:
            pass
    acc = first
    for idx, x in enumerate(rest):
        acc = acc + x
    return acc


class ChainBoolRewriter(ast.NodeTransformer):
    """Rewrites left-associative a - b - c and a + b + c chains into multi-arg helpers."""

    def visit_BinOp(self, node):
        if isinstance(node.op, (ast.Sub, ast.Add)):
            op_cls = type(node.op)
            operands = [node.right]
            cur = node.left
            while isinstance(cur, ast.BinOp) and isinstance(cur.op, op_cls):
                operands.append(cur.right)
                cur = cur.left
            if len(operands) >= 2:
                operands.append(cur)
                operands.reverse()
                args = [self.visit(o) for o in operands]
                fn = "_cad_sub" if op_cls is ast.Sub else "_cad_add"
                call = ast.Call(func=ast.Name(id=fn, ctx=ast.Load()), args=args, keywords=[])
                return ast.copy_location(call, node)
        return self.generic_visit(node)

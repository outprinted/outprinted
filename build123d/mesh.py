# Analytic surface extraction, exact volume/center/box, parallel OCCT tessellation, per-solid mesh cache, and VXOB `.objects` writing.
import array
import hashlib
import json
import math
import struct
import time

import numpy as np
from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy, BRepBuilderAPI_NurbsConvert
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepGProp import BRepGProp
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepTools import BRepTools
from OCP.GeomAbs import (
    GeomAbs_BSplineCurve,
    GeomAbs_BSplineSurface,
    GeomAbs_CN,
    GeomAbs_Cone,
    GeomAbs_Cylinder,
    GeomAbs_Plane,
    GeomAbs_Sphere,
    GeomAbs_SurfaceOfExtrusion,
    GeomAbs_SurfaceType,
    GeomAbs_Torus,
)
from OCP.GProp import GProp_GProps
from OCP.IMeshTools import IMeshTools_MeshAlgoType_Delabella, IMeshTools_Parameters
from OCP.ShapeBuild import ShapeBuild_ReShape
from OCP.ShapeUpgrade import ShapeUpgrade_FaceDivideArea
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Compound, TopoDS_Iterator
from OCP.gp import gp_Pnt

CHORD, ANGLE = 0.0005, 0.1
# Bought reference hardware is never sliced or checked for thin print walls; a coarser tessellation tier
# keeps visual smoothness and clearance checks accurate while cutting high-part-count assembly meshes ~5-10x.
BOUGHT_CHORD, BOUGHT_ANGLE = 0.002, 0.35
BOUGHT_MIN_CHORD, BOUGHT_MAX_CHORD = 0.025, 0.12
PACK_F3 = struct.Struct("<fff").pack
# In the mesh cache's keys, so an entry laid out or cut as an earlier runner did is never read as this one's.
_MESH_FORMAT = 7

_mem_meshes = {}  # mesh hex key -> (surfs, exact, vb, cb, fb)


def xyz(v):
    return [round(v.X(), 4), round(v.Y(), 4), round(v.Z(), 4)]


def _each(shape, kind):
    exp = TopExp_Explorer(shape, kind)
    while exp.More():
        yield exp.Current()
        exp.Next()


def _faces(shape):
    return map(TopoDS.Face, _each(shape, TopAbs_FACE))


def surface_raw(face_raw):
    s = BRepAdaptor_Surface(face_raw)
    kind = s.GetType()
    if kind == GeomAbs_Plane:
        d = s.Plane().Axis().Direction()
        sign = -1.0 if face_raw.Orientation() == TopAbs_REVERSED else 1.0
        return {"kind": "plane", "normal": [round(d.X() * sign, 4), round(d.Y() * sign, 4), round(d.Z() * sign, 4)]}
    if kind == GeomAbs_Cylinder:
        c = s.Cylinder()
        return {"kind": "cylinder", "radius": round(c.Radius(), 4), "axis": xyz(c.Axis().Direction()), "at": xyz(c.Axis().Location())}
    if kind == GeomAbs_Cone:
        c = s.Cone()
        return {"kind": "cone", "angle": round(abs(math.degrees(c.SemiAngle())), 3), "axis": xyz(c.Axis().Direction()), "apex": xyz(c.Apex())}
    if kind == GeomAbs_Sphere:
        c = s.Sphere()
        return {"kind": "sphere", "radius": round(c.Radius(), 4), "center": xyz(c.Location())}
    if kind == GeomAbs_Torus:
        c = s.Torus()
        return {"kind": "torus", "major": round(c.MajorRadius(), 4), "minor": round(c.MinorRadius(), 4), "axis": xyz(c.Axis().Direction()), "center": xyz(c.Axis().Location())}
    return {"kind": "other", "of": GeomAbs_SurfaceType(kind).name.removeprefix("GeomAbs_").lower()}


def _extract_surfaces(solid_raw):
    return [surface_raw(face) for face in _faces(solid_raw)]


def _turn_and_move(trsf):
    """A gp_Trsf's turn, row by row, and its move."""
    return [[trsf.Value(r, c) for c in (1, 2, 3)] for r in (1, 2, 3)], [trsf.Value(r, 4) for r in (1, 2, 3)]


def _turned(R, v):
    return [R[r][0] * v[0] + R[r][1] * v[1] + R[r][2] * v[2] for r in range(3)]


def _placed(R, t, p):
    return [R[r][0] * p[0] + R[r][1] * p[1] + R[r][2] * p[2] + t[r] for r in range(3)]


def _transform_surfaces(surfs, trsf):
    R, t = _turn_and_move(trsf)

    def xdir(v):
        return [round(x, 4) for x in _turned(R, v)]

    def xpt(v):
        return [round(x, 4) for x in _placed(R, t, v)]

    out_s = []
    for item in surfs:
        k = item["kind"]
        if k == "plane":
            out_s.append({"kind": "plane", "normal": xdir(item["normal"])})
        elif k == "cylinder":
            out_s.append({"kind": "cylinder", "radius": item["radius"], "axis": xdir(item["axis"]), "at": xpt(item["at"])})
        elif k == "cone":
            out_s.append({"kind": "cone", "angle": item["angle"], "axis": xdir(item["axis"]), "apex": xpt(item["apex"])})
        elif k == "sphere":
            out_s.append({"kind": "sphere", "radius": item["radius"], "center": xpt(item["center"])})
        elif k == "torus":
            out_s.append({"kind": "torus", "major": item["major"], "minor": item["minor"], "axis": xdir(item["axis"]), "center": xpt(item["center"])})
        else:
            out_s.append(item)
    return out_s


# Surfaces whose exact box OCCT finds at once; on the others (splines, tori, sweeps) its search is slow.
_QUICK_BOX = (GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Sphere)


def _torus_box(torus):
    """The box of a whole torus, which bounds a face cut from it closer than `Add`'s box of its poles does."""
    c, u = torus.Location(), torus.Axis().Direction()
    big, small = torus.MajorRadius(), torus.MinorRadius()
    half = [big * math.sqrt(max(0.0, 1.0 - k * k)) + small for k in (u.X(), u.Y(), u.Z())]
    return [c.X() - half[0], c.Y() - half[1], c.Z() - half[2]], [c.X() + half[0], c.Y() + half[1], c.Z() + half[2]]


def _exact_box(solid_raw):
    """A solid's box, face by face: the quick faces first, then only those whose `Add` box reaches past it, as one inside it cannot widen it (a threaded cap's 74 ms → 11)."""
    quick, slow = [], []
    for face in _faces(solid_raw):
        rough = Bnd_Box()
        BRepBndLib.Add_s(face, rough, False)
        if rough.IsVoid():
            continue
        lo, hi = rough.CornerMin(), rough.CornerMax()
        lo, hi = [lo.X(), lo.Y(), lo.Z()], [hi.X(), hi.Y(), hi.Z()]
        surface = BRepAdaptor_Surface(face, False)
        kind = surface.GetType()
        if kind == GeomAbs_Torus:
            tlo, thi = _torus_box(surface.Torus())
            lo, hi = [max(a, b) for a, b in zip(lo, tlo)], [min(a, b) for a, b in zip(hi, thi)]
        (quick if kind in _QUICK_BOX else slow).append((face, lo, hi))
    box_lo, box_hi = None, None
    for face, lo, hi in quick + slow:
        if box_lo is not None and all(a >= b - 1e-12 for a, b in zip(lo, box_lo)) and all(a <= b + 1e-12 for a, b in zip(hi, box_hi)):
            continue
        # Not `Add`'s box, which stands off curved faces by their poles and tolerances.
        box = Bnd_Box()
        BRepBndLib.AddOptimal_s(face, box, False, False)
        if box.IsVoid():
            continue
        lo, hi = box.CornerMin(), box.CornerMax()
        lo, hi = [lo.X(), lo.Y(), lo.Z()], [hi.X(), hi.Y(), hi.Z()]
        box_lo = lo if box_lo is None else [min(a, b) for a, b in zip(box_lo, lo)]
        box_hi = hi if box_hi is None else [max(a, b) for a, b in zip(box_hi, hi)]
    return None if box_lo is None else (box_lo, box_hi)


def _tri_inertia(a, b, c, six):
    """Exact unit-density 3x3 symmetric inertia tensor about the origin for triangles with signed 6*tet volumes `six`."""
    s = a + b + c
    w = six / 120.0
    c_xx = float((w * (a[:, 0] ** 2 + b[:, 0] ** 2 + c[:, 0] ** 2 + s[:, 0] ** 2)).sum())
    c_yy = float((w * (a[:, 1] ** 2 + b[:, 1] ** 2 + c[:, 1] ** 2 + s[:, 1] ** 2)).sum())
    c_zz = float((w * (a[:, 2] ** 2 + b[:, 2] ** 2 + c[:, 2] ** 2 + s[:, 2] ** 2)).sum())
    c_xy = float((w * (a[:, 0] * a[:, 1] + b[:, 0] * b[:, 1] + c[:, 0] * c[:, 1] + s[:, 0] * s[:, 1])).sum())
    c_xz = float((w * (a[:, 0] * a[:, 2] + b[:, 0] * b[:, 2] + c[:, 0] * c[:, 2] + s[:, 0] * s[:, 2])).sum())
    c_yz = float((w * (a[:, 1] * a[:, 2] + b[:, 1] * b[:, 2] + c[:, 1] * c[:, 2] + s[:, 1] * s[:, 2])).sum())
    if six.sum() < 0:
        c_xx, c_yy, c_zz, c_xy, c_xz, c_yz = -c_xx, -c_yy, -c_zz, -c_xy, -c_xz, -c_yz
    return [c_yy + c_zz, c_xx + c_zz, c_xx + c_yy, -c_xy, -c_xz, -c_yz]


def _rotate_inertia(inert, R):
    """Rotate a 6-component symmetric inertia tensor [Ixx, Iyy, Izz, Ixy, Ixz, Iyz] by 3x3 rotation matrix R."""
    ixx, iyy, izz, ixy, ixz, iyz = inert
    M = np.array([[ixx, ixy, ixz], [ixy, iyy, iyz], [ixz, iyz, izz]], dtype=np.float64)
    Rm = np.asarray(R, dtype=np.float64)
    W = Rm @ M @ Rm.T
    return [float(W[0, 0]), float(W[1, 1]), float(W[2, 2]), float(W[0, 1]), float(W[0, 2]), float(W[1, 2])]


def _exact_raw(solid_raw):
    """A solid's volume, center of mass, unit-density inertia tensor about COM (mm^5), and box from its faces; None where not finite."""
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(solid_raw, props)
    box = _exact_box(solid_raw)
    if box is None:
        return None
    c = props.CentreOfMass()
    vol = props.Mass()
    sign = -1.0 if vol < 0 else 1.0
    m = props.MatrixOfInertia()
    inertia = [
        sign * m.Value(1, 1),
        sign * m.Value(2, 2),
        sign * m.Value(3, 3),
        sign * m.Value(1, 2),
        sign * m.Value(1, 3),
        sign * m.Value(2, 3),
    ]
    exact = {"volume": abs(vol), "center": [c.X(), c.Y(), c.Z()], "inertia": inertia, "min": box[0], "max": box[1]}
    return exact if all(math.isfinite(x) for x in [exact["volume"], *exact["center"], *inertia, *box[0], *box[1]]) else None


def _held_to_triangles(exact, vb, cb, chord):
    """
    `exact`, its volume, center, and inertia those of the solid's triangles where the kernel's are further from them than triangles cut to `chord` can be.
    The kernel adds up each face at a few points, and misses what a long curved one does between them: a rounded slab in an elliptic outline
    came out 3% over, and a solid a cut left broken a hundred thousand times over. Its finer sums, slower, go wrong on other faces.
    """
    if exact is None or not cb:
        return exact
    points = np.frombuffer(vb, dtype=np.float32).reshape(-1, 3).astype(np.float64)
    middle = (points.min(axis=0) + points.max(axis=0)) / 2
    tris = np.frombuffer(cb, dtype=np.uint32).reshape(-1, 3)
    a, b, c = (points[tris] - middle).transpose(1, 0, 2)
    six = np.einsum("ij,ij->i", a, np.cross(b, c))
    volume = float(six.sum()) / 6
    area = float(np.linalg.norm(np.cross(b - a, c - a), axis=1).sum()) / 2
    if not volume or abs(exact["volume"] - abs(volume)) <= area * chord:
        return exact
    com_rel = (six[:, None] * (a + b + c)).sum(axis=0) / 24 / volume
    com = com_rel + middle
    a_c, b_c, c_c = (points[tris] - com).transpose(1, 0, 2)
    six_c = np.einsum("ij,ij->i", a_c, np.cross(b_c, c_c))
    return {**exact, "volume": abs(volume), "center": com.tolist(), "inertia": _tri_inertia(a_c, b_c, c_c, six_c)}


def _exact_placed(local, world_raw, loc, trsf):
    """A solid's exact measures where it is placed, from those of its shape where it was made: its box moved with it where it turns by right angles or not at all, else measured again, as a box turned by another angle no longer fits the solid."""
    if local is None or loc.IsIdentity():
        return local
    R, t = _turn_and_move(trsf)
    if all(abs(v) < 1e-9 or abs(abs(v) - 1) < 1e-9 for row in R for v in row):
        lo, hi = local["min"], local["max"]
        corners = [_placed(R, t, [x, y, z]) for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])]
        box = [min(c[k] for c in corners) for k in range(3)], [max(c[k] for c in corners) for k in range(3)]
    else:
        box = _exact_box(world_raw)
        if box is None:
            return None
    out = {"volume": local["volume"], "center": _placed(R, t, local["center"]), "min": box[0], "max": box[1]}
    if "inertia" in local:
        out["inertia"] = _rotate_inertia(local["inertia"], R)
    return out


def hex_of(color):
    return "#" + "".join(f"{round(255 * min(1.0, max(0.0, float(c)))):02x}" for c in tuple(color)[:3])


def _extrusion_status(solid_raw):
    has_ext = False
    max_k = 0
    for face in _faces(solid_raw):
        ad = BRepAdaptor_Surface(face)
        if ad.GetType() == GeomAbs_SurfaceOfExtrusion:
            has_ext = True
            bc = ad.BasisCurve()
            if bc.GetType() == GeomAbs_BSplineCurve:
                nk = bc.BSpline().NbKnots()
                if nk > max_k:
                    max_k = nk
    return has_ext, max_k


# A B-spline face that more of its surface's lines than this cross one way, a knurl or a panel of grip ribs, is cut in
# strips of about STRIP of them: thinner strips cut faster still, but some of them do not close into a solid. One with
# more edges than FEW_EDGES, as of letters cut through it, takes seconds to divide, and does not close either.
MANY_LINES, STRIP, FEW_EDGES = 64, 28, 12


def _in_strips(solid_raw):
    """
    `solid_raw` with each B-spline face of many lines divided along them, and for each of its faces the place of the
    one of `solid_raw` it is or is of; `solid_raw` and None where it has no such face or does not come out whole.

    The mesher cuts a face on one core, in a time that grows with the square of its triangles: a wheel's knurled
    tread, one face of 750,000, took it 30 s, and takes 1 in strips. They share their edges, with each other and the faces
    beside them, so the triangles close as the whole face's do.
    """
    parts = ShapeBuild_ReShape()
    divided = False
    for face in _faces(solid_raw):
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() != GeomAbs_BSplineSurface:
            continue
        lines = surface.NbUIntervals(GeomAbs_CN), surface.NbVIntervals(GeomAbs_CN)
        if max(lines) <= MANY_LINES or sum(1 for _ in _each(face, TopAbs_EDGE)) > FEW_EDGES:
            continue
        across = [max(1, round(n / STRIP)) for n in lines]
        divide = ShapeUpgrade_FaceDivideArea(face)
        divide.SetContext(parts)
        divide.SetSplittingByNumber(True)
        divide.SetNumbersUVSplits(*across)
        divide.NbParts = across[0] * across[1]
        # It divides no face smaller than this, whatever the number asked for.
        divide.MaxArea = 1e-9
        if divide.Perform():
            parts.Replace(face, divide.Result())
            divided = True
    if not divided:
        return solid_raw, None
    strips = parts.Apply(solid_raw)
    if not BRepCheck_Analyzer(strips).IsValid():
        return solid_raw, None
    return strips, [i for i, face in enumerate(_faces(solid_raw)) for _ in _faces(parts.Apply(face))]


def _prep_mesh_work(solid_raw, in_strips=True):
    """A copy of a solid for the mesher to cut, and which of the solid's faces each of its own is of, where not one for one (`_in_strips`)."""
    has_ext, max_k = _extrusion_status(solid_raw)
    if has_ext and max_k >= 32:
        # OCCT Watson subdivides straight high-knot SurfaceOfExtrusion along V into hundreds of rows;
        # converting to exact degree-(d,1) NURBS avoids that slowdown with identical watertight geometry.
        work = BRepBuilderAPI_NurbsConvert(solid_raw, True).Shape()
    else:
        work = BRepBuilderAPI_Copy(solid_raw, False, False).Shape()
    BRepTools.Clean_s(work)
    return _in_strips(work) if in_strips else (work, None)


def _params(chord, angle=ANGLE, algo=None):
    mp = IMeshTools_Parameters()
    mp.Deflection = chord
    mp.Relative = False
    mp.Angle = angle
    mp.InParallel = True
    if algo is not None:
        mp.MeshAlgo = algo
    return mp


def _holed_planes(shape):
    """The planar faces of `shape` with a hole, in a compound; None where it has none."""
    comp = TopoDS_Compound()
    bld = BRep_Builder()
    bld.MakeCompound(comp)
    found = False
    for face in _faces(shape):
        wires = TopoDS_Iterator(face)
        if not wires.More():
            continue
        wires.Next()
        if wires.More() and BRepAdaptor_Surface(face, False).GetType() == GeomAbs_Plane:
            bld.Add(comp, face)
            found = True
    return comp if found else None


def _cut(shape, chord, angle=ANGLE):
    # The default mesher's (Watson's) time on a planar face grows with the square of its holes: 121 take
    # it 530 ms, Delabella 39. Delabella leaves many curved faces uncut (gear flanks, threads, letters),
    # so it cuts the planar faces with holes first, and the default the rest, keeping those faces'
    # triangles and their edges', so the two meet without a crack.
    holed = _holed_planes(shape)
    if holed is not None:
        BRepMesh_IncrementalMesh(holed, _params(chord, angle, IMeshTools_MeshAlgoType_Delabella))
    BRepMesh_IncrementalMesh(shape, _params(chord, angle))


def _mesh_solid_raw(solid_raw, chord, angle=ANGLE, in_strips=True):
    work, of = _prep_mesh_work(solid_raw, in_strips)
    _cut(work, chord, angle)
    return work, of


def _transform_vb(local_vb, trsf):
    if not local_vb:
        return local_vb
    pts = np.frombuffer(local_vb, dtype=np.float32).reshape(-1, 3).astype(np.float64)
    R, t = _turn_and_move(trsf)
    return np.ascontiguousarray((pts @ np.array(R, dtype=np.float64).T + np.array(t, dtype=np.float64)).astype(np.float32)).tobytes()


def _uncut_at(faces, placed):
    """Where faces the mesher left uncut are in the assembly, so what made them can be found; nothing of one that has no end."""
    at = []
    for face in faces:
        box = Bnd_Box()
        BRepBndLib.Add_s(face, box, False)
        if box.IsVoid() or box.IsOpen():
            continue
        lo, hi = box.CornerMin(), box.CornerMax()
        middle = gp_Pnt((lo.X() + hi.X()) / 2, (lo.Y() + hi.Y()) / 2, (lo.Z() + hi.Z()) / 2)
        if placed is not None:
            middle.Transform(placed)
        at.append(f"({middle.X():.1f}, {middle.Y():.1f}, {middle.Z():.1f})")
    if not at:
        return ""
    return f", at {', '.join(at[:3])}" + (f" and {len(at) - 3} more" if len(at) > 3 else "")


def _weld_solid_raw(solid_raw, of=None, name=None, placed=None):
    """Extract and weld a tessellated solid's faces into (v_bytes, c_bytes, f_bytes, n_verts, n_tris, max_face), each triangle's face the one `of` says its own is of (`_in_strips`); `placed` moves it to its place in the assembly, for what is said of it."""
    v_index = {}
    v_list = []
    corners = array.array("I")
    of_face = array.array("i")
    uncut = []
    total_faces = 0
    get_idx = v_index.get
    n_v = 0
    for i, face in enumerate(_faces(solid_raw)):
        total_faces += 1
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face, loc)
        if tri is None:
            uncut.append(face)
            continue
        nn = tri.NbNodes()
        nt = tri.NbTriangles()
        node_fn = tri.Node
        if loc.IsIdentity():
            node_bits = [PACK_F3(*node_fn(k).Coord()) for k in range(1, nn + 1)]
        else:
            to = loc.Transformation()
            node_bits = [PACK_F3(*node_fn(k).Transformed(to).Coord()) for k in range(1, nn + 1)]
        l2g = [0] * (nn + 1)
        for j, pt in enumerate(node_bits, 1):
            idx = get_idx(pt)
            if idx is None:
                idx = n_v
                v_index[pt] = idx
                v_list.append(pt)
                n_v += 1
            l2g[j] = idx
        flip = face.Orientation() == TopAbs_REVERSED
        tri_fn = tri.Triangle
        c_buf = []
        c_app = c_buf.append
        if flip:
            for k in range(1, nt + 1):
                a, b, c = tri_fn(k).Get()
                ia, ib, ic = l2g[a], l2g[c], l2g[b]
                if ia != ib and ib != ic and ia != ic:
                    c_app(ia)
                    c_app(ib)
                    c_app(ic)
        else:
            for k in range(1, nt + 1):
                a, b, c = tri_fn(k).Get()
                ia, ib, ic = l2g[a], l2g[b], l2g[c]
                if ia != ib and ib != ic and ia != ic:
                    c_app(ia)
                    c_app(ib)
                    c_app(ic)
        if c_buf:
            corners.extend(c_buf)
            of_face.extend([i if of is None else of[i]] * (len(c_buf) // 3))
    if uncut:
        whose = f"{total_faces} faces of {name!r}" if name and name != "part" else f"the shape's {total_faces} faces"
        raise RuntimeError(f"the mesher could not cut {len(uncut)} of {whose}{_uncut_at(uncut, placed)}, a hole in its triangles")
    max_face = max(of_face) if of_face else -1
    return b"".join(v_list), corners.tobytes(), of_face.tobytes(), n_v, len(of_face), max_face


def _welded(solid_raw, chord, angle=ANGLE, name=None):
    """A solid's triangles as `_weld_solid_raw` gives them, cut again finer where the mesher leaves a face uncut."""
    try:
        return _weld_solid_raw(*_mesh_solid_raw(solid_raw, chord, angle), name)
    except RuntimeError:
        return _weld_solid_raw(*_mesh_solid_raw(solid_raw, max(chord * 0.5, 1e-4), in_strips=False), name)


def volume_of(solid_raw):
    """A solid's volume as its build says it, for a file that cuts no triangles of its own."""
    exact = _exact_raw(solid_raw)
    if exact is None:
        return 0.0
    chord = sum(b - a for a, b in zip(exact["min"], exact["max"])) / 3 * CHORD
    vb, cb, *_ = _welded(solid_raw, chord)
    return _held_to_triangles(exact, vb, cb, chord)["volume"]


def _mesh_cache_load(cache, mkey):
    hit = _mem_meshes.get(mkey)
    if hit is not None:
        return hit
    res = cache.read(mkey, lambda sb, eb, vb, cb, fb: (json.loads(sb), json.loads(eb), vb, cb, fb))
    if res is not None:
        _mem_meshes[mkey] = res
    return res


def _mesh_cache_save(cache, mkey, surfs, exact, vb, cb, fb, save_disk):
    _mem_meshes[mkey] = (surfs, exact, vb, cb, fb)
    if save_disk:
        cache.write(mkey, lambda: [json.dumps(surfs, separators=(",", ":")).encode("utf-8"), json.dumps(exact, separators=(",", ":")).encode("utf-8"), vb, cb, fb])


def write_vxob(vxob_out, piece_list, solids_at, held, above, solid_names, solid_looks, solid_materials, solid_letters, bought_count, mark_of, opcache, say_error_and_exit):
    """Tessellate and measure solids (reusing per-solid cached meshes) and write binary VXOB `.objects`."""
    _mem_meshes.clear()
    mcache = opcache.meshes
    chords = []
    solid_boxes = []
    solid_volumes = []
    solid_exacts = []
    try:
        cut_all = [(leaf, solid.moved(above(leaf))) for _, leaf in piece_list for solid in solids_at[id(leaf)]]
        held_solids = [cut_all[k] for k in held]
        bought_start = len(held_solids) - bought_count
        welded_blobs = []
        heads = []
        solid_surfaces = []
        listed_surfaces = True

        # Pass 1: compute per-solid chords/boxes, load mesh cache hits, deduplicate cache misses.
        entries = []
        pending_by_key = {}
        said_by_key = {}
        for h, (leaf, solid) in enumerate(held_solids):
            world_raw = solid.wrapped
            box = Bnd_Box()
            BRepBndLib.Add_s(world_raw, box, False)
            lo, hi = box.CornerMin(), box.CornerMax()
            span = ((hi.X() - lo.X()) + (hi.Y() - lo.Y()) + (hi.Z() - lo.Z())) / 3
            if h >= bought_start:
                chord = min(BOUGHT_MAX_CHORD, max(min(BOUGHT_MIN_CHORD, span * 0.015), span * BOUGHT_CHORD)) if span > 0 else 0.0
                angle = BOUGHT_ANGLE
            else:
                chord = span * CHORD
                angle = ANGLE
            if not math.isfinite(chord):
                say_error_and_exit(f"the program makes {solid_names[h]} of a size that is not a number, as a square root of a negative, an acos past 1 or a division by zero makes one")
            chords.append(round(chord, 6))
            solid_boxes.append((lo.X(), lo.Y(), lo.Z(), hi.X(), hi.Y(), hi.Z()))

            loc = world_raw.Location()
            trsf = loc.Transformation()
            can_cache = not trsf.IsNegative() and abs(trsf.ScaleFactor() - 1.0) <= 1e-9
            mkey = None
            cached = None
            if can_cache:
                tkey = opcache.tshape_key(world_raw)
                mkey = hashlib.blake2b(tkey + struct.pack("<BBdd", _MESH_FORMAT, int(world_raw.Orientation()), float(f"{chord:.4g}"), float(angle)), digest_size=16).hexdigest()
                cached = _mesh_cache_load(mcache, mkey)
                if cached is None and mkey not in pending_by_key and chord > 0:
                    pending_by_key[mkey] = (world_raw.Located(TopLoc_Location()), chord, angle)
                    said_by_key[mkey] = (solid_names[h], trsf)
            entries.append((leaf, world_raw, loc, trsf, can_cache, chord, angle, mkey, cached))

        # Pass 2: group unique cache-miss solids that share the exact quantized chord and angle into
        # one compound per bucket so OCCT parallelizes across their faces.
        meshed_by_key = {}
        if pending_by_key:
            buckets = {}
            for mkey, (src_raw, chord, angle) in pending_by_key.items():
                work, of = _prep_mesh_work(src_raw)
                q_chord = float(f"{chord:.4g}")
                buckets.setdefault((q_chord, angle), []).append((mkey, src_raw, work, of, chord))
            for (q_chord, angle), items in buckets.items():
                t_b0 = time.perf_counter()
                if len(items) == 1:
                    _, _, work, _, chord = items[0]
                    _cut(work, chord, angle)
                else:
                    comp = TopoDS_Compound()
                    bld = BRep_Builder()
                    bld.MakeCompound(comp)
                    for _, _, work, _, _ in items:
                        bld.Add(comp, work)
                    _cut(comp, q_chord, angle)
                bucket_s = time.perf_counter() - t_b0
                for mkey, src_raw, work, of, chord in items:
                    t_w0 = time.perf_counter()
                    local_exact = _exact_raw(src_raw)
                    exact_s = time.perf_counter() - t_w0
                    local_surfs = _extract_surfaces(src_raw)
                    said = said_by_key[mkey]
                    try:
                        local_vb, cb, fb, n_verts, n_tris, max_face = _weld_solid_raw(work, of, *said)
                    except RuntimeError:
                        # Retry once with a finer deflection and default angle when OCCT leaves a face uncut.
                        local_vb, cb, fb, n_verts, n_tris, max_face = _weld_solid_raw(*_mesh_solid_raw(src_raw, max(chord * 0.5, 1e-4), in_strips=False), *said)
                    persist = (bucket_s + exact_s >= 0.003) if len(items) == 1 else (n_tris >= 64 or (time.perf_counter() - t_w0) >= 0.002)
                    local_exact = _held_to_triangles(local_exact, local_vb, cb, chord)
                    _mesh_cache_save(mcache, mkey, local_surfs, local_exact, local_vb, cb, fb, persist)
                    meshed_by_key[mkey] = (local_surfs, local_exact, local_vb, cb, fb, n_verts, n_tris, max_face)

        # Pass 3: assemble world-space VXOB payloads and surfaces in original solid order.
        for h, (leaf, world_raw, loc, trsf, can_cache, chord, angle, mkey, cached) in enumerate(entries):
            if cached is not None:
                local_surfs, local_exact, local_vb, cb, fb = cached
                if loc.IsIdentity():
                    vb = local_vb
                    surfs = local_surfs
                else:
                    vb = _transform_vb(local_vb, trsf)
                    surfs = _transform_surfaces(local_surfs, trsf)
                exact = _exact_placed(local_exact, world_raw, loc, trsf)
                n_verts = len(vb) // 12
                n_tris = len(fb) // 4
                max_face = int(np.frombuffer(fb, dtype=np.int32).max()) if n_tris else -1
            elif mkey is not None and mkey in meshed_by_key:
                local_surfs, local_exact, local_vb, cb, fb, n_verts, n_tris, max_face = meshed_by_key[mkey]
                if loc.IsIdentity():
                    vb = local_vb
                    surfs = local_surfs
                else:
                    vb = _transform_vb(local_vb, trsf)
                    surfs = _transform_surfaces(local_surfs, trsf)
                exact = _exact_placed(local_exact, world_raw, loc, trsf)
            else:
                t_m0 = time.perf_counter()
                exact = _exact_raw(world_raw)
                surfs = _extract_surfaces(world_raw)
                vb, cb, fb, n_verts, n_tris, max_face = _welded(world_raw, chord, angle, solid_names[h])
                exact = _held_to_triangles(exact, vb, cb, chord)
                if can_cache:
                    _mesh_cache_save(mcache, mkey, surfs, exact, vb, cb, fb, time.perf_counter() - t_m0 >= 0.003)

            solid_volumes.append(exact["volume"] if exact is not None else None)
            solid_exacts.append(exact)

            solid_surfaces.append(surfs)
            if listed_surfaces and len(surfs) != max_face + 1:
                listed_surfaces = False
            color = mark_of(leaf, "color")
            head = {
                "name": solid_names[h],
                "count": n_tris,
                "vertices": n_verts,
                "color": hex_of(color) if color is not None else None,
            }
            if h >= len(held_solids) - bought_count:
                head["aside"] = True
            if solid_looks[h] is not None:
                head["look"] = solid_looks[h]
            if solid_materials[h] is not None:
                head["material"] = solid_materials[h]
            if solid_letters[h] is not None:
                head["letters"] = solid_letters[h]
            if exact is not None:
                head["exact"] = exact
            heads.append(head)
            welded_blobs.append((vb, cb, fb))

        if listed_surfaces:
            for h, head in enumerate(heads):
                head["surfaces"] = solid_surfaces[h]

        head_bytes = json.dumps({"objects": heads}, separators=(",", ":")).encode("utf-8")
        pad = (4 - len(head_bytes) % 4) % 4
        if pad:
            head_bytes += b" " * pad

        with open(vxob_out, "wb") as f:
            f.write(b"VXOB")
            f.write(struct.pack("<II", 1, len(head_bytes)))
            f.write(head_bytes)
            for v_b, c_b, f_b in welded_blobs:
                f.write(v_b)
                f.write(c_b)
                f.write(f_b)
    except BaseException as e:
        say_error_and_exit(f"the part's solids could not be cut into triangles: {type(e).__name__}: {e}")

    return chords, solid_boxes, solid_volumes, solid_exacts, solid_surfaces

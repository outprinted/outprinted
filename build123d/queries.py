# Builtin geometry query helpers (clearance, section_info) and echo literal formatting.
import json
import math


def _pt3(p):
    def clean(x):
        r = round(float(x), 4)
        return 0.0 if r == 0.0 else r

    return (clean(p.X()), clean(p.Y()), clean(p.Z()))


def _fmt_pt(pt):
    return f"({pt[0]:g}, {pt[1]:g}, {pt[2]:g})"


class Clearance(float):
    """Exact minimum 3D clearance between two shapes in mm (behaves as a float)."""

    def __new__(cls, distance, *, overlapping, touching, overlap_volume, closest_a, closest_b, unsure=False):
        obj = super().__new__(cls, float(distance))
        obj.distance = float(distance)
        obj.overlapping = bool(overlapping)
        obj.touching = bool(touching)
        obj.overlap_volume = float(overlap_volume)
        obj.closest_a = closest_a
        obj.closest_b = closest_b
        # The overlap test failed, so the distance alone is said: the warning is said again with each build that keeps it.
        obj._unsure = bool(unsure)
        return obj

    def _saved(self):
        return {"d": self.distance, "o": self.overlapping, "t": self.touching, "v": self.overlap_volume, "a": list(self.closest_a), "b": list(self.closest_b), "u": self._unsure}

    @classmethod
    def _restored(cls, data):
        return cls(data["d"], overlapping=data["o"], touching=data["t"], overlap_volume=data["v"], closest_a=tuple(data["a"]), closest_b=tuple(data["b"]), unsure=data["u"])

    def __str__(self):
        if self.overlapping:
            vol = round(self.overlap_volume, 2)
            return f"0 mm (overlapping by {vol:g} mm³ around {_fmt_pt(self.closest_a)})"
        if self.touching:
            return f"0 mm (touching at {_fmt_pt(self.closest_a)})"
        return f"{round(self.distance, 4):g} mm (clear; {_fmt_pt(self.closest_a)} -> {_fmt_pt(self.closest_b)})"

    def __repr__(self):
        return f"Clearance({self})"


def _clean_num(val, digits=6):
    f = float(val)
    if abs(f) < 1e-11:
        return 0.0
    r = round(f, digits)
    return 0.0 if r == 0.0 else r


def _unit3(v):
    x, y, z = float(v[0]), float(v[1]), float(v[2])
    n = math.sqrt(x * x + y * y + z * z)
    if n <= 1e-12:
        return (0.0, 0.0, 0.0)
    return tuple(0.0 if abs(c / n) < 1e-15 else (c / n) for c in (x, y, z))


def _linear_extrema(pts, conics, a, b):
    """Return exact (min, max) of a*u + b*v across sampled boundary points and analytical circle/ellipse arcs."""
    lo = float("inf")
    hi = float("-inf")
    for u, v in pts:
        val = a * u + b * v
        if val < lo:
            lo = val
        if val > hi:
            hi = val
    two_pi = 2.0 * math.pi
    for oc_u, oc_v, r_maj, r_min, x_u, x_v, y_u, y_v, t0, t1 in conics:
        base = a * oc_u + b * oc_v
        ca = r_maj * (a * x_u + b * x_v)
        cb = r_min * (a * y_u + b * y_v)
        amp = math.hypot(ca, cb)
        if amp <= 1e-12:
            if base < lo:
                lo = base
            if base > hi:
                hi = base
            continue
        span = t1 - t0
        full = span >= two_pi - 1e-9
        theta_max = math.atan2(cb, ca)
        for theta in (theta_max, theta_max + math.pi):
            if full or ((theta - t0) % two_pi) <= span + 1e-9:
                val = base + ca * math.cos(theta) + cb * math.sin(theta)
                if val < lo:
                    lo = val
                if val > hi:
                    hi = val
    if lo > hi:
        return (0.0, 0.0)
    return (lo, hi)


def _extract_section_boundary(raw_shape, centroid, u_dir, v_dir):
    """Collect 2D boundary vertices, exact circle/ellipse arcs, and dense curve samples in centroidal (u, v) coordinates."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Ellipse, GeomAbs_Line
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    cx, cy, cz = centroid
    ux, uy, uz = u_dir
    vx, vy, vz = v_dir

    def proj(p):
        dx = float(p.X()) - cx
        dy = float(p.Y()) - cy
        dz = float(p.Z()) - cz
        return (dx * ux + dy * uy + dz * uz, dx * vx + dy * vy + dz * vz)

    def proj_dir(d):
        dx, dy, dz = float(d.X()), float(d.Y()), float(d.Z())
        return (dx * ux + dy * uy + dz * uz, dx * vx + dy * vy + dz * vz)

    pts = []
    conics = []
    exp = TopExp_Explorer(raw_shape, TopAbs_EDGE)
    while exp.More():
        edge = TopoDS.Edge(exp.Current())
        exp.Next()
        try:
            curve = BRepAdaptor_Curve(edge)
            t0 = float(curve.FirstParameter())
            t1 = float(curve.LastParameter())
            if not (math.isfinite(t0) and math.isfinite(t1)):
                continue
            if t1 < t0:
                t0, t1 = t1, t0
            ctype = curve.GetType()
            pts.append(proj(curve.Value(t0)))
            pts.append(proj(curve.Value(t1)))
            if ctype == GeomAbs_Line:
                continue
            if ctype == GeomAbs_Circle:
                circ = curve.Circle()
                pos = circ.Position()
                r = float(circ.Radius())
                oc_u, oc_v = proj(pos.Location())
                x_u, x_v = proj_dir(pos.XDirection())
                y_u, y_v = proj_dir(pos.YDirection())
                conics.append((oc_u, oc_v, r, r, x_u, x_v, y_u, y_v, t0, t1))
            elif ctype == GeomAbs_Ellipse:
                ell = curve.Ellipse()
                pos = ell.Position()
                r_maj = float(ell.MajorRadius())
                r_min = float(ell.MinorRadius())
                oc_u, oc_v = proj(pos.Location())
                x_u, x_v = proj_dir(pos.XDirection())
                y_u, y_v = proj_dir(pos.YDirection())
                conics.append((oc_u, oc_v, r_maj, r_min, x_u, x_v, y_u, y_v, t0, t1))
            else:
                n = 256
                step = (t1 - t0) / n
                for i in range(1, n):
                    pts.append(proj(curve.Value(t0 + i * step)))
        except Exception:
            continue
    return pts, conics


class SectionInfo:
    """2D planar cross-section metrics: area (mm²), wire loops, centroid, second moments (mm⁴), principal axes, radii of gyration (mm), and elastic section moduli (mm³)."""

    __slots__ = (
        "axis",
        "offset",
        "area",
        "faces",
        "outer_loops",
        "inner_loops",
        "loops",
        "bbox",
        "empty",
        "centroid",
        "u_dir",
        "v_dir",
        "normal",
        "Iuu",
        "Ivv",
        "Iuv",
        "Ixx",
        "Iyy",
        "Ixy",
        "I1",
        "I2",
        "polar",
        "principal_angle_deg",
        "r1",
        "r2",
        "Zuu",
        "Zvv",
        "Zxx",
        "Zyy",
        "Z1",
        "Z2",
        "_boundary_pts",
        "_boundary_conics",
        "_raw_faces",
        "_centroid_raw",
        "_own_moments",
    )

    def __init__(
        self,
        axis,
        offset,
        area,
        faces,
        outer_loops,
        inner_loops,
        bbox,
        *,
        centroid=None,
        u_dir=(1.0, 0.0, 0.0),
        v_dir=(0.0, 1.0, 0.0),
        normal=(0.0, 0.0, 1.0),
        Iuu=0.0,
        Ivv=0.0,
        Iuv=0.0,
        I1=0.0,
        I2=0.0,
        polar=0.0,
        principal_angle_deg=0.0,
        r1=0.0,
        r2=0.0,
        Zuu=0.0,
        Zvv=0.0,
        Z1=0.0,
        Z2=0.0,
        _boundary_pts=(),
        _boundary_conics=(),
        _raw_faces=(),
        _centroid_raw=None,
        _own_moments=(0.0, 0.0, 0.0),
    ):
        self.axis = axis
        self.offset = float(offset)
        self.area = float(area)
        self.faces = int(faces)
        self.outer_loops = int(outer_loops)
        self.inner_loops = int(inner_loops)
        self.loops = int(outer_loops + inner_loops)
        self.bbox = bbox
        self.empty = self.faces == 0
        self.centroid = centroid
        self.u_dir = tuple(u_dir)
        self.v_dir = tuple(v_dir)
        self.normal = tuple(normal)
        self.Iuu = float(Iuu)
        self.Ivv = float(Ivv)
        self.Iuv = float(Iuv)
        self.Ixx = self.Iuu
        self.Iyy = self.Ivv
        self.Ixy = self.Iuv
        self.I1 = float(I1)
        self.I2 = float(I2)
        self.polar = float(polar)
        self.principal_angle_deg = float(principal_angle_deg)
        self.r1 = float(r1)
        self.r2 = float(r2)
        self.Zuu = float(Zuu)
        self.Zvv = float(Zvv)
        self.Zxx = self.Zuu
        self.Zyy = self.Zvv
        self.Z1 = float(Z1)
        self.Z2 = float(Z2)
        self._boundary_pts = _boundary_pts
        self._boundary_conics = _boundary_conics
        self._raw_faces = _raw_faces
        self._centroid_raw = _centroid_raw
        self._own_moments = _own_moments

    def _max_linear(self, a, b):
        """Maximum of a*u + b*v across the section boundary in centroidal (u, v) coordinates."""
        if self.empty:
            return 0.0
        return _linear_extrema(self._boundary_pts, self._boundary_conics, float(a), float(b))[1]

    def __bool__(self):
        return not self.empty

    def __str__(self):
        if self.empty:
            return f"{self.axis}={round(self.offset, 4):g} mm: empty (0 loops, area 0 mm²)"
        return (
            f"{self.axis}={round(self.offset, 4):g} mm: area {round(self.area, 2):g} mm², "
            f"{self.loops} loop{'s' if self.loops != 1 else ''} ({self.outer_loops} outer, {self.inner_loops} inner), "
            f"I1={self.I1:.4g} I2={self.I2:.4g} mm⁴, Z1={self.Z1:.4g} Z2={self.Z2:.4g} mm³"
        )

    def __repr__(self):
        return f"SectionInfo({self})"


def _wrapped_shape(obj, name):
    raw = getattr(obj, "wrapped", None)
    if raw is None or raw.IsNull():
        raise TypeError(f"{name}: expected a non-empty build123d shape")
    return raw


def _solids(shape):
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    out = []
    exp = TopExp_Explorer(shape, TopAbs_SOLID)
    while exp.More():
        out.append(TopoDS.Solid(exp.Current()))
        exp.Next()
    return out


def _shell_sample_points(solid):
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SHELL, TopAbs_VERTEX
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    pts = []
    sexp = TopExp_Explorer(solid, TopAbs_SHELL)
    while sexp.More():
        shell = sexp.Current()
        vexp = TopExp_Explorer(shell, TopAbs_VERTEX)
        if vexp.More():
            pts.append(BRep_Tool.Pnt_s(TopoDS.Vertex(vexp.Current())))
        else:
            fexp = TopExp_Explorer(shell, TopAbs_FACE)
            if fexp.More():
                face = TopoDS.Face(fexp.Current())
                u1, u2, v1, v2 = BRepTools.UVBounds_s(face)
                pts.append(BRepAdaptor_Surface(face).Value(0.5 * (u1 + u2), 0.5 * (v1 + v2)))
        sexp.Next()
    return pts


def _has_strict_containment(solids_a, solids_b):
    """Short-circuit separated-boundary booleans: when dist > 1e-4, shapes can only overlap if a shell lies strictly inside another solid."""
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.TopAbs import TopAbs_IN

    def boxed(solids):
        items = []
        for s in solids:
            b = Bnd_Box()
            BRepBndLib.Add_s(s, b)
            b.Enlarge(1e-4)
            items.append((s, b, _shell_sample_points(s)))
        return items

    a_items = boxed(solids_a)
    b_items = boxed(solids_b)
    for inners, outers in ((b_items, a_items), (a_items, b_items)):
        for _, _, pts in inners:
            for pt in pts:
                for outer, obox, _ in outers:
                    if obox.IsVoid() or obox.IsOut(pt):
                        continue
                    if BRepClass3d_SolidClassifier(outer, pt, 1e-6).State() == TopAbs_IN:
                        return True
    return False


def clearance(a, b) -> Clearance:
    """Returns the exact minimum 3D distance in mm between two build123d shapes as a float subclass with attributes `.distance`, `.overlapping`, `.touching`, `.overlap_volume` (mm³), `.closest_a`, and `.closest_b`.

    Detects both surface contact and volumetric intersection (including contained solids).
    Measure what must clear (a cap's thread and the neck's, a pin and its hole), not bodies that rest on each other, which touch (0) wherever they meet.
    Example: `gap = clearance(cap_thread, neck_thread); assert not gap.overlapping and gap >= 0.2; echo(gap=gap)`
    """
    from _cad_runner import opcache

    sa = _wrapped_shape(a, "clearance(a, b)")
    sb = _wrapped_shape(b, "clearance(a, b)")
    key = opcache.make_op_key("clearance", opcache.raw_key(sa), opcache.raw_key(sb))
    gap = opcache.kept_value(key, lambda: _clearance(sa, sb), Clearance._saved, Clearance._restored)
    if gap._unsure:
        import warnings

        warnings.warn("clearance(a, b): OCCT boolean intersection failed while checking overlap; distance alone is reported", UserWarning, stacklevel=2)
    return gap


# Below this a distance is reported as 0; a contact found within it answers as the distance would.
_SAME = 1e-6


def _plane_contact(sa, sb, ba, bb):
    """A point where a flat face of one shape lies on a flat face of the other, facing it; None where none is found.

    A cap seated on its base touches there, and the distance search took 0.19 s of a 1.9 s build to find it.
    """
    from OCP.Bnd import Bnd_Box
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepClass import BRepClass_FaceClassifier
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_FACE, TopAbs_IN, TopAbs_ON, TopAbs_REVERSED, TopAbs_VERTEX
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    def flats(raw, other):
        out = []
        exp = TopExp_Explorer(raw, TopAbs_FACE)
        while exp.More():
            face = TopoDS.Face(exp.Current())
            exp.Next()
            surface = BRepAdaptor_Surface(face, False)
            if surface.GetType() != GeomAbs_Plane:
                continue
            box = Bnd_Box()
            BRepBndLib.Add_s(face, box, False)
            box.Enlarge(1e-4)
            if box.IsOut(other):
                continue
            axis = surface.Plane().Axis()
            d, o = axis.Direction(), axis.Location()
            sign = -1.0 if face.Orientation() == TopAbs_REVERSED else 1.0
            n = (d.X() * sign, d.Y() * sign, d.Z() * sign)
            out.append((face, box, n, n[0] * o.X() + n[1] * o.Y() + n[2] * o.Z()))
        return out

    def lies_on(face, onto, n, level):
        classifier = BRepClass_FaceClassifier()
        exp = TopExp_Explorer(face, TopAbs_VERTEX)
        while exp.More():
            p = BRep_Tool.Pnt_s(TopoDS.Vertex(exp.Current()))
            exp.Next()
            # Half _SAME off the plane and past the face's edge at most: under _SAME from the face, so the shapes are as close.
            if abs(n[0] * p.X() + n[1] * p.Y() + n[2] * p.Z() - level) <= _SAME / 2:
                classifier.Perform(onto, p, _SAME / 2)
                if classifier.State() in (TopAbs_IN, TopAbs_ON):
                    return _pt3(p)
        return None

    fa, fb = flats(sa, bb), flats(sb, ba)
    for face_a, box_a, na, da in fa:
        for face_b, box_b, nb, db in fb:
            # Outward normals opposite and the planes one: the two solids meet there from either side.
            if box_a.IsOut(box_b) or na[0] * nb[0] + na[1] * nb[1] + na[2] * nb[2] > -1.0 + 1e-9 or abs(da + db) > _SAME / 2:
                continue
            p = lies_on(face_a, face_b, nb, db) or lies_on(face_b, face_a, na, da)
            if p is not None:
                return p
    return None


def _clearance(sa, sb):
    from OCP.Bnd import Bnd_Box
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepGProp import BRepGProp
    from OCP.collections import List_TopoDS_Shape
    from OCP.GProp import GProp_GProps

    from _cad_runner import opcache

    ba, bb = Bnd_Box(), Bnd_Box()
    BRepBndLib.Add_s(sa, ba)
    BRepBndLib.Add_s(sb, bb)
    ba.Enlarge(1e-4)
    boxes_meet = not (ba.IsVoid() or bb.IsVoid() or ba.IsOut(bb))

    contact = _plane_contact(sa, sb, ba, bb) if boxes_meet else None
    if contact is not None:
        dist, pa, pb = 0.0, contact, contact
    else:
        # Every core: threads 0.2 mm apart took one 1.7 s, the same solutions in the same order as one core finds.
        ex = BRepExtrema_DistShapeShape()
        ex.SetMultiThread(True)
        ex.LoadS1(sa)
        ex.LoadS2(sb)
        ex.Perform()
        if not ex.IsDone() or ex.NbSolution() < 1:
            raise ValueError("clearance(a, b): could not compute distance between shapes")
        dist = float(ex.Value())
        pa = _pt3(ex.PointOnShape1(1))
        pb = _pt3(ex.PointOnShape2(1))
    unsure = False

    if boxes_meet:
        solids_a = _solids(sa)
        solids_b = _solids(sb)
        if solids_a and solids_b and (dist <= 1e-4 or _has_strict_containment(solids_a, solids_b)):
            # Fuzzy tolerance (10 nm) avoids OCCT BOPAlgo_PaveFiller hangs on coplanar filleted/threaded
            # contacts; overlaps thinner than 1e-5 mm are therefore merged and reported as touching.
            args, tools = List_TopoDS_Shape(), List_TopoDS_Shape()
            args.Append(sa)
            tools.Append(sb)
            common = BRepAlgoAPI_Common()
            common.SetArguments(args)
            common.SetTools(tools)
            common.SetNonDestructive(True)
            opcache._tested_once(common, (sa, sb))
            common.SetFuzzyValue(1e-5)
            # As build123d's own booleans run: a cap's threads touching its neck's took one core 1.6 s, every core 0.23.
            common.SetRunParallel(True)
            common.Build()
            if common.IsDone():
                cshape = common.Shape()
                if not cshape.IsNull():
                    props = GProp_GProps()
                    BRepGProp.VolumeProperties_s(cshape, props)
                    vol = abs(float(props.Mass()))
                    if vol > 1e-4:
                        # When one solid is strictly inside another, boundary extrema can be > 0; report overlap center.
                        if dist > 1e-4:
                            pa = pb = _pt3(props.CentreOfMass())
                        return Clearance(0.0, overlapping=True, touching=False, overlap_volume=round(vol, 4), closest_a=pa, closest_b=pb)
            else:
                unsure = True

    touching = dist <= 1e-4
    clean_dist = 0.0 if dist <= _SAME else round(dist, 6)
    return Clearance(clean_dist, overlapping=False, touching=touching, overlap_volume=0.0, closest_a=pa, closest_b=pb, unsure=unsure)


def section_info(part, offset=0.0, axis="z") -> SectionInfo:
    """Slices a build123d shape on a coordinate plane (`axis='x'|'y'|'z'` at `offset` mm) or any build123d `Plane` and returns exact 2D cross-section properties.

    Attributes: `.area` (mm²), `.faces`, `.outer_loops`, `.inner_loops`, `.loops`, `.bbox`, `.empty`, `.centroid` `(cx, cy, cz)`,
    local orthonormal axes `.u_dir`, `.v_dir`, `.normal` (`axis='z'`: `(X, Y)`; `axis='x'`: `(Y, Z)`; `axis='y'`: `(X, Z)`),
    exact centroidal second moments `.Iuu`/`.Ixx` (`∫ v² dA`, mm⁴), `.Ivv`/`.Iyy` (`∫ u² dA`, mm⁴), `.Iuv`/`.Ixy` (`∫ u*v dA`, mm⁴),
    principal moments `.I1 >= .I2` (mm⁴), `.polar` (`I1 + I2`, mm⁴), `.principal_angle_deg` (deg of axis 1 from `u_dir`),
    principal radii of gyration `.r1`, `.r2` (mm), and elastic section moduli `.Zuu`/`.Zxx`, `.Zvv`/`.Zyy`, `.Z1`, `.Z2` (mm³).

    Use it to verify internal bores, channels, wall cross-sections, and bending stiffness deterministically.
    Example: `s = section_info(tube, 12); assert s.inner_loops == 1; echo(bore=s)`
    """
    import build123d as bd
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    _wrapped_shape(part, "section_info(part, offset, axis)")
    if isinstance(offset, bd.Plane):
        plane = offset
        ax = "plane"
        offset_val = 0.0
    elif isinstance(axis, bd.Plane):
        plane = axis.offset(float(offset)) if offset else axis
        ax = "plane"
        offset_val = float(offset)
    else:
        ax = str(axis).lower()
        offset_val = float(offset)
        if ax == "z":
            plane = bd.Plane.XY.offset(offset_val)
        elif ax == "x":
            plane = bd.Plane.YZ.offset(offset_val)
        elif ax == "y":
            # Plane.XZ has z_dir = (0, -1, 0), so offsetting by -offset_val places the cut at y = +offset_val.
            plane = bd.Plane.XZ.offset(-offset_val)
        else:
            raise ValueError(f"section_info: axis must be 'x', 'y', 'z', or a build123d Plane, got {axis!r}")

    u_dir = _unit3((plane.x_dir.X, plane.x_dir.Y, plane.x_dir.Z))
    v_dir = _unit3((plane.y_dir.X, plane.y_dir.Y, plane.y_dir.Z))
    n_dir = _unit3((plane.z_dir.X, plane.z_dir.Y, plane.z_dir.Z))

    sliced = bd.section(part, section_by=plane)
    faces = list(sliced.faces()) if sliced is not None else []
    if not faces:
        return SectionInfo(ax, offset_val, 0.0, 0, 0, 0, None, u_dir=u_dir, v_dir=v_dir, normal=n_dir)

    outer = len(faces)
    inner = sum(len(f.inner_wires()) for f in faces)
    bb = sliced.bounding_box()
    bbox = ((round(bb.min.X, 4), round(bb.min.Y, 4), round(bb.min.Z, 4)), (round(bb.max.X, 4), round(bb.max.Y, 4), round(bb.max.Z, 4)))

    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(sliced.wrapped, props)
    area_raw = abs(float(props.Mass()))
    if area_raw <= 1e-12:
        area_raw = sum(abs(float(f.area)) for f in faces)
    com = props.CentreOfMass()
    centroid_raw = (float(com.X()), float(com.Y()), float(com.Z()))
    centroid = _pt3(com)

    mat = props.MatrixOfInertia()
    m = (
        (float(mat.Value(1, 1)), float(mat.Value(1, 2)), float(mat.Value(1, 3))),
        (float(mat.Value(2, 1)), float(mat.Value(2, 2)), float(mat.Value(2, 3))),
        (float(mat.Value(3, 1)), float(mat.Value(3, 2)), float(mat.Value(3, 3))),
    )

    def quad(a, b):
        return sum(a[i] * m[i][j] * b[j] for i in range(3) for j in range(3))

    # OCCT MatrixOfInertia stores ∫(||d||² I - d dᵀ) dA; on the flat plane (d·n = 0),
    # uᵀ M u = ∫ v² dA = Iuu, vᵀ M v = ∫ u² dA = Ivv, and uᵀ M v = -∫ u*v dA = -Iuv.
    Iuu_raw = max(0.0, quad(u_dir, u_dir))
    Ivv_raw = max(0.0, quad(v_dir, v_dir))
    Iuv_raw = -quad(u_dir, v_dir)

    raw_faces = tuple(f.wrapped for f in faces)
    if len(raw_faces) == 1:
        own_moments = (Iuu_raw, Ivv_raw, Iuv_raw)
    else:
        own_Iuu = 0.0
        own_Ivv = 0.0
        own_Iuv = 0.0
        for rf in raw_faces:
            fprops = GProp_GProps()
            BRepGProp.SurfaceProperties_s(rf, fprops)
            fmat = fprops.MatrixOfInertia()
            fm = (
                (float(fmat.Value(1, 1)), float(fmat.Value(1, 2)), float(fmat.Value(1, 3))),
                (float(fmat.Value(2, 1)), float(fmat.Value(2, 2)), float(fmat.Value(2, 3))),
                (float(fmat.Value(3, 1)), float(fmat.Value(3, 2)), float(fmat.Value(3, 3))),
            )

            def fquad(a, b, fm=fm):
                return sum(a[i] * fm[i][j] * b[j] for i in range(3) for j in range(3))

            own_Iuu += max(0.0, fquad(u_dir, u_dir))
            own_Ivv += max(0.0, fquad(v_dir, v_dir))
            own_Iuv += -fquad(u_dir, v_dir)
        own_moments = (own_Iuu, own_Ivv, own_Iuv)

    avg = 0.5 * (Iuu_raw + Ivv_raw)
    half_diff = 0.5 * (Iuu_raw - Ivv_raw)
    radius = math.hypot(half_diff, Iuv_raw)
    I1_raw = avg + radius
    I2_raw = max(0.0, avg - radius)
    polar_raw = I1_raw + I2_raw

    if radius <= 1e-9 * max(1.0, avg):
        theta = 0.0
        angle_deg = 0.0
    else:
        theta = 0.5 * math.atan2(-Iuv_raw, half_diff)
        angle_deg = math.degrees(theta)
        if abs(angle_deg + 90.0) < 1e-9:
            angle_deg = 90.0
            theta = 0.5 * math.pi

    r1_raw = math.sqrt(I1_raw / area_raw) if area_raw > 1e-12 else 0.0
    r2_raw = math.sqrt(I2_raw / area_raw) if area_raw > 1e-12 else 0.0

    pts, conics = _extract_section_boundary(sliced.wrapped, centroid_raw, u_dir, v_dir)
    lo_u, hi_u = _linear_extrema(pts, conics, 1.0, 0.0)
    lo_v, hi_v = _linear_extrema(pts, conics, 0.0, 1.0)
    c_u = max(abs(lo_u), abs(hi_u))
    c_v = max(abs(lo_v), abs(hi_v))

    ct, st = math.cos(theta), math.sin(theta)
    lo_e1, hi_e1 = _linear_extrema(pts, conics, ct, st)
    lo_e2, hi_e2 = _linear_extrema(pts, conics, -st, ct)
    c_1 = max(abs(lo_e1), abs(hi_e1))
    c_2 = max(abs(lo_e2), abs(hi_e2))

    # Bending about u puts extreme fibers along v (c_v); bending about principal axis 1 puts them along axis 2 (c_2).
    Zuu_raw = (Iuu_raw / c_v) if c_v > 1e-12 else 0.0
    Zvv_raw = (Ivv_raw / c_u) if c_u > 1e-12 else 0.0
    Z1_raw = (I1_raw / c_2) if c_2 > 1e-12 else 0.0
    Z2_raw = (I2_raw / c_1) if c_1 > 1e-12 else 0.0

    return SectionInfo(
        ax,
        offset_val,
        round(area_raw, 4),
        len(faces),
        outer,
        inner,
        bbox,
        centroid=centroid,
        u_dir=u_dir,
        v_dir=v_dir,
        normal=n_dir,
        Iuu=_clean_num(Iuu_raw),
        Ivv=_clean_num(Ivv_raw),
        Iuv=_clean_num(Iuv_raw),
        I1=_clean_num(I1_raw),
        I2=_clean_num(I2_raw),
        polar=_clean_num(polar_raw),
        principal_angle_deg=_clean_num(angle_deg, 4),
        r1=_clean_num(r1_raw),
        r2=_clean_num(r2_raw),
        Zuu=_clean_num(Zuu_raw),
        Zvv=_clean_num(Zvv_raw),
        Z1=_clean_num(Z1_raw),
        Z2=_clean_num(Z2_raw),
        _boundary_pts=pts,
        _boundary_conics=conics,
        _raw_faces=raw_faces,
        _centroid_raw=centroid_raw,
        _own_moments=own_moments,
    )


def literal(v):
    if v is True or v is False:
        return "true" if v else "false"
    if v is None:
        return "undef"
    if isinstance(v, (Clearance, SectionInfo)):
        return json.dumps(str(v), ensure_ascii=False)
    if isinstance(v, (int, float)):
        if isinstance(v, float) and not math.isfinite(v):
            return "nan" if math.isnan(v) else ("inf" if v > 0 else "-inf")
        return f"{v:.6g}"
    if isinstance(v, (list, tuple)):
        return "[" + ", ".join(literal(x) for x in v) + "]"
    if hasattr(v, "X") and hasattr(v, "Y") and hasattr(v, "Z"):
        return literal([v.X, v.Y, v.Z])
    return json.dumps(str(v), ensure_ascii=False)

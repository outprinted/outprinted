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


class SectionInfo:
    """2D planar cross-section metrics (area in mm², centroid, second moments in mm⁴, and wire loop counts)."""

    __slots__ = ("axis", "offset", "area", "faces", "outer_loops", "inner_loops", "loops", "bbox", "empty", "centroid", "i1", "i2", "ixx", "iyy", "ixy")

    def __init__(self, axis, offset, area, faces, outer_loops, inner_loops, bbox, *, centroid=None, i1=0.0, i2=0.0, ixx=0.0, iyy=0.0, ixy=0.0):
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
        self.i1 = float(i1)
        self.i2 = float(i2)
        self.ixx = float(ixx)
        self.iyy = float(iyy)
        self.ixy = float(ixy)

    def __bool__(self):
        return not self.empty

    def __str__(self):
        if self.empty:
            return f"{self.axis}={round(self.offset, 4):g} mm: empty (0 loops, area 0 mm²)"
        return f"{self.axis}={round(self.offset, 4):g} mm: area {round(self.area, 2):g} mm², {self.loops} loop{'s' if self.loops != 1 else ''} ({self.outer_loops} outer, {self.inner_loops} inner)"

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
    """Slices a build123d shape on a coordinate plane (`axis='x'|'y'|'z'` at `offset` mm) or any build123d `Plane` and returns `.area` (mm²), `.centroid`, second moments `.i1`, `.i2`, `.ixx`, `.iyy`, `.ixy` (mm⁴), `.faces`, `.outer_loops`, `.inner_loops`, `.loops`, `.bbox`, and `.empty`.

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
            plane = bd.Plane.XZ.offset(offset_val)
        else:
            raise ValueError(f"section_info: axis must be 'x', 'y', 'z', or a build123d Plane, got {axis!r}")

    sliced = bd.section(part, section_by=plane)
    faces = list(sliced.faces()) if sliced is not None else []
    if not faces:
        return SectionInfo(ax, offset_val, 0.0, 0, 0, 0, None)
    outer = len(faces)
    inner = sum(len(f.inner_wires()) for f in faces)
    area = sum(abs(float(f.area)) for f in faces)
    bb = sliced.bounding_box()
    bbox = ((round(bb.min.X, 4), round(bb.min.Y, 4), round(bb.min.Z, 4)), (round(bb.max.X, 4), round(bb.max.Y, 4), round(bb.max.Z, 4)))

    # Surface properties in world coordinates, then projected onto the section plane's (x_dir, y_dir) basis.
    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(sliced.wrapped, props)
    cm = props.CentreOfMass()
    centroid = _pt3(cm)
    mat = props.MatrixOfInertia()
    I = (
        (float(mat.Value(1, 1)), float(mat.Value(1, 2)), float(mat.Value(1, 3))),
        (float(mat.Value(2, 1)), float(mat.Value(2, 2)), float(mat.Value(2, 3))),
        (float(mat.Value(3, 1)), float(mat.Value(3, 2)), float(mat.Value(3, 3))),
    )
    ux = (float(plane.x_dir.X), float(plane.x_dir.Y), float(plane.x_dir.Z))
    uy = (float(plane.y_dir.X), float(plane.y_dir.Y), float(plane.y_dir.Z))

    def quad(a, b):
        return sum(a[r] * I[r][c] * b[c] for r in range(3) for c in range(3))

    # For a planar region, GProp's inertia tensor about ux gives int(v^2 dA) = I_xx (bending about plane X).
    ixx = max(0.0, quad(ux, ux))
    iyy = max(0.0, quad(uy, uy))
    ixy = -quad(ux, uy)
    avg = 0.5 * (ixx + iyy)
    rad = math.hypot(0.5 * (ixx - iyy), ixy)
    i1 = avg + rad
    i2 = max(0.0, avg - rad)
    return SectionInfo(
        ax,
        offset_val,
        round(area, 4),
        len(faces),
        outer,
        inner,
        bbox,
        centroid=centroid,
        i1=round(i1, 4),
        i2=round(i2, 4),
        ixx=round(ixx, 4),
        iyy=round(iyy, 4),
        ixy=round(ixy, 4),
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

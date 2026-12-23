# What in main.py made each face of the part and put it where it is: the calls, and the settings and plain numbers they
# are given. A run of its own (runner.py `sources`), asked for as a person picks a face, so a build pays nothing for it.
import ast
import builtins
import copy
import inspect
import sys

import build123d as bd
from build123d.build_common import Builder, LocationList
from build123d.topology.shape_core import GroupBy
from OCP.BOPTools import BOPTools_AlgoTools3D
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Sphere, GeomAbs_Torus
from OCP.GProp import GProp_GProps
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec
from OCP.IntTools import IntTools_Context
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from _cad_runner import mesh, opcache

# How near two surfaces' numbers, and a point and a face, are to be one, mm.
_NEAR = 1e-3
# The side of a lookup cell: no round fraction of a millimeter, so the round sizes programs have fall inside a cell and not on its border.
_CELL = 0.0137
# How many calls deep a face's making is told: what shaped it, what placed that, and the drawing it came from.
_DEEP = 5
# A call given more plain numbers than this is a table of points, which no one edits one by one beside the part.
_MOST_NUMBERS = 12
# The names build123d gives an argument that is a point, whose numbers are its x, y and z to anyone.
_POINTS = ("pts", "position")
_ANALYTIC = (GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Sphere, GeomAbs_Torus)
# How many of the last freeform faces one is looked for among: each is asked where the face's point lies on it.
_MOST_FREE = 200
_BOOLEANS = (ast.Add, ast.Sub, ast.BitAnd)


def _explored(raw, kind):
    exp = TopExp_Explorer(raw, kind)
    while exp.More():
        yield exp.Current()
        exp.Next()


def _faces(raw):
    return [TopoDS.Face(f) for f in _explored(raw, TopAbs_FACE)]


def _solid(raw):
    return next(_explored(raw, TopAbs_SOLID), None) is not None


def _raw(value):
    """A shape's own; none for an empty one, `Part()`, whose `wrapped` asserts there is one."""
    return value._wrapped if isinstance(value, bd.Shape) else None


def _steady(v):
    """A direction as one of the two ways it points, whichever a shape was made with."""
    lead = next((x for x in v if abs(x) > 1e-6), 1.0)
    return v if lead > 0 else tuple(-x for x in v)


def _foot(at, along):
    """The point of an axis nearest the origin, which is the axis's own wherever on it a shape was made."""
    t = sum(a * b for a, b in zip(at, along))
    return tuple(a - t * b for a, b in zip(at, along))


def _surface_of(face):
    """The surface a face lies on, as numbers two faces cut from it share, and what of them a move leaves as it was."""
    s = BRepAdaptor_Surface(face, False)
    kind = s.GetType()
    if kind == GeomAbs_Plane:
        axis = s.Plane().Axis()
        n = _steady(axis.Direction().Coord())
        return (kind, (*n, sum(a * b for a, b in zip(n, axis.Location().Coord())))), ()
    if kind == GeomAbs_Cylinder:
        c = s.Cylinder()
        d = _steady(c.Axis().Direction().Coord())
        return (kind, (*d, *_foot(c.Axis().Location().Coord(), d), c.Radius())), (c.Radius(),)
    if kind == GeomAbs_Cone:
        c = s.Cone()
        return (kind, (*_steady(c.Axis().Direction().Coord()), *c.Apex().Coord(), abs(c.SemiAngle()))), (abs(c.SemiAngle()),)
    if kind == GeomAbs_Sphere:
        c = s.Sphere()
        return (kind, (*c.Location().Coord(), c.Radius())), (c.Radius(),)
    if kind == GeomAbs_Torus:
        c = s.Torus()
        return (kind, (*_steady(c.Axis().Direction().Coord()), *c.Location().Coord(), c.MajorRadius(), c.MinorRadius())), (c.MajorRadius(), c.MinorRadius())
    # Any other surface by three points of it, at parameters every face cut from it shares.
    whole = BRep_Tool.Surface_s(face)
    u1, u2, v1, v2 = whole.Bounds()
    u1, u2, v1, v2 = [x if abs(x) < 1e6 else 0.0 for x in (u1, u2, v1, v2)]
    points = [whole.Value(u, v).Coord() for u, v in ((u1, v1), ((u1 + u2) / 2, (v1 + v2) / 2), (u2, v2))]
    return (kind, tuple(x for p in points for x in p)), ()


class Step:
    """One call of the program's that faces come from: its node, the numbers it is given, and the steps before it."""

    __slots__ = ("node", "role", "frames", "of")

    def __init__(self, node, role, frames, of=None):
        self.node = node
        self.role = role
        self.frames = frames
        self.of = of


class _Seen:
    """A face as a step or a cut of it left it; its inner point, and the side it looks to, worked out where asked."""

    __slots__ = ("face", "surface", "fixed", "step", "_inner")

    def __init__(self, face):
        self.face = face
        self.surface, self.fixed = _surface_of(face)
        self.step = None
        self._inner = None

    def inner(self, context):
        if self._inner is None:
            p, uv, s = gp_Pnt(), gp_Pnt2d(), BRepAdaptor_Surface(self.face)
            if BOPTools_AlgoTools3D.PointInFace_s(self.face, p, uv, context) != 0:
                uv = gp_Pnt2d((s.FirstUParameter() + s.LastUParameter()) / 2, (s.FirstVParameter() + s.LastVParameter()) / 2)
            at, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
            s.D1(uv.X(), uv.Y(), at, du, dv)
            out = du.Crossed(dv)
            if self.face.Orientation() == TopAbs_REVERSED:
                out.Reverse()
            self._inner = (at, out)
        return self._inner

    def looks_as(self, other, context):
        """Whether two faces of one surface look to the same side of it: a hole's wall looks against the tool's that cut it."""
        at, out = self.inner(context)
        kind, n = self.surface
        if kind == GeomAbs_Plane:
            away = gp_Vec(*n[:3])
            return (out.Dot(away) > 0) == (other.inner(context)[1].Dot(away) > 0)
        if kind in (GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Sphere):
            middle = n[:3] if kind == GeomAbs_Sphere else n[3:6]
            axis = None if kind == GeomAbs_Sphere else n[:3]

            def outward(seen):
                p, o = seen.inner(context)
                r = tuple(a - b for a, b in zip(p.Coord(), middle))
                if axis is not None:
                    along = sum(a * b for a, b in zip(r, axis))
                    r = tuple(a - along * b for a, b in zip(r, axis))
                return o.Dot(gp_Vec(*r)) > 0

            return outward(self) == outward(other)
        return self.face.Orientation() == other.face.Orientation()


class Sources:
    """Follows main.py as it runs, and tells of each face of what it shows the steps it came by."""

    def __init__(self, tree, main, params):
        self.main = main
        self.params = params
        self.context = IntTools_Context()
        self.nodes = []
        self.parents = {}
        self.scopes = {}
        self.calls = {}
        self.last = {}
        self.of_object = {}
        self.where = {}
        self.same = {}
        self.moved = {}
        self.cells = {}
        self.free = []
        self.faults = {}
        self.lines = []
        self.kept = []
        self._number(tree)

    # ------------------------------------------------------------- the program --

    def _number(self, tree):
        """Number the calls and operators to follow, while the tree is as it was written, and note what each name is given."""
        self.tree = tree
        stack = [(tree, tree)]
        while stack:
            node, scope = stack.pop()
            inside = node if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)) else scope
            for child in ast.iter_child_nodes(node):
                self.parents[child] = node
                stack.append((child, inside))
            given = self.scopes.setdefault(scope, {})

            def bind(target, value):
                for t in ast.walk(target):
                    if isinstance(t, ast.Name):
                        given.setdefault(t.id, []).append(value)

            if isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Tuple) and isinstance(node.value, ast.Tuple) and len(target.elts) == len(node.value.elts):
                        for t, v in zip(target.elts, node.value.elts):
                            bind(t, v)
                    elif not isinstance(target, (ast.Attribute, ast.Subscript)):
                        bind(target, node.value)
            elif isinstance(node, (ast.AnnAssign, ast.AugAssign, ast.NamedExpr)) and node.value is not None and isinstance(node.target, ast.Name):
                bind(node.target, node.value)
            elif isinstance(node, (ast.For, ast.comprehension)):
                bind(node.target, node)
            follow = isinstance(node, ast.Call) or (isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Mult, *_BOOLEANS))) or (isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name))
            if follow:
                node._cad_source = len(self.nodes)
                self.nodes.append(node)
                if isinstance(node, ast.Call):
                    self.calls[(node.lineno, node.end_lineno, node.col_offset, node.end_col_offset)] = node

    def followed(self, tree, chains):
        """`tree` with each numbered call and operator handing its value to `at` on its way; run in its place, it builds the same part."""

        class Chains(opcache.ChainBoolRewriter):
            def visit_BinOp(self, node):
                out = super().visit_BinOp(node)
                if out is not node and hasattr(node, "_cad_source"):
                    out._cad_source = node._cad_source
                return out

        def told(i, value, like):
            call = ast.Call(func=ast.Name(id="_cad_source_at", ctx=ast.Load()), args=[ast.Constant(value=i), value], keywords=[])
            return ast.copy_location(call, like)

        class Follow(ast.NodeTransformer):
            def visit_Call(self, node):
                self.generic_visit(node)
                return told(node._cad_source, node, node) if hasattr(node, "_cad_source") else node

            visit_BinOp = visit_Call

            def visit_AugAssign(self, node):
                self.generic_visit(node)
                if not hasattr(node, "_cad_source"):
                    return node
                name = ast.copy_location(ast.Name(id=node.target.id, ctx=ast.Load()), node)
                return [node, ast.copy_location(ast.Expr(value=told(node._cad_source, name, node)), node)]

        # A copy, so what a call was given is read afterwards as it was written.
        tree = copy.deepcopy(tree)
        return ast.fix_missing_locations(Follow().visit(Chains().visit(tree) if chains else tree))

    # ------------------------------------------------------------- as it runs --

    def at(self, i, value):
        """A followed call's or operator's value, handed straight back; what goes wrong in following it is not the program's, and is told beside the faces (`faults`)."""
        try:
            self._came(self.nodes[i], value, sys._getframe(1))
        except Exception as e:
            self.faults.setdefault(f"{type(e).__name__}: {e}", self.nodes[i].lineno)
        return value

    def _came(self, node, value, frame):
        self.last[node] = value
        if isinstance(value, bd.ShapeList):
            return
        shapes = [v for v in value if isinstance(v, bd.Shape)] if isinstance(value, (list, tuple)) else [value] if isinstance(value, bd.Shape) else []
        if shapes and _raw(shapes[0]) is not None:
            frames = self._frames(node, frame)
            for shape in shapes:
                self._made(node, shape, frames)
        # A builder's part is cut as its objects are made: followed cut by cut, so a wall is told from a later tool's that lies on it.
        if isinstance(node, ast.Call):
            builder = Builder._get_context(log=False)
            if isinstance(builder, bd.BuildPart) and builder._obj is not None and id(builder._obj) not in self.of_object:
                self._inherit(builder._obj, None)
                self._placed_out(builder)

    def _placed_out(self, builder):
        """A builder's part where its planes put it, which `p.part` is: its faces in their order, once for each plane."""
        was, out = self.of_object[id(builder._obj)], builder.part
        if out is builder._obj or not was:
            return
        seen = [_Seen(f) for f in _faces(out.wrapped)]
        for k, s in enumerate(seen if len(seen) % len(was) == 0 else ()):
            s.step = was[k % len(was)].step
        self._keep(out, seen)

    def _frames(self, node, frame):
        """The calls of main.py under way, innermost first: each its node, and the frame it runs in."""
        out = [(node, frame)]
        frame = frame.f_back
        while frame is not None and len(out) < _DEEP:
            if frame.f_code.co_filename == self.main:
                where = next((p for k, p in enumerate(frame.f_code.co_positions()) if k == frame.f_lasti // 2), None)
                call = self.calls.get((where[0], where[1], where[2], where[3])) if where else None
                if call is not None:
                    out.append((call, frame))
            frame = frame.f_back
        return [(n, {**f.f_globals, **f.f_locals}) for n, f in out]

    def _scope(self, node):
        while node in self.parents:
            node = self.parents[node]
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                return node
        return self.tree

    def _value(self, node, names):
        """What an operand written here was: a name's value, or the call's just made."""
        if isinstance(node, ast.Name):
            return names.get(node.id)
        return self.last.get(node)

    def _dotted(self, node, names):
        """What a name is, however many dots deep: `Plane.XZ.offset`."""
        if isinstance(node, ast.Name):
            return names.get(node.id, getattr(builtins, node.id, None))
        return getattr(self._dotted(node.value, names), node.attr, None) if isinstance(node, ast.Attribute) else self.last.get(node)

    def _called(self, node, names):
        """What a call calls."""
        return self._dotted(node.func, names)

    def _own_code(self, called):
        """Whether what is called is main.py's own function or class, whose making is told by the calls inside it."""
        if isinstance(called, type):
            return called.__module__ == "__main__"
        return getattr(getattr(called, "__code__", None), "co_filename", None) == self.main

    def _operands(self, node, names):
        """The shapes a call or a placement is given, and whether it is given edges or faces picked of one besides."""
        given = [node.right] if isinstance(node, ast.BinOp) else [node.func.value] if isinstance(node.func, ast.Attribute) else []
        if isinstance(node, ast.Call):
            given += [*node.args, *(k.value for k in node.keywords)]
        shapes, picked = [], False
        while given:
            x = given.pop(0)
            v = self._value(x, names)
            if isinstance(v, bd.Shape):
                shapes += [v] if _raw(v) is not None else []
            elif isinstance(v, (list, tuple)) and not isinstance(v, bd.ShapeList) and v and all(_raw(s) is not None and _solid(s.wrapped) for s in v):
                shapes += v
            elif isinstance(x, (ast.List, ast.Tuple)):
                given += x.elts
            elif isinstance(x, ast.Starred):
                given.append(x.value)
            else:
                picked = picked or self._shape(x, names)
        return shapes, picked

    def _made(self, node, shape, frames):
        if isinstance(node, ast.AugAssign) or (isinstance(node, ast.BinOp) and isinstance(node.op, _BOOLEANS)):
            return self._inherit(shape, None)
        names = frames[0][1]
        operands, picked = self._operands(node, names)
        if any(o is shape for o in operands):
            return None
        for o in operands:
            self._known(o)
        seen = [_Seen(f) for f in _faces(shape.wrapped)]
        # The same faces moved, turned or mirrored whole: each is the one it was, put elsewhere.
        for o in operands:
            was = self.of_object.get(id(o))
            if was and len(was) == len(seen) and all(a.surface[0] == b.surface[0] and all(abs(x - y) < _NEAR for x, y in zip(a.fixed, b.fixed)) for a, b in zip(was, seen)):
                steps = {}
                for a, b in zip(was, seen):
                    b.step = steps.setdefault(id(a.step), Step(node, "placed", frames, a.step))
                return self._keep(shape, seen)
        called = None if isinstance(node, ast.BinOp) else self._called(node, names)
        if called is None or called is bd.Compound:
            return self._inherit(shape, None)
        solid = _solid(shape.wrapped)
        if not seen or not solid:
            # A drawing: kept by its edges, which the walls pulled out of it hold.
            of = self._drawn(seen, shape, operands)
            step = Step(node, "drawn", frames, of)
            for s in seen:
                s.step = step
            self.lines.append((step, self._middles(shape)))
            return self._keep(shape, seen)
        # Edges and faces picked of a solid, as `fillet` is given, are that solid's as much as it is itself.
        if self._own_code(called) or picked or any(_solid(o.wrapped) for o in operands):
            return self._inherit(shape, Step(node, "made", frames))
        # What a call makes of numbers, or of a drawing, is its own, wherever else a face like it lies.
        drawn = {}
        for s in seen:
            of = self._line_on(s)
            s.step = drawn.setdefault(id(of), Step(node, "made", frames, of))
        return self._keep(shape, seen)

    def _middles(self, shape):
        """A drawing's edges by a point of each, in the part's own place: a sketch builder's are on its plane, and a line builder's in it on that."""
        builder, planes = Builder._get_context(log=False), []
        while isinstance(builder, (bd.BuildSketch, bd.BuildLine)):
            onto = [at.wrapped.Transformation() for at in builder.placements]
            planes = [o.Multiplied(p) for o in onto for p in planes] or onto
            builder = builder.builder_parent
        out = []
        for raw in _explored(shape.wrapped, TopAbs_EDGE):
            curve = BRepAdaptor_Curve(TopoDS.Edge(raw))
            # Not its middle: two lines that cross at both their middles would be one.
            p = curve.Value(curve.FirstParameter() + (curve.LastParameter() - curve.FirstParameter()) * 0.47)
            out += [p.Transformed(onto) for onto in planes] or [p]
        return out

    def _drawn(self, seen, shape, operands):
        """The drawing a drawing was made of: its operand's, or the lines drawn last where they bound it."""
        for o in operands:
            was = next((step for step, _ in reversed(self.lines) if self.of_object.get(id(o)) and any(s.step is step for s in self.of_object[id(o)])), None)
            if was:
                return was
        if not seen:
            return None
        edges = self._middles(shape)
        return next((step for step, points in reversed(self.lines) if any(p.Distance(q) < _NEAR for p in points for q in edges)), None)

    def _line_on(self, seen):
        """The drawing a wall was pulled out of, whose line it holds."""
        for step, points in reversed(self.lines):
            if any(self.context.IsValidPointForFace(p, seen.face, _NEAR) for p in points[:64]):
                return step
        return None

    def _known(self, shape):
        """The faces of a shape as they were kept, or as they are now where it was made unseen, or moved since by its `location`."""
        if self.where.get(id(shape)) != hash(shape.wrapped):
            self._inherit(shape, None)
        return self.of_object[id(shape)]

    def _keep(self, shape, seen):
        self.of_object[id(shape)] = seen
        # Its hash and not itself: `location` moves the very shape held here.
        self.where[id(shape)] = hash(shape.wrapped)
        # Held, so no later object is given its id.
        self.kept.append(shape)
        for s in seen:
            self.same.setdefault(hash(s.face), []).append(s)
            self.moved.setdefault(hash(s.face.Located(TopLoc_Location())), []).append(s)
            self.cells.setdefault(self._cell(s.surface), []).append(s)
            if s.step is not None and s.surface[0] not in _ANALYTIC:
                self.free.append(s)

    def _inherit(self, shape, own):
        """Faces a cut, a join or a rounding left: each the last one seen that it is a piece of, or the call's `own`."""
        seen = []
        for face in _faces(shape.wrapped):
            met = next((s for s in reversed(self.same.get(hash(face), ())) if s.face.IsSame(face)), None)
            s = _Seen(face) if met is None or met.face.Orientation() != face.Orientation() else met
            if s is not met:
                s.step = met.step if met else self._piece_of(s) or self._elsewhere(s) or self._lying_on(s) or own
            seen.append(s)
        self._keep(shape, seen)

    @staticmethod
    def _cell(surface):
        kind, numbers = surface
        return (kind, *(round(x / _CELL) for x in numbers))

    def _alike(self, surface):
        """The faces seen on this surface, those in the next cell too where a number lies by the border."""
        kind, numbers = surface
        keys = [(kind,)]
        for x in numbers:
            near = {round((x - _NEAR) / _CELL), round((x + _NEAR) / _CELL)}
            keys = [(*k, c) for k in keys for c in near]
            if len(keys) > 64:
                break
        return [s for k in keys for s in self.cells.get(k, ())]

    def _piece_of(self, seen):
        against = None
        at = None
        for s in reversed(sorted(self._alike(seen.surface), key=lambda s: s.step is not None)):
            if s.step is None:
                break
            at = at or seen.inner(self.context)[0]
            if not self.context.IsValidPointForFace(at, s.face, _NEAR):
                continue
            if s.looks_as(seen, self.context):
                return s.step
            against = against or s.step
        return against

    def _elsewhere(self, seen):
        """What made a face that a place set by hand, `lid.position = ...`, or a joint has moved since: the one it shares its shape with."""
        bare = seen.face.Located(TopLoc_Location())
        return next((s.step for s in reversed(self.moved.get(hash(bare), ())) if s.step is not None and s.face.IsPartner(seen.face)), None)

    def _lying_on(self, seen):
        """What made a freeform face whose surface a cut wrote anew, its parameters no longer those it was made with: the last freeform face it lies on."""
        if seen.surface[0] in _ANALYTIC:
            return None
        at = seen.inner(self.context)[0]
        return next((s.step for s in reversed(self.free[-_MOST_FREE:]) if self.context.IsValidPointForFace(at, s.face, 10 * _NEAR)), None)

    # ------------------------------------------------------------- afterwards --

    def told(self, held, smap):
        """
        The faces of each solid shown, as the build numbers solids and faces, each with which of `sources` it came by:
        `held` are its solids, each with the piece it is of and that piece's place above it.
        """
        faces, sources, index = [], [], {}
        for body, (leaf, solid, above) in enumerate(held):
            steps = {}
            for s in self._known(leaf):
                steps.setdefault(hash(s.face), []).append(s)
            placed = solid.moved(above).wrapped
            for face, shown in zip(_faces(solid.wrapped), _faces(placed)):
                props = GProp_GProps()
                BRepGProp.SurfaceProperties_s(shown, props)
                middle = props.CentreOfMass()
                said = {"body": body, "area": round(props.Mass(), 4), "center": [round(x, 4) for x in middle.Coord()], "surface": mesh.surface_raw(shown)}
                step = next((s.step for s in steps.get(hash(face), ()) if s.face.IsSame(face)), None)
                if step is not None:
                    if id(step) not in index:
                        index[id(step)] = len(sources)
                        sources.append(self._source(step, smap))
                    said["source"] = index[id(step)]
                faces.append(said)
        return {"faces": faces, "sources": sources, "faults": [f"line {line}: {said}" for said, line in self.faults.items()]}

    def _source(self, step, smap):
        steps = []
        while step is not None and len(steps) < _DEEP:
            for said in self._step(step, smap):
                if said not in steps:
                    steps.append(said)
            step = step.of
        return steps

    def _step(self, step, smap):
        """A step as it is told: its own call, what its builder's block places it by, and the calls of main.py's functions it was made in."""
        out = []
        for k, (node, names) in enumerate(step.frames):
            role = step.role if k == 0 else "called"
            given = node.left if isinstance(node, ast.BinOp) else node
            out.append(self._said(role, node, given, names, step.frames[k:], smap))
            for call in self._blocks(node, names):
                out.append(self._said("placed", call, call, names, step.frames[k:], smap))
        return out

    def _blocks(self, node, names):
        """The `with Locations(...)` and `with BuildSketch(plane)` calls a call stands in, where they say a place."""
        while node in self.parents:
            node = self.parents[node]
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                return
            for item in node.items if isinstance(node, ast.With) else ():
                call = item.context_expr
                called = self._called(call, names) if isinstance(call, ast.Call) else None
                if isinstance(called, type) and (issubclass(called, LocationList) or (issubclass(called, Builder) and call.args)):
                    yield call

    def _said(self, role, node, given, names, frames, smap):
        settings, numbers = [], []
        self._reads(given, names, frames, settings, numbers, smap, set(), True)
        start, end, _ = smap.slice_node(node)
        return {"role": role, "line": node.lineno, "endLine": node.end_lineno, "start": start, "end": end, "settings": settings, "numbers": numbers if len(numbers) <= _MOST_NUMBERS else []}

    def _reads(self, node, names, frames, settings, numbers, smap, gone, direct):
        """The settings the numbers under `node` are worked out of, each once, and its plain numbers given as they stand (`direct`)."""
        if isinstance(node, ast.Call):
            called = self._called(node, names)
            labels = _labels(called, node, self._dotted(node.args[0], names) if node.args else None)
            inner = [node.func.value] if isinstance(node.func, ast.Attribute) and not isinstance(names.get(getattr(node.func.value, "id", "")), type(sys)) else []
            for x in inner:
                self._reads(x, names, frames, settings, numbers, smap, gone, False)
            # What `round` or `max` is given says nothing of the part by its name there.
            named = getattr(called, "__module__", None) not in ("builtins", "math")
            for label, x, whole in labels:
                if not self._shape(x, names):
                    self._argument(x, label, names, frames, settings, numbers, smap, gone, direct and named, whole)
        elif isinstance(node, ast.Name):
            self._name(node.id, names, frames, settings, numbers, smap, gone)
        elif not self._shape(node, names):
            for child in ast.iter_child_nodes(node):
                self._reads(child, names, frames, settings, numbers, smap, gone, direct and isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult))

    def _argument(self, node, label, names, frames, settings, numbers, smap, gone, direct, whole=False):
        value = _literal(node)
        if value is not None:
            if direct:
                start, end, _ = smap.slice_node(node)
                said = {"label": label, "line": node.lineno, "start": start, "end": end, "value": value, **({"whole": True} if whole else {})}
                if said not in numbers:
                    numbers.append(said)
        elif isinstance(node, (ast.Tuple, ast.List)):
            for k, x in enumerate(node.elts):
                of = "xyz"[k] if isinstance(node, ast.Tuple) and len(node.elts) <= 3 else str(k + 1)
                of = of if label in _POINTS else f"{label} {of}"
                self._argument(x, of, names, frames, settings, numbers, smap, gone, direct)
        else:
            self._reads(node, names, frames, settings, numbers, smap, gone, direct)

    def _shape(self, node, names):
        """Whether this is a shape, or edges or faces picked of one: told by its own steps, or by none."""
        value = self._value(node, names)
        if value is None and isinstance(node, (ast.Subscript, ast.Attribute)):
            return self._shape(node.value, names)
        return isinstance(value, (bd.Shape, bd.ShapeList, GroupBy, Builder)) or (isinstance(value, (list, tuple)) and bool(value) and isinstance(value[0], bd.Shape))

    def _name(self, name, names, frames, settings, numbers, smap, gone):
        scope = self._scope(frames[0][0]) if frames else self.tree
        local = scope if scope is not self.tree and (name in self.scopes.get(scope, {}) or name in _parameters(scope)) else self.tree
        if (local, name) in gone:
            return
        gone.add((local, name))
        if local is self.tree and name in self.params:
            if name not in settings:
                settings.append(name)
            return
        value = names.get(name)
        if callable(value) or isinstance(value, (bd.Shape, bd.ShapeList, Builder, type(sys))):
            return
        for given in self.scopes.get(local, {}).get(name, ()):
            loops = isinstance(given, (ast.For, ast.comprehension))
            given = _turn(given, name, names) if loops else given
            self._argument(given, name, names, frames, settings, numbers, smap, gone, _literal(given) is not None or isinstance(given, ast.Call))
        # A function's own parameter is what its caller gave it.
        if local is not self.tree and len(frames) > 1:
            call, outer = frames[1]
            for given in _given_as(scope, call, name):
                self._argument(given, name, outer, frames[1:], settings, numbers, smap, gone, True)


def _literal(node):
    """A number written out, its sign with it."""
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        value = _literal(node.operand)
        return None if value is None else -value if isinstance(node.op, ast.USub) else value
    return node.value if isinstance(node, ast.Constant) and type(node.value) in (int, float) else None


def _turn(loop, name, names):
    """What a loop gives `name` on the turn it is on, where its values are written out: `(-15, 5)` of `for x, y in [(-15, 5), (15, 5)]`; else all it goes over."""
    targets = loop.target.elts if isinstance(loop.target, ast.Tuple) else [loop.target]
    for row in loop.iter.elts if isinstance(loop.iter, (ast.Tuple, ast.List)) else ():
        given = row.elts if isinstance(loop.target, ast.Tuple) and isinstance(row, (ast.Tuple, ast.List)) else [row]
        if len(given) == len(targets) and all(isinstance(t, ast.Name) and _literal(g) in (None, names.get(t.id)) for t, g in zip(targets, given)):
            return next((g for t, g in zip(targets, given) if t.id == name), loop.iter)
    return loop.iter


def _parameters(scope):
    a = scope.args
    return [p.arg for p in (*a.posonlyargs, *a.args, *a.kwonlyargs)]


def _given_as(scope, call, name):
    """What a call gives a function's parameter `name`."""
    a = scope.args
    places = [p.arg for p in (*a.posonlyargs, *a.args)]
    if places[:1] == ["self"]:
        places = places[1:]
    yield from (k.value for k in call.keywords if k.arg == name)
    if name in places and places.index(name) < len(call.args):
        yield call.args[places.index(name)]


def _placing(called, args, first):
    """The arguments of a place and of a rotation, `first` being what the first one is: named so that degrees read as such, which build123d's X, Y and Z do not say."""
    listed = [isinstance(x, (ast.Tuple, ast.List)) for x in args]
    if issubclass(called, bd.Rotation):
        return ["axis", "angle"] if isinstance(first, bd.Axis) else ["rotation"] if listed[:1] == [True] else ["rotation x", "rotation y", "rotation z"]
    if issubclass(called, bd.Pos):
        return ["position"] if listed[:1] == [True] else ["x", "y", "z"]
    # A place, then an angle, a rotation with or without its order, or a direction and the angle about it.
    about = len(args) == 3 and not isinstance(args[2], ast.Attribute)
    return ["position", "direction" if about else "rotation" if listed[1:2] == [True] else "angle", "angle"]


def _labels(called, call, first):
    """Each argument of a call by the name its function gives it, and whether the function takes only whole numbers there: a count."""
    names, whole, keyed = [], set(), {}
    if isinstance(called, type) and issubclass(called, bd.Location):
        names = _placing(called, call.args, first)
        keyed = {"orientation": "rotation", **{k: f"rotation {k.lower()}" if issubclass(called, bd.Rotation) else k.lower() for k in "XYZ"}}
    elif called is not None:
        try:
            of = inspect.signature(called.__init__ if isinstance(called, type) else called)
            for p in of.parameters.values():
                if p.annotation in (int, "int"):
                    whole.add(p.name)
                if p.kind == p.VAR_POSITIONAL:
                    rest = len(call.args) - len(names)
                    names += [p.name] if rest == 1 else [f"{p.name} {k + 1}" for k in range(rest)]
                elif p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD) and p.name != "self":
                    names.append(p.name)
        except (TypeError, ValueError):
            pass
    for k, x in enumerate(call.args):
        label = names[k] if k < len(names) else f"number {k + 1}"
        yield label, (x.value if isinstance(x, ast.Starred) else x), label in whole
    for k in call.keywords:
        yield keyed.get(k.arg, k.arg or "number"), k.value, k.arg in whole

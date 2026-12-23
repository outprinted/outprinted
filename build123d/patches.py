# Shipped Liberation font registration, fixes of build123d's own bugs, and lazy bd_warehouse thread/gear/fastener/bearing patches.
import __future__
import ast
import copy
import functools
import importlib.abc
import importlib.util
import inspect
import math
import os
import sys
import textwrap


# Fonts the build under way was told are not installed: each build is told of each once.
_warned_fonts = set()


def register_shipped_fonts(directory):
    """Register bundled Liberation fonts under their names and metric aliases before system fonts, once in a
    process; each build calls it as it starts, and is told again of a font a build before it in the process was."""
    _warned_fonts.clear()
    if not directory or not os.path.isdir(directory):
        return
    from build123d.text import FONT_ASPECT, FontManager
    from OCP.Font import (
        Font_FA_Bold,
        Font_FA_BoldItalic,
        Font_FA_Italic,
        Font_FA_Regular,
        Font_StrictLevel_Aliases,
        Font_StrictLevel_Strict,
        Font_SystemFont,
    )
    from OCP.TCollection import TCollection_AsciiString

    if getattr(FontManager, "_shipped_ready", False):
        return
    # On headless Windows accounts os.getlogin() can fail inside build123d's FontManager.
    try:
        fm = FontManager()
    except OSError:
        orig_reg = FontManager.register_system_fonts
        FontManager.register_system_fonts = lambda self: None
        try:
            fm = FontManager()
        finally:
            FontManager.register_system_fonts = orig_reg

    mgr = fm.manager
    shipped = {
        "Sans": ("Liberation Sans", "Arial", "Helvetica", "sans-serif"),
        "Serif": ("Liberation Serif", "Times New Roman", "Times", "serif"),
        "Mono": ("Liberation Mono", "Courier New", "Courier", "monospace"),
    }
    aspects = (
        (Font_FA_Regular, "Regular"),
        (Font_FA_Bold, "Bold"),
        (Font_FA_Italic, "Italic"),
        (Font_FA_BoldItalic, "BoldItalic"),
    )
    for family, names in shipped.items():
        for name in names:
            sf = Font_SystemFont(TCollection_AsciiString(name))
            for aspect, suffix in aspects:
                path = os.path.join(directory, f"Liberation{family}-{suffix}.ttf")
                if os.path.isfile(path):
                    sf.SetFontPath(aspect, TCollection_AsciiString(path))
            mgr.RegisterFont(sf, True)
            if name in ("sans-serif", "serif", "monospace"):
                mgr.RemoveFontAlias(TCollection_AsciiString(name), TCollection_AsciiString(""))
                mgr.AddFontAlias(TCollection_AsciiString(name), TCollection_AsciiString(f"Liberation {family}"))

    def find_shipped(self, name, style):
        found = self.manager.FindFont(TCollection_AsciiString(name), Font_StrictLevel_Aliases, FONT_ASPECT[style], False)
        if found is not None:
            return found
        key = str(name or "").strip()
        if key and key not in _warned_fonts:
            _warned_fonts.add(key)
            import warnings

            warnings.warn(
                f"font {key!r} is not installed; falling back to 'Liberation Sans' (shipped: Liberation Sans, Liberation Serif, Liberation Mono, or pass font_path='assets/<file>.ttf')",
                UserWarning,
                stacklevel=2,
            )
        return self.manager.FindFont(TCollection_AsciiString("Liberation Sans"), Font_StrictLevel_Strict, FONT_ASPECT[style], False)

    FontManager.find_font = find_shipped
    registered = FontManager.register_font

    @functools.wraps(registered)
    def register_font(self, path, *args, **kwargs):
        # OpenCascade keeps a font file's path for the rest of its process, after the run's folder holding it is
        # gone: marked, a build that registers one is the last its Windows worker runs (warm.py `_library`).
        FontManager._cad_registered = True
        return registered(self, path, *args, **kwargs)

    FontManager.register_font = register_font
    FontManager._shipped_ready = True


def _rewritten(func, old, new):
    """`func` compiled again from its own source with the text `old` written `new`, in its module and at its own lines, so a traceback names its file and line as before; None where its source no longer says `old`, a build123d that changed it."""
    source = inspect.getsource(func)
    if source.count(old) != 1:
        return None
    tree = ast.parse(textwrap.dedent(source.replace(old, new)))
    ast.increment_lineno(tree, inspect.getsourcelines(func)[1] - 1)
    scope = {}
    # Annotations left unevaluated: they name classes the module imports only for type checkers.
    exec(compile(tree, inspect.getsourcefile(func), "exec", flags=__future__.annotations.compiler_flag, dont_inherit=True), func.__globals__, scope)
    made = scope[func.__name__]
    made = getattr(made, "__func__", made)  # a classmethod's own function
    made.__qualname__ = func.__qualname__
    return made


def _recompiled(owner, name, old, new):
    """Sets `owner.name` to itself rewritten (`_rewritten`), logging a warning if upstream source changed."""
    made = _rewritten(getattr(owner, name), old, new)
    if made is not None:
        setattr(owner, name, made)
    else:
        sys.stderr.write(f"warning: build123d patch skipped because {owner}.{name} changed upstream\n")


def install_build123d_fixes():
    """Fix bugs of build123d 0.13 that programs meet, each where it is (src/cad/build123d/half.test.ts), and keep in the order found what it returns in a set's order, which moves from run to run."""
    import build123d as bd
    import build123d.operations_generic as generic
    import build123d.topology.composite as composite
    import build123d.topology.one_d as one_d
    import build123d.topology.shape_core as shape_core
    import build123d.topology.three_d as three_d

    if getattr(bd, "_cad_fixed", False):
        return

    # Offset of a face whose holes grow into its outline: build123d unwraps the face it cut from, not the cut.
    _recompiled(generic, "offset", "new_faces.append(new_face.unwrap(fully=True))", "new_faces.append(subtraction.unwrap(fully=True))")
    bd.offset = generic.offset

    # A set of shapes is in the order of their hashes, their addresses: what & and touch() gave, and its order, moved from run to run.
    _recompiled(shape_core.Shape, "intersect", "ShapeList(set(next_set))", "ShapeList(dict.fromkeys(next_set))")
    _recompiled(shape_core.Shape, "_ocp_section", "ShapeList(set(vertices))", "ShapeList(dict.fromkeys(vertices))")
    for owner, name in ((three_d.Mixin3D, "_intersect"), (three_d.Solid, "touch"), (composite.Compound, "_intersect"), (composite.Compound, "touch")):
        _recompiled(owner, name, "ShapeList(set(results))", "ShapeList(dict.fromkeys(results))")

    def shared(self, other):
        theirs = set(other)
        return bd.ShapeList(s for s in dict.fromkeys(self) if s in theirs)

    def without(self, other):
        theirs = set(other)
        return bd.ShapeList(s for s in dict.fromkeys(self) if s not in theirs)

    bd.ShapeList.__and__ = functools.wraps(bd.ShapeList.__and__)(shared)
    bd.ShapeList.__sub__ = functools.wraps(bd.ShapeList.__sub__)(without)

    located = bd.Location.__init__

    @functools.wraps(located)
    def location(self, *args, **kwargs):
        # Location(plane, plane_offset), whose offset build123d drops: the offset is in the plane's coordinates.
        plane = kwargs.get("plane") if "plane" in kwargs else (args[0] if args else None)
        offset = kwargs.get("plane_offset") if "plane_offset" in kwargs else (args[1] if len(args) == 2 and not kwargs else None)
        if set(kwargs) <= {"plane", "plane_offset"} and len(args) + len(kwargs) == 2 and isinstance(plane, bd.Plane) and offset is not None and not isinstance(offset, (int, float)):
            located(self, (bd.Location(plane) * bd.Location(bd.Vector(offset))).wrapped)
        else:
            located(self, *args, **kwargs)

    bd.Location.__init__ = location

    # Color(0), black, which build123d takes for no color code and makes white.
    _recompiled(bd.Color, "__init__", "elif color_code:", "elif color_code is not None:")

    def intersecting_line(self, start, direction, other, mode=bd.Mode.ADD):
        # The nearest intersection ahead of the start: build123d measured those behind it too and drew the line forward by their distance.
        start = bd.Vector(start)
        direction = bd.Vector(direction).normalized()
        axis = bd.Axis(start, direction)
        ahead = [t for edge in other.edges() for p in edge.find_intersection_points(axis) if (t := (p - start).dot(direction)) > bd.TOLERANCE]
        if not ahead:
            raise ValueError("No intersections found ahead of the start point")
        bd.BaseEdgeObject.__init__(self, bd.Edge.make_line(start, start + direction * min(ahead)), mode=mode)

    bd.IntersectingLine.__init__ = functools.wraps(bd.IntersectingLine.__init__)(intersecting_line)

    at = one_d.Mixin1D.location_at

    @functools.wraps(at)
    def location_at(self, distance, position_mode=bd.PositionMode.PARAMETER, frame_method=bd.FrameMethod.FRENET, x_dir=None):
        # A wire's corrected frame by parameter, whose parameter build123d divided by the length again.
        if isinstance(self, bd.Wire) and frame_method == bd.FrameMethod.CORRECTED and position_mode == bd.PositionMode.PARAMETER:
            return at(self, distance * self.length, bd.PositionMode.LENGTH, frame_method, x_dir)
        return at(self, distance, position_mode, frame_method, x_dir)

    one_d.Mixin1D.location_at = location_at

    wrapped = bd.Face.wrap_faces

    @functools.wraps(wrapped)
    def wrap_faces(self, faces, path, start=0.0):
        # Wraps copies: build123d moved the faces it was given.
        return wrapped(self, [copy.copy(f) for f in faces], path, start)

    bd.Face.wrap_faces = wrap_faces

    # A round section centered on its path, a wire's or a tube's: OCCT's corrected Frenet frame, which build123d sweeps
    # on, loses its way where a spline runs straight between turns, and the sweep fails or comes out valid but
    # bulging a fifth too big. Turning a round section about its path changes nothing, so it sweeps on the discrete
    # trihedron, which needs no curvature to keep it square to the path.
    swept = three_d.Solid.sweep.__func__
    discrete = _rewritten(swept, "builder.SetMode(is_frenet)", "builder.SetDiscreteMode()")

    def round_on(section, inner_wires, path):
        # A circle, or circles about one center, centered on the start of the path and square to it.
        wires = [section.outer_wire(), *section.inner_wires()] if isinstance(section, bd.Face) else [section, *(inner_wires or [])]
        start, along = path.position_at(0), path.tangent_at(0)
        return all(
            edge.geom_type == bd.GeomType.CIRCLE and (edge.arc_center - start).length < 1e-4 and abs(abs(edge.normal().dot(along)) - 1) < 1e-6
            for wire in wires
            for edge in wire.edges()
        )

    if discrete is not None:

        @functools.wraps(swept)
        def sweep(cls, section, path, inner_wires=None, make_solid=True, is_frenet=False, mode=None, transition=bd.Transition.TRANSFORMED):
            chosen = discrete if mode is None and round_on(section, inner_wires, path) else swept
            return chosen(cls, section, path, inner_wires, make_solid, is_frenet, mode, transition)

        three_d.Solid.sweep = classmethod(sweep)
    bd._cad_fixed = True


def _patch_bd_warehouse_thread(mod, opcache):
    """Extend thread profile flanks into core overlap and fuse separate turns into one solid."""
    if getattr(mod, "_cad_thread_patched", False):
        return
    import build123d as bd
    from build123d import BasePartObject, BuildLine, BuildSketch, Keep, Mode, Plane, Polyline, make_face, mirror
    from OCP.BOPAlgo import BOPAlgo_GlueEnum
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse

    orig_init = mod.Thread.__init__
    orig_whitworth_init = getattr(mod, "WhitworthThread", None).__init__ if hasattr(mod, "WhitworthThread") else None

    def _fuse_sweep(sweep, profile_face, pitch):
        pieces = sweep.solids()
        if not pieces:
            return sweep
        if len(pieces) == 1:
            pieces[0].label = "thread"
            return pieces[0]
        xs = [v.X for v in profile_face.vertices()]
        if max(xs) - min(xs) >= pitch - 1e-7:
            return sweep
        fuse = BRepAlgoAPI_Fuse()
        fuse.SetGlue(BOPAlgo_GlueEnum.BOPAlgo_GlueFull)
        solids = pieces[0]._bool_op(pieces[:1], pieces[1:], fuse).solids()
        if len(solids) != 1:
            raise RuntimeError(f"Thread: its loops fused into {len(solids)} solids, where they make one")
        solids[0].label = "thread"
        return solids[0]

    def _fresh_wrapper(shape):
        raw = getattr(shape, "wrapped", None)
        if raw is None or raw.IsNull():
            return shape
        fresh = bd.Shape.cast(raw.Located(raw.Location()))
        fresh.label = shape.label
        return fresh

    def profile(t):
        height = t.apex_radius - t.root_radius
        overlap = -t.interference * math.copysign(1, height)
        if overlap == 0:
            return t.thread_profile
        spread = (t.root_width - t.apex_width) / abs(height) if height != 0 else 0.0
        depth = abs(overlap) / 2
        if spread > 0:
            depth = min(depth, (t.pitch - t.root_width) / 2 / spread)
        depth = max(depth, 0.0)
        sunk = -depth if overlap < 0 else depth
        run_on = sunk / height if height != 0 else 0.0
        right = t.root_width / 2 + (t.apex_width / 2 + t.apex_offset - t.root_width / 2) * run_on
        left = -t.root_width / 2 + (-t.apex_width / 2 + t.apex_offset + t.root_width / 2) * run_on
        with BuildSketch(mode=Mode.PRIVATE) as face:
            with BuildLine():
                Polyline(
                    (right, overlap),
                    (right, sunk),
                    (t.apex_width / 2 + t.apex_offset, height),
                    (-t.apex_width / 2 + t.apex_offset, height),
                    (left, sunk),
                    (left, overlap),
                    close=True,
                )
                if not t.right_hand:
                    mirror(about=Plane.XZ, mode=Mode.REPLACE)
            make_face()
        return face.faces()[0]

    def patched_init(
        self,
        apex_radius,
        apex_width,
        root_radius,
        root_width,
        pitch,
        length,
        apex_offset=0.0,
        interference=0.2,
        hand="right",
        taper_angle=None,
        end_finishes=("raw", "raw"),
        simple=False,
        manufacturing_compensation=0.0,
        rotation=(0, 0, 0),
        align=None,
        mode=Mode.ADD,
    ):
        orig_init(
            self,
            apex_radius,
            apex_width,
            root_radius,
            root_width,
            pitch,
            length,
            apex_offset,
            interference,
            hand,
            taper_angle,
            end_finishes,
            True,
            manufacturing_compensation,
            rotation,
            align,
            Mode.PRIVATE,
        )
        self.simple = simple
        self.thread_profile = profile(self)
        if simple:
            self.mode = Mode.PRIVATE
            return
        tkey = opcache.make_op_key(
            "bd_thread",
            float(self.apex_radius),
            float(self.root_radius),
            float(self.pitch),
            float(self.length),
            float(self.interference),
            float(apex_offset),
            float(apex_width),
            float(root_width),
            str(hand),
            str(self.end_finishes),
            float(self.manufacturing_compensation),
        )

        def made():
            sweep = mod._ThreadSweep(
                thread_profile=self.thread_profile,
                apex_radius=self.apex_radius,
                root_radius=self.root_radius,
                pitch=self.pitch,
                length=self.length,
                hand=hand,
                end_finishes=self.end_finishes,
                manufacturing_compensation=self.manufacturing_compensation,
            )
            self.thread_loops = sweep.thread_loops
            return _fuse_sweep(sweep, self.thread_profile, self.pitch)

        def from_kept(raw):
            self.thread_loops = (self.length + self.pitch * (1 - self.end_finishes.count("fade"))) / self.pitch
            part = bd.Shape.cast(raw.Located(raw.Location()))
            part.label = "thread"
            return part

        BasePartObject.__init__(
            self,
            part=_fresh_wrapper(opcache.kept(tkey, made, from_kept)),
            rotation=rotation,
            align=align,
            mode=mode,
        )

    mod.Thread.__init__ = patched_init

    if orig_whitworth_init is not None:

        def _trimmed_whitworth_profile(t):
            # Inset the full-pitch Whitworth profile slightly along X so adjacent helical turns
            # do not graze along a coincident B-spline ribbon and can glue-fuse into one valid solid.
            prof = t.thread_profile
            bb = prof.bounding_box()
            dx = min(0.005, t.pitch * 0.005)
            half = t.pitch / 2 - dx
            if half <= 0:
                return prof
            cx = (bb.min.X + bb.max.X) / 2
            cut = prof.split(Plane.YZ.offset(cx + half), keep=Keep.BOTTOM)
            if cut is None:
                return prof
            cut = cut.split(Plane.YZ.offset(cx - half), keep=Keep.TOP)
            if cut is None:
                return prof
            faces = [cut] if isinstance(cut, bd.Face) else list(cut.faces())
            return faces[0] if faces else prof

        def patched_whitworth_init(
            self,
            major_diameter,
            pitch,
            length,
            external=True,
            hand="right",
            end_finishes=("fade", "square"),
            interference=0.2,
            simple=False,
            crest_truncation=0.0,
            manufacturing_compensation=0.0,
            rotation=(0, 0, 0),
            align=None,
            mode=Mode.ADD,
        ):
            orig_whitworth_init(
                self,
                major_diameter,
                pitch,
                length,
                external,
                hand,
                end_finishes,
                interference,
                True,
                crest_truncation,
                manufacturing_compensation,
                rotation,
                align,
                Mode.PRIVATE,
            )
            self.simple = simple
            if simple:
                self.mode = Mode.PRIVATE
                return
            self.thread_profile = _trimmed_whitworth_profile(self)
            wkey = opcache.make_op_key(
                "bd_whitworth_thread",
                float(self.major_diameter),
                float(self.pitch),
                float(self.length),
                bool(self.external),
                str(self.hand),
                str(self.end_finishes),
                float(self.interference),
                float(self.crest_truncation),
                float(self.manufacturing_compensation),
            )

            def made():
                sweep = mod._ThreadSweep(
                    thread_profile=self.thread_profile,
                    apex_radius=self.apex_radius,
                    root_radius=self.root_radius,
                    pitch=self.pitch,
                    length=self.length,
                    hand=self.hand,
                    end_finishes=self.end_finishes,
                    manufacturing_compensation=self.manufacturing_compensation,
                )
                self.thread_loops = sweep.thread_loops
                return _fuse_sweep(sweep, self.thread_profile, self.pitch)

            def from_kept(raw):
                self.thread_loops = (self.length + self.pitch * (1 - self.end_finishes.count("fade"))) / self.pitch
                part = bd.Shape.cast(raw.Located(raw.Location()))
                part.label = "thread"
                return part

            BasePartObject.__init__(
                self,
                part=_fresh_wrapper(opcache.kept(wkey, made, from_kept)),
                rotation=rotation,
                align=align,
                mode=mode,
            )

        mod.WhitworthThread.__init__ = patched_whitworth_init

    orig_iso_init = getattr(mod, "IsoThread", None).__init__ if hasattr(mod, "IsoThread") else None
    if orig_iso_init is not None:

        def patched_iso_init(self, *args, **kwargs):
            orig_iso_init(self, *args, **kwargs)
            # Upstream IsoThread(simple=True) nullifies self.wrapped while leaving mode=Mode.ADD,
            # which raises AssertionError during BuildPart context publication.
            if self.simple:
                self.mode = Mode.PRIVATE

        mod.IsoThread.__init__ = patched_iso_init

    mod._cad_thread_patched = True


def _patch_bd_warehouse_gear(mod, opcache):
    """Cache SpurGear solids by their scalar dimensions across builds."""
    if getattr(mod, "_cad_gear_patched", False):
        return
    import build123d as bd
    from build123d import Align, BasePartObject, Mode

    def patched_gear_init(
        self,
        module,
        tooth_count,
        pressure_angle,
        thickness,
        root_fillet=None,
        addendum=None,
        dedendum=None,
        rotation=(0, 0, 0),
        align=Align.CENTER,
        mode=Mode.ADD,
    ):
        gkey = opcache.make_op_key(
            "bd_spurgear",
            float(module),
            int(tooth_count),
            float(pressure_angle),
            float(thickness),
            None if root_fillet is None else float(root_fillet),
            None if addendum is None else float(addendum),
            None if dedendum is None else float(dedendum),
        )

        # Built unrotated and unaligned, so a gear placed anywhere is the one kept.
        def made():
            plan = mod.SpurGearPlan(module, tooth_count, pressure_angle, root_fillet, addendum, dedendum)
            self.pitch_radius = plan.pitch_radius
            self.base_radius = plan.base_radius
            self.addendum_radius = plan.addendum_radius
            self.root_radius = plan.root_radius
            return bd.extrude(plan, amount=thickness)

        def from_kept(raw):
            pr = module * tooth_count / 2.0
            self.pitch_radius = pr
            self.base_radius = pr * math.cos(math.radians(pressure_angle))
            self.addendum_radius = pr + (module if addendum is None else addendum)
            self.root_radius = pr - (1.25 * module if dedendum is None else dedendum)
            return bd.Part(raw)

        BasePartObject.__init__(self, opcache.kept(gkey, made, from_kept), rotation, align, mode)
        if hasattr(mod, "alloy_steel") and hasattr(mod, "AlloySteel") and hasattr(mod, "black_oxide"):
            self.material = mod.alloy_steel(grade=mod.AlloySteel.G4140_QUENCHED_TEMPERED, finish=mod.black_oxide())

    mod.SpurGear.__init__ = patched_gear_init
    mod._cad_gear_patched = True


def _json_scalars(obj):
    """Extract JSON-serializable instance attributes set by a bd_warehouse constructor for cache restoration."""
    skip = {"wrapped", "_wrapped", "joints", "children", "parent", "topo_path", "material", "rotation", "mode", "for_construction", "hole_locations"}
    out = {}
    for k, v in vars(obj).items():
        if k.startswith("_") or k in skip:
            continue
        if isinstance(v, (bool, int, float, str, type(None))):
            out[k] = v
        elif isinstance(v, dict) and all(isinstance(dk, str) and isinstance(dv, (bool, int, float, str, type(None))) for dk, dv in v.items()):
            out[k] = dict(v)
    return out


def _make_as_kept(part, opcache, kind, said, construct, rotation=(0, 0, 0), align=None, mode=None):
    """
    Make `part`, a bd_warehouse part `said` to be of those dimensions, of what its own constructor (`construct`) made of
    the first of them, kept across builds: the shape, unrotated and unaligned, the names and numbers set on it, and how
    high its joints sit. The first is made of that too, once constructed, so it is the same as every one after it.
    """
    import build123d as bd

    key = opcache.make_op_key(f"bd_{kind}", part.__class__.__name__, *said)
    has_key = opcache.make_op_key(f"bd_{kind}_has", key)
    raw = opcache._op_load(key)
    has = opcache.load_value(has_key) if raw is not None else None
    if has is None:
        t0 = opcache.time.perf_counter()
        w0 = opcache._get_warn_count()
        construct()
        elapsed = opcache.time.perf_counter() - t0
        raw = part.wrapped
        has = {"scalars": _json_scalars(part), "joints": {name: float(joint.location.position.Z) for name, joint in part.joints.items()}}
        if opcache._get_warn_count() == w0:
            opcache._op_remember(key, raw, elapsed)
            opcache.remember_value(has_key, has, elapsed >= opcache.MIN_CACHE_S)
        # Its body and thread are let go of before it is made of their shape: build123d empties what it takes children from.
        part.children = ()
    part.hole_locations = []
    for name, value in has["scalars"].items():
        setattr(part, name, copy.deepcopy(value))
    bd.BasePartObject.__init__(part, bd.Shape.cast(raw.Located(raw.Location())), rotation, align, bd.Mode.ADD if mode is None else mode)
    part.label = has["scalars"]["label"]
    for name, z in has["joints"].items():
        bd.RigidJoint(name, part, bd.Pos(Z=z))


def _patch_bd_warehouse_fastener(mod, opcache):
    """Cache Screw, Nut, and Washer solids by class and parameters across builds."""
    if getattr(mod, "_cad_fastener_patched", False):
        return
    from build123d import Mode

    screw, nut, washer = mod.Screw.__init__, mod.Nut.__init__, mod.Washer.__init__

    def made(part, kind, said, construct, *placed):
        _make_as_kept(part, opcache, kind, said, construct, *placed)
        part.material = mod.mild_steel(finish=mod.zinc_plate())

    def patched_screw_init(self, size, length, fastener_type, hand="right", simple=True, socket_clearance=6, rotation=(0, 0, 0), align=None, mode=Mode.ADD):
        said = (str(size), float(length), str(fastener_type), str(hand), bool(simple), float(socket_clearance))
        made(self, "screw", said, lambda: screw(self, size, length, fastener_type, hand, simple, socket_clearance, mode=Mode.PRIVATE), rotation, align, mode)

    def patched_nut_init(self, size, fastener_type, hand="right", simple=True, rotation=(0, 0, 0), align=None, mode=Mode.ADD):
        said = (str(size), str(fastener_type), str(hand), bool(simple))
        made(self, "nut", said, lambda: nut(self, size, fastener_type, hand, simple, mode=Mode.PRIVATE), rotation, align, mode)

    def patched_washer_init(self, size, fastener_type, rotation=(0, 0, 0), align=None, mode=Mode.ADD):
        made(self, "washer", (str(size), str(fastener_type)), lambda: washer(self, size, fastener_type, mode=Mode.PRIVATE), rotation, align, mode)

    mod.Screw.__init__ = patched_screw_init
    mod.Nut.__init__ = patched_nut_init
    mod.Washer.__init__ = patched_washer_init
    mod._cad_fastener_patched = True


def _patch_bd_warehouse_bearing(mod, opcache):
    """Cache Bearing solids by class, size, and bearing type across builds."""
    if getattr(mod, "_cad_bearing_patched", False):
        return
    bearing = mod.Bearing.__init__

    def patched_bearing_init(self, size, bearing_type="SKT"):
        _make_as_kept(self, opcache, "bearing", (str(size).strip(), str(bearing_type)), lambda: bearing(self, size, bearing_type))

    mod.Bearing.__init__ = patched_bearing_init
    mod._cad_bearing_patched = True


class _ThreadPatchHook(importlib.abc.MetaPathFinder):
    """Applies bd_warehouse thread, gear, fastener, and bearing patches lazily when a program imports them."""

    _TARGETS = ("bd_warehouse.thread", "bd_warehouse.gear", "bd_warehouse.fastener", "bd_warehouse.bearing")

    def __init__(self, opcache):
        self._busy = False
        self._opcache = opcache

    def find_spec(self, fullname, path, target=None):
        if fullname not in self._TARGETS or self._busy:
            return None
        self._busy = True
        try:
            spec = importlib.util.find_spec(fullname)
            if spec and spec.loader:
                orig_exec = spec.loader.exec_module

                def exec_module(module):
                    orig_exec(module)
                    if fullname == "bd_warehouse.thread":
                        _patch_bd_warehouse_thread(module, self._opcache)
                    elif fullname == "bd_warehouse.gear":
                        _patch_bd_warehouse_gear(module, self._opcache)
                    elif fullname == "bd_warehouse.fastener":
                        _patch_bd_warehouse_fastener(module, self._opcache)
                    elif fullname == "bd_warehouse.bearing":
                        _patch_bd_warehouse_bearing(module, self._opcache)

                spec.loader.exec_module = exec_module
            return spec
        finally:
            self._busy = False


def install_warehouse_patches(opcache):
    """Patch already-imported bd_warehouse modules and register a lazy import hook."""
    if "bd_warehouse.thread" in sys.modules:
        _patch_bd_warehouse_thread(sys.modules["bd_warehouse.thread"], opcache)
    if "bd_warehouse.gear" in sys.modules:
        _patch_bd_warehouse_gear(sys.modules["bd_warehouse.gear"], opcache)
    if "bd_warehouse.fastener" in sys.modules:
        _patch_bd_warehouse_fastener(sys.modules["bd_warehouse.fastener"], opcache)
    if "bd_warehouse.bearing" in sys.modules:
        _patch_bd_warehouse_bearing(sys.modules["bd_warehouse.bearing"], opcache)
    if not any(isinstance(h, _ThreadPatchHook) for h in sys.meta_path):
        sys.meta_path.insert(0, _ThreadPatchHook(opcache))

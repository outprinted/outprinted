# build123d's runner: executes main.py in its run folder, writes the binary VXOB
# `.objects` file for the native engine (or STEP / blueprint SVG on demand when
# the output path or mode asks for it), measures poses and motions, and emits
# structured JSON ERROR:/WARNING:/ECHO:/MADE: lines on stderr.
# Invoked by warm.py (or directly as `python -I -B -X utf8 runner.py <main.py>
# <out> <finishes_json> <fonts_dir> [cache_dir] [step|svg|guide|vxpart|sources] [project_key]`).
import ast
import builtins
import json
import math
import os
import sys
import traceback
import types
import warnings

if "_cad_runner" not in sys.modules:
    _pkg = types.ModuleType("_cad_runner")
    _pkg.__path__ = [os.path.dirname(os.path.abspath(__file__))]
    _pkg.__package__ = "_cad_runner"
    sys.modules["_cad_runner"] = _pkg

from _cad_runner import parse  # noqa: E402

main = sys.argv[1]
out = sys.argv[2]
finishes = json.loads(sys.argv[3])
fonts_dir = sys.argv[4] if len(sys.argv) > 4 else ""
cache_dir = sys.argv[5] if len(sys.argv) > 5 else ""
step_only = len(sys.argv) > 6 and sys.argv[6] == "step"
svg_only = len(sys.argv) > 6 and sys.argv[6] == "svg"
guide_only = len(sys.argv) > 6 and sys.argv[6] == "guide"
vxpart_only = len(sys.argv) > 6 and sys.argv[6] == "vxpart"
sources_only = len(sys.argv) > 6 and sys.argv[6] == "sources"
project_key = sys.argv[7] if len(sys.argv) > 7 else ""
write_step = not out.endswith(".objects") and not svg_only and not guide_only and not vxpart_only and not sources_only
vxob_out = out if out.endswith(".objects") else out + ".objects"
project = os.path.dirname(os.path.abspath(main))
# Keep fd 2 pointing at `.cad-said`, write protocol frames through a private
# non-inheritable dup'd descriptor tagged with the per-run nonce (a line without
# it is dropped, src/engine/build/warm.ts), and turn user sys.stderr writes into
# warnings (StderrStream) so user code, C libraries, and child processes cannot
# spoof MADE:/ERROR:/WARNING:/ECHO: lines.
_proto_fd = os.dup(2)
os.set_inheritable(_proto_fd, False)
said = os.fdopen(_proto_fd, "w", encoding="utf-8", buffering=1)
_proto_nonce = globals().pop("_cad_proto_nonce", "")


_lines_said = [0]


def _make_say(stream, nonce):
    prefix = f"\n[{nonce}] " if nonce else ""

    def _say(line):
        _lines_said[0] += 1
        stream.write(prefix + line.replace("\r", " ").replace("\n", " ") + "\n")

    return _say


say = _make_say(said, _proto_nonce)
del _proto_nonce, _make_say
# What ends the build: its process, which it has to itself, or, in a Windows worker that runs the next
# build (warm.py `_Ending`), the build alone.
_end = globals().pop("_cad_end", os._exit)


def done(code):
    """End the build with `code`. It says nothing after, as a process that ended would not: an error that
    handling this end runs into is not said as the build's (poses.py `apply_motions_at`)."""
    try:
        said.close()
    finally:
        _end(code)


def rel(path):
    return os.path.relpath(path, project).replace("\\", "/")


def _said(kind, message, file, line):
    obj = {"message": message}
    if file is not None:
        obj["file"] = file
    if line is not None:
        obj["line"] = line
    say(f"{kind}: " + json.dumps(obj, separators=(",", ":")))


def say_error(message, file=None, line=None):
    _said("ERROR", message, file, line)


def say_error_and_exit(message, file=None, line=None):
    say_error(message, file, line)
    done(1)


def say_warning(message, file=None, line=None):
    _said("WARNING", message, file, line)


_echo_budget = [None]


def say_echo(args, file=None):
    if _echo_budget[0] is not None:
        if _echo_budget[0] <= 0:
            return
        _echo_budget[0] -= 1
    obj = {"args": args}
    if file is not None:
        obj["file"] = file
    say("ECHO: " + json.dumps(obj, separators=(",", ":")))


def _assigned_str_attr(node, attr):
    out = []
    for v in parse.assigned(node, attr):
        if isinstance(v, ast.Constant) and isinstance(v.value, str):
            out.append(v.value)
        elif isinstance(v, (ast.List, ast.Tuple, ast.Set)):
            out.extend(el.value for el in v.elts if isinstance(el, ast.Constant) and isinstance(el.value, str))
    return out


# Static syntax, finish/snaps_over line lookup, and Select.NEW/LAST detection across imported project .py files,
# each read and parsed once: main.py's text and tree are what the build runs and reads its motions from.
snaps_lines = {}
finish_lines = {}
uses_select = False
programs = {}


def _tree_uses_select(tree):
    """Detect build123d Select enum usage or builder history access."""
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module and (node.module == "build123d" or node.module.startswith("build123d.")):
            if any(a.name == "Select" for a in node.names):
                return True
        elif isinstance(node, ast.Name) and node.id == "Select":
            return True
        elif isinstance(node, ast.Attribute) and node.attr in ("_history", "last_part", "Select"):
            return True
    return False


def _local_imports(tree):
    """Module names imported by `tree` that might live inside the project folder."""
    names = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                names.append(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.append(node.module)
    return names


def _resolve_project_module(mod_name):
    parts = mod_name.split(".")
    shared_dir = os.path.join(project, ".cad-project", "shared")
    for base in (project, shared_dir):
        for cand in (
            os.path.join(base, *parts) + ".py",
            os.path.join(base, *parts, "__init__.py"),
        ):
            if os.path.isfile(cand):
                return cand
    return None


def check_source(path, *, check_select=False):
    global uses_select
    with open(path, encoding="utf-8") as f:
        text = f.read()
    try:
        tree = ast.parse(text, path)
    except SyntaxError as e:
        say_error(f"SyntaxError: {e.msg}", rel(path), e.lineno)
        return False
    programs[path] = (text, tree)
    if check_select and not uses_select and _tree_uses_select(tree):
        uses_select = True
    for node in sorted(ast.walk(tree), key=lambda n: (getattr(n, "lineno", 0), getattr(n, "col_offset", 0))):
        for v in _assigned_str_attr(node, "finish"):
            finish_lines.setdefault(v, (rel(path), node.lineno))
        for v in _assigned_str_attr(node, "snaps_over"):
            snaps_lines.setdefault(v, (rel(path), node.lineno))
    return True


main_path = os.path.join(project, os.path.basename(main))
sources = sorted(os.path.join(project, f) for f in os.listdir(project) if f.endswith(".py") and os.path.isfile(os.path.join(project, f)))
if not all([check_source(p, check_select=(p == main_path)) for p in sources]):
    done(1)

# Only scan project modules actually imported by main.py (transitively) for Select usage so unused files/kits never disable opcache.
if not uses_select and main_path in programs:
    visited_mods = {main_path}
    queue = [programs[main_path][1]]
    while queue and not uses_select:
        cur_tree = queue.pop()
        for mod_name in _local_imports(cur_tree):
            mod_path = _resolve_project_module(mod_name)
            if not mod_path or mod_path in visited_mods:
                continue
            visited_mods.add(mod_path)
            if mod_path in programs:
                sub_tree = programs[mod_path][1]
            else:
                # One that does not read or parse fails again where the program imports it, which says why.
                try:
                    with open(mod_path, encoding="utf-8") as sf:
                        sub_tree = ast.parse(sf.read(), mod_path)
                except (OSError, ValueError, SyntaxError, RecursionError):
                    continue
            if _tree_uses_select(sub_tree):
                uses_select = True
                break
            queue.append(sub_tree)


def _in_project(path):
    return bool(path) and not path.startswith("<") and os.path.normcase(os.path.abspath(path)).startswith(os.path.normcase(project + os.sep))


def _caller_project_file():
    """Return the relative project path of the nearest caller inside the project, or main.py as fallback."""
    try:
        frame = sys._getframe(2)
        while frame is not None:
            fn = frame.f_code.co_filename
            if _in_project(fn):
                return rel(fn)
            frame = frame.f_back
    except ValueError:
        pass
    return rel(main)


class Printed:
    """Captures stdout lines as echoed strings attributed to their project caller file."""

    def __init__(self):
        self.held = ""
        self.file = None

    def write(self, text):
        if not self.held and text:
            self.file = _caller_project_file()
        self.held += text
        while "\n" in self.held:
            line, self.held = self.held.split("\n", 1)
            say_echo([{"value": json.dumps(line, ensure_ascii=False)}], self.file or rel(main))
            self.file = _caller_project_file() if self.held else None
        return len(text)

    def flush(self):
        pass

    def end(self):
        if self.held:
            say_echo([{"value": json.dumps(self.held, ensure_ascii=False)}], self.file or rel(main))
            self.held = ""
            self.file = None


class StderrStream:
    """Captures user sys.stderr writes (e.g. logging, traceback.print_exc) as warnings without allowing protocol spoofing."""

    encoding = "utf-8"

    def __init__(self, limit=40):
        self.held = ""
        self.emitted = 0
        self.limit = limit

    def isatty(self):
        return False

    def fileno(self):
        # What is written to fd 2 straight lacks the run's nonce, so it reaches `.cad-said` and is dropped there.
        return 2

    def write(self, text):
        self.held += text
        while "\n" in self.held:
            line, self.held = self.held.split("\n", 1)
            self._emit(line)
        return len(text)

    def _emit(self, line):
        clean = line.strip()
        if not clean or self.emitted >= self.limit:
            return
        self.emitted += 1
        say_warning(f"stderr: {clean}")

    def flush(self):
        pass

    def end(self):
        if self.held:
            self._emit(self.held)
            self.held = ""


printed = sys.stdout = Printed()
stderr_stream = sys.stderr = StderrStream()

_warn_count = [0]


def warned(message, category, filename, lineno, file=None, line=None):
    _warn_count[0] += 1
    # warnings.warn's default kind says nothing the words do not; any other kind is part of what is meant.
    text = str(message) if category is UserWarning else f"{category.__name__}: {message}"
    if _in_project(filename):
        say_warning(text, rel(filename), lineno)
    else:
        say_warning(text)


warnings.showwarning = warned


def failed(e):
    frames = traceback.extract_tb(e.__traceback__)
    own = [f for f in frames if _in_project(f.filename)]
    file_at = rel(own[-1].filename) if own else None
    line_at = own[-1].lineno if own else None
    # Preserve the project call chain (outer -> inner) and chained __cause__ so helper call stacks stay visible.
    callers = ""
    if len(own) > 1:
        trail = " -> ".join(f"{rel(f.filename)}:{f.lineno}" for f in own[:-1][-4:])
        callers = f" (called from {trail})"
    cause = ""
    if e.__cause__ is not None:
        cause = f" [caused by {type(e.__cause__).__name__}: {e.__cause__}]"
    plain = errors.plainly(e, _in_project)
    if plain:
        say_error_and_exit(f"{type(e).__name__}: {plain}{callers}{cause}", file_at, line_at)
    base = os.path.basename(frames[-1].filename.strip("<>")) if frames and not _in_project(frames[-1].filename) else ""
    inside = f" in {base}" if base else ""
    say_error_and_exit(f"{type(e).__name__}{inside}: {e}{callers}{cause}", file_at, line_at)


import build123d as bd  # noqa: E402
from _cad_runner import assembly, errors, kept, letters, links, loads, mesh, opcache, patches, physics, poses, queries, sizes, supports  # noqa: E402

patches.register_shipped_fonts(fonts_dir)
patches.install_build123d_fixes()
letters.install(bd)
letters.begin(_in_project, rel, main)
loads.begin()
physics.begin()
opcache.configure(cache_dir, uses_select, lambda: _warn_count[0], project_key)
opcache.install_patches()
patches.install_warehouse_patches(opcache)


# Last show() wins; show_object() appends; built records each node's rest location.
shown = []
built = {}


def keep(obj):
    shown.append(obj)
    for node in poses.nodes(obj):
        if getattr(node, "wrapped", None) is not None:
            built[id(node)] = node.location


def color_of(given):
    if isinstance(given, (list, tuple)) and all(isinstance(v, int) for v in given[:3]):
        given = tuple(v / 255 for v in given[:3]) + tuple(v if v <= 1 else v / 255 for v in given[3:4])
    return bd.Color(given)


def as_shown(obj, name=None, color=None):
    if isinstance(obj, (list, tuple)):
        obj = bd.Compound(children=[as_shown(o) for o in obj])
    if name and not getattr(obj, "label", ""):
        obj.label = name
    if color is not None:
        obj.color = color_of(color)
    return obj


def show(*objs, names=None, colors=None, **_):
    shown[:] = []
    built.clear()
    for i, o in enumerate(objs):
        keep(as_shown(o, names[i] if names and i < len(names) else None, colors[i] if colors and i < len(colors) else None))


def show_object(obj, name=None, color=None, options=None, **_):
    if color is None and isinstance(options, dict):
        color = options.get("color")
    keep(as_shown(obj, name=name, color=color))


def _show_all(*a, **k):
    if not shown:
        say_warning("show_all() is a no-op here: call show(part) to display your built part or assembly")


viewer = types.ModuleType("ocp_vscode")
viewer.show = show
viewer.show_object = show_object
viewer.show_all = _show_all
viewer.set_port = lambda *a, **k: None
viewer.set_defaults = lambda *a, **k: None
viewer.reset_show = lambda *a, **k: (shown.clear(), built.clear())
sys.modules["ocp_vscode"] = viewer


def echo(*args, **named):
    caller_file = None
    try:
        frame = sys._getframe(1)
        fn = frame.f_code.co_filename
        if _in_project(fn):
            caller_file = rel(fn)
    except ValueError:
        pass
    items = [{"value": queries.literal(a)} for a in args] + [{"name": str(k), "value": queries.literal(v)} for k, v in named.items()]
    say_echo(items, caller_file)


builtins.echo = echo
builtins.clearance = queries.clearance
builtins.section_info = queries.section_info
builtins.fit = sizes.fit
builtins.measured = sizes.measured
builtins.part = links.part
builtins.material_rules = supports.material_rules
builtins.material_mechanical = supports.material_mechanical
builtins.breakaway_fin = supports.breakaway_fin
builtins.support_pillar = supports.support_pillar
builtins.hole_skin = supports.hole_skin
builtins.pause_blank = supports.pause_blank
builtins.clamp = loads.clamp
builtins.load = loads.load
builtins.layer_statics = loads.layer_statics
builtins.hardware = assembly.hardware
builtins.fastener = assembly.fastener
builtins.heat_set_insert = assembly.heat_set_insert
builtins.clearance_hole = assembly.clearance_hole
builtins.insert_hole = assembly.insert_hole
builtins.cable = assembly.cable
builtins.ribbon = assembly.ribbon
builtins.cable_length = assembly.cable_length
builtins.spin_about = assembly.spin_about
builtins.cached_part = assembly.cached_part
builtins.rigid_body = physics.rigid_body
builtins.joint = physics.joint
builtins.couple = physics.couple
builtins.contact_pair = physics.contact_pair
builtins.prop = physics.prop
builtins.trial = physics.trial
builtins.readout = physics.readout
builtins.spawn_pose = physics.spawn_pose
builtins.physics_scene = physics.physics_scene
builtins.col_box = physics.col_box
builtins.col_cylinder = physics.col_cylinder
builtins.col_capsule = physics.col_capsule
builtins.col_sphere = physics.col_sphere
builtins._cad_keeping = kept.keeping
builtins._cad_sub = opcache.cad_sub
builtins._cad_add = opcache.cad_add

main_text, main_tree = programs[os.path.join(project, os.path.basename(main))]
kept.begin(_in_project, lambda: (_lines_said[0], _warn_count[0], printed.held, stderr_stream.held, [id(o) for o in shown]), main_tree)
motions_at, motions_in_steps = poses.parse_motion_directives(main_text)
# Read before the chains below are rewritten in the tree, which the motions are read from as written.
all_motions, unplayed_motions, has_params = parse.motions_of(main_text, main_tree)

shared_project_dir = os.path.join(project, ".cad-project", "shared")
if os.path.isdir(shared_project_dir):
    sys.path.insert(0, shared_project_dir)
sys.path.insert(0, project)
os.chdir(project)
try:
    if sources_only:
        from _cad_runner import sources

        traced = sources.Sources(main_tree, main, {p["name"] for p in parse.read_python(main_text)["params"]})
        builtins._cad_source_at = traced.at
        main_tree = traced.followed(main_tree, chains=not uses_select)
    elif not uses_select:
        main_tree = opcache.ChainBoolRewriter().visit(main_tree)
        if cache_dir:
            main_tree = kept.marked(main_tree, [m["name"] for m in all_motions])
        main_tree = ast.fix_missing_locations(main_tree)
    code_obj = compile(main_tree, main, "exec")
    scope = {"__name__": "__main__", "__file__": main, "__builtins__": builtins}
    exec(code_obj, scope)
    raised = None
except BaseException as e:
    raised = None if isinstance(e, SystemExit) and not e.code else e
printed.end()
stderr_stream.end()
if raised is not None:
    failed(raised)

if not shown:
    say_error_and_exit("the program shows nothing: end it with show(part), part being what it builds")

root = shown[0] if len(shown) == 1 else bd.Compound(children=shown, label="assembly")

# Distinguish showing 2D/open shapes (Sketch, Face, Wire, open Shell) from an actually empty build.
if not root.solids():
    non_solid_kinds = []
    for obj in shown:
        tname = type(obj).__name__
        if tname not in non_solid_kinds:
            non_solid_kinds.append(tname)
    has_non_solid = bool(root.faces() or root.wires() or root.edges() or root.shells() or root.vertices())
    if has_non_solid:
        say_warning(
            f"show() received non-3D/open geometry ({', '.join(non_solid_kinds)}) with no 3D solids: extrude, revolve, sweep, or thicken it into a Solid/Part before calling show()"
        )

snaps_leaf_pairs = poses.validate_snaps_over(root, snaps_lines, say_error_and_exit)
moment = poses.apply_motions_at(root, built, all_motions, motions_at, scope, rel(main), say_error_and_exit, failed)

# Verify every piece's placement is finite before exporting.
for pname, leaf in poses.pieces(root, root):
    if not poses.is_finite_matrix(poses.matrix(leaf.global_location.wrapped)) or any(not poses.is_finite_matrix(poses.matrix(s.location.wrapped)) for s in leaf.solids()):
        say_error_and_exit(f"the program puts {pname} at a place that is not a number, as a square root of a negative, an acos past 1 or a division by zero makes one")

said_bought = set()


def bought_of(name, leaf):
    value = poses.mark_of(leaf, "bought")
    if value is True or value == "after":
        return value
    if value not in (None, False) and name not in said_bought:
        said_bought.add(name)
        say_warning(f"{name}'s bought = {value!r} is neither True (a bought part the print closes over) nor \"after\" (one fitted once it is printed), so it is printed with the rest")
    return None


if vxpart_only:
    try:
        opcache.write_vxpart(out, root)
    except BaseException as e:
        say_error_and_exit(f"what the program shows could not be written as a part link: {type(e).__name__}: {e}")
    done(0)

if write_step:
    try:
        parent = root.parent
        if parent is not None:
            parent_kids = list(parent.children)
            root.parent = None
        written, put_back = poses.written_assembly(root)
        poses.as_it_stands(written)
        bd.export_step(written, out, timestamp="2026-01-01T00:00:00")
        put_back()
        if parent is not None:
            poses.regroup(parent, parent_kids)
    except BaseException as e:
        say_error_and_exit(f"what the program shows could not be written as a STEP: {type(e).__name__}: {e}")
    if step_only:
        done(0)

if svg_only:
    try:
        from _cad_runner import blueprint

        # Dimension printed solids when present so bought reference hardware does not distort part dimensions.
        all_pieces = list(poses.pieces(root, root))
        printed_solids = []
        all_solids = []
        printed_names = set()
        for pname, leaf in all_pieces:
            leaf_solids = leaf.solids()
            if not leaf_solids:
                continue
            all_solids.extend(leaf_solids)
            if bought_of(pname, leaf) is not None:
                continue
            printed_solids.extend(leaf_solids)
            printed_names.add(pname)
        chosen = printed_solids if printed_solids else all_solids
        if not chosen:
            raise ValueError("empty geometry: nothing to draw in blueprint")
        target = chosen[0] if len(chosen) == 1 else bd.Compound(children=chosen)
        piece_count = len(printed_names) if printed_solids else len(all_pieces)
        svg_text = blueprint.render_blueprint_svg(target.wrapped, sum(mesh.volume_of(solid.wrapped) for solid in chosen), title=getattr(root, "label", "") or "Part", piece_count=max(1, piece_count))
        with open(out, "w", encoding="utf-8") as fh:
            fh.write(svg_text)
    except BaseException as e:
        say_error_and_exit(f"what the program shows could not be written as a blueprint SVG: {type(e).__name__}: {e}")
    done(0)

# Solid ordering: printed solids first in STEP order, bought solids after them.
piece_list = list(poses.pieces(root, root))
solids_at = {id(leaf): leaf.solids() for _, leaf in piece_list}
step_solids = [(name, leaf) for name, leaf in piece_list for _ in solids_at[id(leaf)]]
for name, leaf in piece_list if step_solids else ():
    if not solids_at[id(leaf)]:
        what = name if leaf.label else f"a piece of {name}" if name != "part" else "a piece"
        if leaf.faces() or leaf.edges():
            say_warning(f"{what} holds no solid, only faces or edges, so the build shows nothing of it: extrude, revolve or thicken it")
        else:
            say_warning(f"{what} comes out empty, so the build shows nothing of it: a cut took all of it, or an intersection found nothing in common")
bought_as = [bought_of(name, leaf) for name, leaf in step_solids]
bought = [b is not None for b in bought_as]
held = [k for k in range(len(step_solids)) if not bought[k]] + [k for k in range(len(step_solids)) if bought[k]]
held_of = [0] * len(held)
for h, k in enumerate(held):
    held_of[k] = h

snapped_pairs = set()
for mine_ids, over_ids in snaps_leaf_pairs:
    for k, (_, lk) in enumerate(step_solids):
        if id(lk) not in mine_ids:
            continue
        for j, (_, lj) in enumerate(step_solids):
            if id(lj) in over_ids:
                a, b = held_of[k], held_of[j]
                snapped_pairs.add((min(a, b), max(a, b)))

bought_in = set()
for k, (_, leaf) in enumerate(step_solids):
    node = leaf if bought[k] else None
    while node is not None and id(node) not in bought_in:
        bought_in.add(id(node))
        node = None if node is root else getattr(node, "parent", None)


def carries(node, *names):
    return any(getattr(node, name, None) is not None for name in names)


def bought_apart(group):
    """Whether the parts of a group marked bought are bought one by one, as the screws of a bag are, where a phone is bought as one, its body and its screen with it."""
    if getattr(group, "one_piece", False) is True:
        return False
    parts = [kid for kid in group.children if id(kid) in bought_in]
    alike = bool(parts[0].label) and len({part.label for part in parts}) == 1
    # `fastener` at several spots names its group as each of its parts: the page or price on it is each one's.
    if alike and group.label == parts[0].label:
        return True
    if carries(group, "url", "price", "pack", "listings"):
        return False
    if alike:
        return True
    below = [node for part in parts for node in poses.nodes(part)]
    if any(carries(node, "url", "price", "pack", "listings") or (id(node) in bought_in and getattr(node, "one_piece", False) is True) for node in below):
        return True
    return not group.label


def purchases(node):
    """What a person buys of what the program marks bought, in its order."""
    if id(node) in bought_in and getattr(node, "bought", None) in (True, "after"):
        yield from bought_of_group(node)
    elif id(node) in bought_in:
        for kid in node.children:
            yield from purchases(kid)


def bought_of_group(node):
    """What a person buys of `node`, marked bought or in a group marked so."""
    if node.children and bought_apart(node):
        for kid in node.children:
            if id(kid) in bought_in:
                yield from bought_of_group(kid)
    else:
        yield node


bought_whole = list(purchases(root))
# The solids of one bought thing that have no names of their own are one piece: a driver's frame and its magnet are one
# driver, not two. Those that have, a phone's body and its screen, are listed each by its own.
name_of = {id(leaf): name for name, leaf in step_solids}
unnamed_in = {}
for thing in bought_whole:
    drawn = [id(leaf) for leaf in poses.leaves(thing) if id(leaf) in bought_in]
    if len(drawn) > 1 and len({name_of[k] for k in drawn}) == 1:
        unnamed_in.update((k, thing) for k in drawn)


def bought_group_of(leaf):
    grp = poses.one_piece_of(leaf, root)
    if grp is None:
        return unnamed_in.get(id(leaf))
    val = poses.mark_of(grp, "bought")
    return grp if (val is True or val == "after") else None


groups = [bought_group_of(leaf) if bought[k] else poses.one_piece_of(leaf, root) for k, (_, leaf) in enumerate(step_solids)]
piece_ids = {}
piece_of = [
    piece_ids.setdefault(
        (("bought-group", id(groups[k])) if groups[k] is not None else ("bought", id(step_solids[k][1])))
        if bought[k]
        else (id(groups[k]) if groups[k] is not None else ("solid", k)),
        len(piece_ids),
    )
    for k in held
]
solid_names = [poses.path_of(groups[k], root) if groups[k] is not None else step_solids[k][0] for k in held]
bought_count = sum(bought)
pip_groups = [None if bought[k] else poses.print_in_place_of(leaf, root) for k, (_, leaf) in enumerate(step_solids)]
pip_by_id = {}
pip_list = []
for h in range(len(held) - bought_count):
    grp = pip_groups[held[h]]
    if grp is None:
        continue
    gid = id(grp)
    entry = pip_by_id.get(gid)
    if entry is None:
        entry = {"name": poses.path_of(grp, root), "solids": []}
        pip_by_id[gid] = entry
        pip_list.append(entry)
    entry["solids"].append(h)


def _clean_specs(raw):
    if not isinstance(raw, dict):
        return None
    out = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not k.strip():
            continue
        if isinstance(v, bool):
            out[k.strip()] = v
        elif isinstance(v, (int, float)) and math.isfinite(v):
            out[k.strip()] = round(float(v), 4) if isinstance(v, float) and not v.is_integer() else int(v)
        elif isinstance(v, str) and v.strip():
            out[k.strip()] = v.strip()
    return out or None


def _clean_listings(raw):
    if not isinstance(raw, (list, tuple)):
        return None
    out = []
    for i, entry in enumerate(raw):
        if not isinstance(entry, dict):
            continue
        url = entry.get("url")
        if not isinstance(url, str) or not url.strip():
            continue
        row = {"id": str(entry.get("id") or f"offer-{i + 1}").strip(), "market": str(entry.get("market") or "").strip(), "url": url.strip()}
        p = entry.get("price")
        if isinstance(p, (int, float)) and not isinstance(p, bool) and math.isfinite(p) and p >= 0:
            row["price"] = round(float(p), 4)
        pk = entry.get("pack")
        if isinstance(pk, int) and not isinstance(pk, bool) and pk >= 1:
            row["pack"] = pk
        if isinstance(entry.get("title"), str) and entry["title"].strip():
            row["title"] = entry["title"].strip()
        if isinstance(entry.get("note"), str) and entry["note"].strip():
            row["note"] = entry["note"].strip()
        verdict = entry.get("verdict")
        if verdict in ("approved", "rejected", "unverified"):
            row["verdict"] = verdict
        sp = _clean_specs(entry.get("specs"))
        if sp:
            row["specs"] = sp
        out.append(row)
    return out or None


def listed(node):
    url = poses.mark_of(node, "url")
    have = poses.mark_of(node, "have") or all(poses.mark_of(leaf, "have") for leaf in poses.leaves(node) if id(leaf) in bought_in)
    price = poses.mark_of(node, "price")
    pack = poses.mark_of(node, "pack")
    specs = _clean_specs(poses.mark_of(node, "specs"))
    listings = _clean_listings(poses.mark_of(node, "listings"))
    item = {"name": node.label or poses.path_of(node, root)}
    if url is not None:
        item["url"] = str(url)
    if have:
        item["have"] = True
    if isinstance(price, (int, float)) and not isinstance(price, bool) and math.isfinite(price) and price >= 0:
        item["price"] = round(float(price), 4)
    if isinstance(pack, int) and not isinstance(pack, bool) and pack >= 1:
        item["pack"] = pack
    if specs:
        item["specs"] = specs
    if listings:
        item["listings"] = listings
    return item


marked = [listed(thing) for thing in bought_whole]
# Which of `marked` each bought leaf is of.
marked_of = {id(leaf): i for i, thing in enumerate(bought_whole) for leaf in poses.leaves(thing)}


def look_of(name, leaf):
    color = poses.mark_of(leaf, "color")
    alpha = round(float(tuple(color)[3]), 3) if color is not None else 1.0
    finish = poses.mark_of(leaf, "finish")
    if finish is not None and finish != "":
        if finish not in finishes:
            at_file, at_line = finish_lines.get(finish, (None, None))
            say_error_and_exit(f"{finish!r} is no finish the app has: a part's finish is one of {', '.join(finishes)}", at_file, at_line)
    look = {}
    if alpha < 1:
        look["alpha"] = max(0.0, alpha)
    if finish:
        look["finish"] = finish
    return look or None


looks_all = [look_of(name, leaf) for name, leaf in piece_list for _ in solids_at[id(leaf)]]
solid_looks = [looks_all[k] for k in held]


def material_of(leaf):
    mat = poses.mark_of(leaf, "print_material")
    return str(mat) if isinstance(mat, str) and mat else None


mats_all = [material_of(leaf) for _, leaf in piece_list for _ in solids_at[id(leaf)]]
solid_materials = [None if bought[k] else mats_all[k] for k in held]
every_solid = [solid for _, leaf in piece_list for solid in solids_at[id(leaf)]]
solid_letters = [None if bought[k] else letters.on(every_solid[k]) for k in held]


def above(leaf):
    base = root.parent.global_location.inverse() if root.parent is not None else bd.Location()
    return base * leaf.global_location * leaf.location.inverse()


if sources_only:
    try:
        every_held = [(leaf, solid, above(leaf)) for _, leaf in piece_list for solid in solids_at[id(leaf)]]
        with open(out, "w", encoding="utf-8") as fh:
            json.dump(traced.told([every_held[k] for k in held], parse.SourceMap(main_text)), fh, separators=(",", ":"))
    except BaseException as e:
        say_error_and_exit(f"what made the part's faces could not be told: {type(e).__name__}: {e}")
    done(0)


if guide_only:
    try:
        from _cad_runner import guide_svg

        _echo_budget[0] = 8
        kept_guide = poses.evaluate_poses(
            root,
            built,
            scope,
            rel(main),
            [],
            set(),
            has_params,
            False,
            solids_at,
            held_of,
            bought_as,
            _in_project,
            rel,
            say_warning,
            moment,
        )
        _echo_budget[0] = None
        exp_pose = (kept_guide or {}).get("exploded") or {}

        printed_by_key = {}
        printed_order = []
        leaf_solid_index = {}
        cur_k = 0
        for name, leaf in piece_list:
            for solid in solids_at[id(leaf)]:
                h_idx = held_of[cur_k]
                leaf_solid_index.setdefault(id(leaf), []).append((h_idx, solid))
                cur_k += 1

        for name, leaf in piece_list:
            if not solids_at[id(leaf)]:
                continue
            if bought_of(name, leaf) is not None:
                continue
            if poses.mark_of(leaf, "support") in (True, "blank"):
                continue
            op_grp = poses.one_piece_of(leaf, root)
            gkey = ("one_piece", id(op_grp)) if op_grp is not None else ("leaf", id(leaf))
            gname = (op_grp.label or name) if op_grp is not None else (leaf.label or name)
            loc_above = above(leaf)
            world_solids = [(loc_above * s).wrapped for s in solids_at[id(leaf)]]
            first_h = leaf_solid_index[id(leaf)][0][0]
            mv = exp_pose.get(str(first_h))
            exp_vec = (float(mv[3]), float(mv[7]), float(mv[11])) if mv and len(mv) >= 12 else None
            if gkey not in printed_by_key:
                entry = {"name": gname, "kind": "printed", "shapes": [], "explode": exp_vec}
                printed_by_key[gkey] = entry
                printed_order.append(entry)
            printed_by_key[gkey]["shapes"].extend(world_solids)

        # Include only post-print hardware (`bought == "after"`); `bought == True` parts are fitted during print pauses.
        bought_order = []
        for b_idx, thing in enumerate(bought_whole):
            b_shapes = []
            b_exp = None
            has_after = False
            is_press_fit = bool(poses.mark_of(thing, "press_fit"))
            for leaf in poses.leaves(thing):
                if id(leaf) not in solids_at or not solids_at[id(leaf)]:
                    continue
                if bought_of(poses.path_of(leaf, root), leaf) == "after":
                    has_after = True
                if poses.mark_of(leaf, "press_fit"):
                    is_press_fit = True
                loc_above = above(leaf)
                b_shapes.extend((loc_above * s).wrapped for s in solids_at[id(leaf)])
                if b_exp is None and id(leaf) in leaf_solid_index:
                    first_h = leaf_solid_index[id(leaf)][0][0]
                    mv = exp_pose.get(str(first_h))
                    if mv and len(mv) >= 12:
                        b_exp = (float(mv[3]), float(mv[7]), float(mv[11]))
            if b_shapes and has_after:
                bought_order.append({
                    "name": marked[b_idx]["name"],
                    "kind": "bought",
                    "shapes": b_shapes,
                    "explode": b_exp,
                    "specs": marked[b_idx].get("specs"),
                    "press_fit": is_press_fit,
                })

        guide_payload = guide_svg.render_assembly_guide(printed_order, bought_order, title=getattr(root, "label", "") or "Part")
        with open(out, "w", encoding="utf-8") as fh:
            json.dump(guide_payload, fh, separators=(",", ":"))
    except BaseException as e:
        say_error_and_exit(f"what the program shows could not be drawn as an assembly guide: {type(e).__name__}: {e}")
    done(0)


chords, solid_boxes, solid_volumes, solid_exacts, solid_surfaces = mesh.write_vxob(
    vxob_out,
    piece_list,
    solids_at,
    held,
    above,
    solid_names,
    solid_looks,
    solid_materials,
    solid_letters,
    bought_count,
    poses.mark_of,
    opcache,
    say_error_and_exit,
)

# Throttle echo/print floods emitted during multi-frame motion pose evaluation.
_echo_budget[0] = 8
kept = poses.evaluate_poses(
    root,
    built,
    scope,
    rel(main),
    all_motions,
    unplayed_motions,
    has_params,
    motions_in_steps,
    solids_at,
    held_of,
    bought_as,
    _in_project,
    rel,
    say_warning,
    moment,
)
_echo_budget[0] = None

# Designed supports (support = True) and pause blanks (support = "blank"), intentional press-fit opt-outs, bought parts that stay put or give way, and dynamically evaluated pauses.
support_solids = []
blank_solids = []
press_fit_solids = []
fixed_solids = []
gives_way_solids = []
for h, k in enumerate(held):
    leaf = step_solids[k][1]
    # A bought part pressed in, a heat-set insert, is marked itself: marking its boss would excuse all the boss touches.
    if poses.mark_of(leaf, "press_fit") is True:
        press_fit_solids.append(h)
    if bought[k]:
        if poses.mark_of(leaf, "fixed") is True:
            fixed_solids.append(h)
        if poses.mark_of(leaf, "gives_way") is True:
            gives_way_solids.append(h)
        continue
    sup = poses.mark_of(leaf, "support")
    if sup is True:
        support_solids.append(h)
    elif sup == "blank":
        pz = poses.mark_of(leaf, "pause_z")
        blank_solids.append({"solid": h, "z": round(float(pz), 4)} if isinstance(pz, (int, float)) and math.isfinite(pz) else {"solid": h})
# A build of nothing but supports is a support being made by itself: the part, not what holds one up.
if len(support_solids) + len(blank_solids) == len(held) - bought_count:
    support_solids = []
    blank_solids = []

dyn_pauses = None
if "pauses" in scope:
    raw_pauses = scope["pauses"]
    if isinstance(raw_pauses, (int, float)) and not isinstance(raw_pauses, bool) and math.isfinite(raw_pauses):
        dyn_pauses = [round(float(raw_pauses), 4)]
    elif isinstance(raw_pauses, (list, tuple)):
        vals = [round(float(x), 4) for x in raw_pauses if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)]
        if vals and len(vals) == len(raw_pauses):
            dyn_pauses = vals

said_made = {"pieces": piece_of, "bought": bought_count, "names": solid_names, "stepOrder": held}
own_labels = []
for k in held[: len(held) - bought_count]:
    leaf = step_solids[k][1]
    own_labels.append((leaf.label or None) if groups[k] is not None and groups[k] is not leaf else None)
if any(own_labels):
    said_made["labels"] = own_labels
if bought_count:
    bought_start = len(held) - bought_count
    said_made["boughtNames"] = [
        (groups[k].label or poses.path_of(groups[k], root)) if groups[k] is not None else (step_solids[k][1].label or step_solids[k][0])
        for k in held[bought_start:]
    ]
    said_made["boughtOf"] = [marked_of[id(step_solids[k][1])] for k in held[bought_start:]]
    bought_solids = []
    for h in range(bought_start, len(held)):
        k = held[h]
        leaf = step_solids[k][1]
        color = poses.mark_of(leaf, "color")
        vol = solid_volumes[h] if solid_volumes[h] is not None else float(every_solid[k].volume)
        bought_solids.append(
            {
                "name": leaf.label or step_solids[k][0],
                "box": [round(float(x), 4) for x in solid_boxes[h]],
                "volume": round(vol, 4) if math.isfinite(vol) else None,
                "color": mesh.hex_of(color) if color is not None else None,
            }
        )
    said_made["boughtSig"] = json.dumps({"solids": bought_solids, "marked": marked}, separators=(",", ":"))
if chords:
    said_made["chords"] = chords
if "after" in bought_as:
    said_made["after"] = [h for h, k in enumerate(held) if bought_as[k] == "after"]
if marked:
    said_made["marked"] = marked
if snapped_pairs:
    said_made["snaps"] = [[a, b] for a, b in sorted(snapped_pairs)]
if pip_list:
    said_made["printInPlace"] = pip_list
if support_solids:
    said_made["supports"] = support_solids
if blank_solids:
    said_made["blanks"] = blank_solids
if press_fit_solids:
    said_made["pressFit"] = press_fit_solids
if fixed_solids:
    said_made["fixed"] = fixed_solids
if gives_way_solids:
    said_made["givesWay"] = gives_way_solids
if dyn_pauses:
    said_made["pauses"] = dyn_pauses
physics_meta = physics.collect(
    step_solids,
    held,
    bought,
    solid_names,
    solid_boxes,
    solid_exacts,
    solid_surfaces,
    set(fixed_solids),
    scope,
    say_warning,
    called=getattr(root, "label", "") or "",
)
if physics_meta:
    said_made["physics"] = physics_meta
load_cases = loads.collect(solid_names, solid_boxes, bought_count)
if load_cases:
    said_made["loadCases"] = load_cases
if kept:
    said_made["poses"] = kept
say("MADE: " + json.dumps(said_made, separators=(",", ":")))
done(0)

# Plain words for the build failures programs meet most, said in place of what build123d's and
# OpenCascade's own messages say of them ("Null TopoDS_Shape object", "2D offset failed"), from
# what the failing frames hold; any other failure is said as it was raised.
import ast
import difflib
import inspect
import linecache
import re
import traceback


class AtLine(ValueError):
    """What is wrong with something the program declares, at the line that says it: it may be found only once all of the program has run."""

    def __init__(self, message, file, line):
        super().__init__(message)
        self.file = file
        self.line = line


_OPERATORS = {
    "__add__": ("+", "other"),
    "__radd__": ("+", "other"),
    "__sub__": ("-", "other"),
    "__rsub__": ("-", "other"),
    "__and__": ("&", "other"),
    "__rand__": ("&", "other"),
    "fuse": ("fuse()", "to_fuse"),
    "cut": ("cut()", "to_cut"),
    "intersect": ("intersect()", "to_intersect"),
}
_BINOPS = {
    "+": ast.Add,
    "-": ast.Sub,
    "*": ast.Mult,
    "/": ast.Div,
    "//": ast.FloorDiv,
    "%": ast.Mod,
    "**": ast.Pow,
    "@": ast.MatMult,
    "&": ast.BitAnd,
    "|": ast.BitOr,
    "^": ast.BitXor,
    "<<": ast.LShift,
    ">>": ast.RShift,
}
_DIMENSIONS = {0: "0D, a point", 1: "1D, a line", 2: "2D, a face", 3: "3D, a solid"}
# How a shape of the first dimension is made one of the second.
_RAISED = {(2, 3): "extrude, revolve or sweep it", (1, 3): "sweep a profile along it", (1, 2): "make_face of a closed outline, or offset it to a width"}


def _named(shape):
    return f"a {type(shape).__name__} ({_DIMENSIONS[shape._dim]})"


def _mixed_dimensions(e, frames, is_own):
    """A boolean of shapes of different dimensions, which OpenCascade answers with no shape."""
    if not isinstance(e, ValueError) or str(e) != "Null TopoDS_Shape object":
        return None
    for i, frame in enumerate(frames):
        if frame.f_code.co_name not in ("_bool_op", "cad_sub", "cad_add"):
            continue
        if frame.f_code.co_name == "_bool_op" and ("args" not in frame.f_locals or "tools" not in frame.f_locals):
            continue
        # Walk forward from the program's own call so an outer operator (+, -, &) wins over the inner method (fuse, cut).
        own_at = next((j for j in range(i - 1, -1, -1) if is_own(frames[j].f_code.co_filename)), -1)
        called = next(
            (f for f in frames[own_at + 1 : i] if f.f_code.co_name in _OPERATORS and "self" in f.f_locals and _OPERATORS[f.f_code.co_name][1] in f.f_locals),
            None,
        )
        if frame.f_code.co_name in ("cad_sub", "cad_add"):
            if "acc" not in frame.f_locals or "rest" not in frame.f_locals:
                continue
            op = "-" if frame.f_code.co_name == "cad_sub" else "+"
            operands = [frame.f_locals["acc"], *frame.f_locals["rest"]]
        elif called is not None:
            op, arg = _OPERATORS[called.f_code.co_name]
            other = called.f_locals[arg]
            operands = [called.f_locals["self"], *(other if isinstance(other, (list, tuple)) else [other])]
        else:
            operands, op = [*frame.f_locals["args"], *frame.f_locals["tools"]], "a boolean"
        operands = [s for s in operands if s is not None]
        dims = {getattr(s, "_dim", None) for s in operands}
        if len(dims) < 2 or not dims <= _DIMENSIONS.keys():
            return None
        top = max(dims)
        upper = next(s for s in operands if s._dim == top)
        lower = next(s for s in operands if s._dim != top)
        how = _RAISED.get((lower._dim, top), f"make it {top}D")
        return f"{op} of {_named(upper)} and {_named(lower)} makes no shape: build123d adds, subtracts and intersects shapes of one dimension. Make the {type(lower).__name__} {top}D first ({how}), or join it with shapes of its own dimension"
    return None


def _offset(e, frames):
    """An outline OpenCascade could not offset."""
    if not isinstance(e, RuntimeError):
        return None
    failed = re.fullmatch(r"2D offset failed with distance \S+", str(e))
    if not failed and str(e) != "Unexpected result type":
        return None
    at = next((i for i, f in enumerate(frames) if f.f_code.co_name == "offset_2d" and "distance" in f.f_locals), None)
    if at is None:
        return None
    distance = frames[at].f_locals["distance"]
    if not failed:
        if distance < 0:
            return f"offsetting the outline by {distance:g} mm leaves no single outline: an inward offset as deep as half the outline's narrowest part closes it up or pinches it apart. Offset by less, or draw the smaller outline directly"
        return f"offsetting the outline by {distance:g} mm leaves more than one outline: an outward offset deep enough to close a gap or notch pinches it into separate loops. Offset by less, or draw the outline directly"
    if distance == 0:
        caller = frames[at - 1].f_locals.get("self") if at else None
        if type(caller).__name__.startswith("Slot"):
            return f"{type(caller).__name__} draws its outline half its height off its center line, and its height is 0: give it a height above 0"
        return "an offset of 0 mm, which OpenCascade can't make: the amount given came out 0"
    kind = getattr(frames[at].f_locals.get("kind"), "name", None)
    if kind == "INTERSECTION":
        return f"OpenCascade could not offset the outline by {distance:g} mm with kind=Kind.INTERSECTION, which runs its edges on to meet in sharp corners: Kind.ARC, which rounds them, offsets outlines it can't, as a gear's"
    return None


def _segment(summary):
    """The source of the expression a frame summary points at, as Python 3.11 and later mark it."""
    if None in (summary.lineno, summary.end_lineno, summary.colno, summary.end_colno):
        return None
    lines = [line.encode() for line in linecache.getlines(summary.filename)[summary.lineno - 1 : summary.end_lineno]]
    if not lines:
        return None
    lines[-1] = lines[-1][: summary.end_colno]
    lines[0] = lines[0][summary.colno :]
    return b"".join(lines).decode(errors="replace")


def _parsed(text):
    """An expression's or a statement's node, as a frame's marked source holds one."""
    for mode in ("eval", "exec"):
        try:
            tree = ast.parse(text.strip(), mode=mode)
        except SyntaxError:
            continue
        return tree.body if mode == "eval" else (tree.body[0] if len(tree.body) == 1 else None)
    return None


def _scope(tree, line):
    """The innermost function holding `line`, or the module: where a name used there was given."""
    inner = tree
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.lineno <= line <= node.end_lineno and node.lineno >= getattr(inner, "lineno", 0):
            inner = node
    return inner


def _body_holds(stmts, line):
    return bool(stmts) and stmts[0].lineno <= line <= stmts[-1].end_lineno


def _given(name, before, filename):
    """The last statement before line `before` that runs on the path to it and gives `name` a value, in that line's function."""
    try:
        tree = ast.parse("".join(linecache.getlines(filename)))
    except SyntaxError:
        return None
    last = None
    stack = list(ast.iter_child_nodes(_scope(tree, before)))
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None and node.lineno < before:
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if any(isinstance(t, ast.Name) and t.id == name for t in targets) and (last is None or node.lineno > last.lineno):
                last = node
            continue
        # Only enter conditional/loop/try branches that hold `before`, so an untaken branch above is not blamed.
        if isinstance(node, (ast.If, ast.For, ast.AsyncFor, ast.While)):
            for branch in (node.body, node.orelse):
                if _body_holds(branch, before):
                    stack.extend(branch)
        elif isinstance(node, (ast.Try, ast.TryStar)):
            for branch in (node.body, *(h.body for h in node.handlers), node.orelse, node.finalbody):
                if _body_holds(branch, before):
                    stack.extend(branch)
        elif isinstance(node, ast.Match):
            for case in node.cases:
                if _body_holds(case.body, before):
                    stack.extend(case.body)
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            stack.extend(node.body)
    return last


def _chain_operand(node, op_cls, idx, n_rest, on_left):
    """The failing operand of a left-associative +/- chain rewritten into cad_sub/cad_add."""
    parts = []
    cur = node
    while isinstance(cur, ast.BinOp) and isinstance(cur.op, op_cls):
        parts.append(cur.right)
        cur = cur.left
    parts.append(cur)
    parts.reverse()
    if len(parts) != n_rest + 1 or not (0 <= idx < n_rest):
        return None
    if not on_left:
        return parts[idx + 1]
    acc = parts[0]
    for right in parts[1 : idx + 1]:
        acc = ast.BinOp(left=acc, op=op_cls(), right=right)
    return acc


def _why_nothing(node, empty):
    """Why an expression of a kind build123d programs write gives None or an empty shape, where its form says."""
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitAnd) or isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "intersect":
        return "build123d's & and intersect() give nothing where the shapes do not overlap"
    if isinstance(node, ast.Call) and not empty:
        return "a call gives None where its function returns nothing, as one with no return does"
    return None


def _nothing(e, frames, own, is_own):
    """An operation on None or on an empty shape: which of the line's expressions it is, and why it may be."""
    operator = attribute = None
    if isinstance(e, TypeError) and (match := re.fullmatch(r"unsupported operand type\(s\) for (\S+): '(\w+)' and '(\w+)'", str(e))):
        operator, left, right = match.groups()
        if "NoneType" not in (left, right):
            return None
        on_left, empty = left == "NoneType", False
    elif isinstance(e, AttributeError) and (match := re.fullmatch(r"'NoneType' object has no attribute '(\w+)'", str(e))):
        attribute, empty = match.group(1), False
    elif isinstance(e, ValueError) and str(e) in ("Cannot subtract shape from empty compound", "Cannot intersect shape with empty compound"):
        operator, empty = "-" if "subtract" in str(e) else "&", True
        at = next((f for f in reversed(frames) if f.f_code.co_name in ("__sub__", "__and__") and "self" in f.f_locals), None)
        on_left = at is None or not at.f_locals["self"]
    else:
        return None
    if not own or (text := _segment(own[-1])) is None:
        return None
    own_at = next((i for i in range(len(frames) - 1, -1, -1) if is_own(frames[i].f_code.co_filename)), -1)
    if own_at < 0:
        return None
    tail = frames[own_at + 1 :]
    chain = tail[0] if tail and tail[0].f_code.co_name in ("cad_sub", "cad_add") and "idx" in tail[0].f_locals and "rest" in tail[0].f_locals else None
    # A NoneType error raised inside a library call is not the caller's operand or receiver.
    if not empty and tail and (len(tail) != 1 or chain is None):
        return None
    if empty and any(f.f_code.co_name not in ("cad_sub", "cad_add", "_fast_sub", "_and_once", "__sub__", "__and__") for f in tail):
        return None
    node = _parsed(text)
    if operator and chain is not None:
        op_cls = ast.Sub if chain.f_code.co_name == "cad_sub" else ast.Add
        if op_cls is not _BINOPS.get(operator):
            return None
        node = _chain_operand(node, op_cls, chain.f_locals["idx"], len(chain.f_locals["rest"]), on_left)
        if node is None:
            return None
    elif operator and isinstance(node, ast.BinOp) and isinstance(node.op, _BINOPS.get(operator, ())):
        node = node.left if on_left else node.right
    elif operator and isinstance(node, ast.AugAssign) and operator.endswith("=") and isinstance(node.op, _BINOPS.get(operator[:-1], ())):
        node = node.target if on_left else node.value
    elif attribute and isinstance(node, ast.Attribute) and node.attr == attribute:
        node = node.value
    else:
        return None
    nothing = "an empty shape" if empty else "None"
    said = f"`{ast.unparse(node)}` is {nothing}, " + (f"where {operator} needs a shape" if empty else f"where {operator} needs a value" if operator else f"which has no .{attribute}")
    why = _why_nothing(node, empty)
    if why is None and isinstance(node, ast.Name) and (given := _given(node.id, own[-1].lineno, own[-1].filename)) is not None:
        said += f": it was given `{ast.unparse(given.value)}` at line {given.lineno}"
        why = _why_nothing(given.value, empty)
    return f"{said}; {why}" if why else said


def _warehouse():
    """bd_warehouse's modules, those of them that load."""
    import importlib
    import pkgutil

    try:
        import bd_warehouse
    except Exception:
        return []
    mods = []
    for info in pkgutil.iter_modules(bd_warehouse.__path__):
        try:
            mods.append(importlib.import_module(f"bd_warehouse.{info.name}"))
        except Exception:
            pass
    return mods


def _keyword(e, own_globals):
    """A keyword the called function does not take: those it does."""
    match = re.match(r"([\w.]+)\(\) got an unexpected keyword argument '(\w+)'", str(e)) if isinstance(e, TypeError) else None
    if not match:
        return None
    import build123d
    import build123d.topology.composite as composite
    import build123d.topology.one_d as one_d
    import build123d.topology.three_d as three_d
    import build123d.topology.two_d as two_d

    qualname, keyword = match.groups()
    first, *rest = qualname.split(".")
    called = own_globals.get(first)
    if called is None:
        for mod in (build123d, one_d, two_d, three_d, composite, *_warehouse()):
            called = getattr(mod, first, None)
            if called is not None:
                break
    for name in rest:
        called = getattr(called, name, None)
    if called is None:
        return None
    try:
        params = [
            p.name
            for p in inspect.signature(called).parameters.values()
            if p.name != "self" and p.kind not in (p.POSITIONAL_ONLY, p.VAR_POSITIONAL, p.VAR_KEYWORD)
        ]
    except (TypeError, ValueError):
        return None
    name = qualname.removesuffix(".__init__")
    if not params:
        return f"{name}() takes no keyword arguments"
    close = difflib.get_close_matches(keyword, params, n=1)
    return f"{name}() takes no keyword {keyword}: it takes {', '.join(params)}" + (f"; {close[0]} is near it" if close else "")


def _shape_list(e):
    """What one shape has, asked of a ShapeList."""
    match = re.fullmatch(r"'ShapeList' object has no attribute '(\w+)'", str(e)) if isinstance(e, AttributeError) else None
    if not match:
        return None
    import build123d

    name = match.group(1)
    if not any(hasattr(kind, name) for kind in (build123d.Solid, build123d.Shell, build123d.Face, build123d.Wire, build123d.Edge, build123d.Vertex, build123d.Compound)):
        return None
    return f"a ShapeList, a list of shapes as .solids(), .faces() and .edges() give, has no .{name}: take one of its shapes ([0], or .sort_by(...)[-1]), or go through them ([s.{name} for s in ...])"


# The dimension of each kind of shape build123d asks for one of.
_KIND_DIMENSIONS = {"vertex": 0, "edge": 1, "wire": 1, "face": 2, "shell": 2, "solid": 3}


def _one_of(e, frames, own):
    """One shape asked of what holds another number of them: how many it holds, and how to take them."""
    match = re.fullmatch(r"Expected exactly one (\w+), found (\d+)", str(e)) if isinstance(e, ValueError) else None
    if not match:
        return None
    kind, found = match.group(1), int(match.group(2))
    holder = next((f.f_locals.get("shape", f.f_locals.get("self")) for f in reversed(frames) if f.f_code.co_name in ("get_single_shape", kind)), None)
    if holder is None:
        return None
    node = _parsed(text) if own and (text := _segment(own[-1])) is not None else None
    receiver = node.func.value if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == kind else None
    named = f"`{ast.unparse(receiver)}`" if isinstance(receiver, (ast.Name, ast.Attribute)) else f"the {type(holder).__name__}"
    many = "vertices" if kind == "vertex" else f"{kind}s"
    head = f"{named} has {f'no {kind}' if found == 0 else f'{found} {many}'}, where .{kind}() takes the {kind} of a shape that has just one"
    if type(holder).__name__ == "Text" and kind == "face":
        return f"{head}: a Text is a face per letter, and one more per dot or accent. Use it whole, as extrude(text, amount=2) raises every letter; or take its faces, .faces(), or one of them, as .faces().sort_by(Axis.X)[0] the first letter"
    dim, wanted = getattr(holder, "_dim", None), _KIND_DIMENSIONS.get(kind)
    if found == 0 and dim in _DIMENSIONS and wanted is not None and dim < wanted:
        return f"{head}: it is {_named(holder)}; {_RAISED.get((dim, wanted), f'make it {wanted}D')} first"
    if found == 0:
        return head
    pick = "sort_by(SortBy.VOLUME)[-1] the largest" if kind == "solid" else "sort_by(Axis.Z)[-1] the highest"
    return f"{head}: take them all, .{many}(), or one of them, as .{many}().{pick}"


def _undefined(e, own, own_globals):
    """A name the program never gives nor imports: where it is to be had, or the names near it."""
    match = re.fullmatch(r"name '(\w+)' is not defined", str(e)) if type(e) is NameError else None
    if not match:
        return None
    import builtins
    import math
    import sys

    import build123d

    name = match.group(1)
    # A name the program gives only further on, or in another function, is not one to import.
    if own:
        try:
            tree = ast.parse("".join(linecache.getlines(own[-1].filename)))
        except SyntaxError:
            return None
        for node in ast.walk(tree):
            given = (
                isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store) and node.id == name
                or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == name
                or isinstance(node, (ast.Import, ast.ImportFrom)) and any((a.asname or a.name.split(".")[0]) == name for a in node.names)
                or isinstance(node, ast.arg) and node.arg == name
            )
            if given:
                return None
    homes = [f"from {mod.__name__} import {name}" for mod in _warehouse() if getattr(getattr(mod, name, None), "__module__", None) == mod.__name__]
    if name in build123d.__all__:
        homes.insert(0, "from build123d import *")
    if hasattr(sys.modules.get("ocp_vscode"), name):
        homes.append(f"from ocp_vscode import {name}")
    if hasattr(math, name):
        homes.append(f"from math import {name}")
    if homes:
        return f"{name} is neither given nor imported in the program: {' or '.join(f'`{h}`' for h in homes)} brings it in"
    close = difflib.get_close_matches(name, [n for n in (*own_globals, *dir(builtins)) if not n.startswith("_")], n=3)
    if not close:
        return None
    return f"{name} is neither given nor imported in the program; {', '.join(close)} {'is' if len(close) == 1 else 'are'} near it"


# OpenCascade's collections, which OCP 8 binds in OCP.collections by their template, NCollection_Array1<gp_Pnt> as
# Array1_gp_Pnt, and no longer in their packages by OpenCascade's own names for them, TColgp_Array1OfPnt.
_COLLECTED = re.compile(r"(TColStd|TColgp|TColGeom2d|TColGeom|TopTools)_(H?Array[12]|H?Sequence|List|IndexedMap|Map)Of(\w+)")
_ELEMENTS = {"TColStd": {"Real": "double", "Integer": "int", "Boolean": "bool"}, "TColgp": "gp_", "TColGeom": "Geom_", "TColGeom2d": "Geom2d_", "TopTools": "TopoDS_"}


def _collected(e):
    """One of OpenCascade's collections imported where OCP 8 no longer has it: its name in OCP.collections."""
    match = re.match(r"cannot import name '(\w+)' from 'OCP\.\w+'", str(e)) if isinstance(e, ImportError) else None
    named = match and _COLLECTED.fullmatch(match.group(1))
    if not named:
        return None
    import OCP.collections

    package, kind, element = named.groups()
    elements = _ELEMENTS[package]
    there = f"{kind}_{elements.get(element, '') if isinstance(elements, dict) else elements + element}"
    if not hasattr(OCP.collections, there):
        return f"{match.group(1)} is one of OpenCascade's collections, which OCP 8 has in OCP.collections, named by their template: TColgp_Array1OfPnt is Array1_gp_Pnt"
    return f"{match.group(1)} is {there} in OCP 8, which has OpenCascade's collections in OCP.collections, named by their template: `from OCP.collections import {there}`"


def plainly(e, is_own):
    """What went wrong, in plain words, where `e` is a failure this module knows; None for any other."""
    frames = []
    tb = e.__traceback__
    while tb is not None:
        frames.append(tb.tb_frame)
        tb = tb.tb_next
    own = [s for s in traceback.extract_tb(e.__traceback__) if is_own(s.filename)]
    own_globals = next((f.f_globals for f in reversed(frames) if is_own(f.f_code.co_filename)), {})
    for said in (
        lambda: _mixed_dimensions(e, frames, is_own),
        lambda: _offset(e, frames),
        lambda: _nothing(e, frames, own, is_own),
        lambda: _keyword(e, own_globals),
        lambda: _shape_list(e),
        lambda: _one_of(e, frames, own),
        lambda: _undefined(e, own, own_globals),
        lambda: _collected(e),
    ):
        try:
            text = said()
        except Exception:
            text = None
        if text:
            return text
    return None

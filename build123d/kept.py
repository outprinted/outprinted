# The pieces a program's functions make, kept between builds: a slider's turn builds again what reads it, and
# reads back the rest. `marked` keeps them of itself, where that changes nothing a build says or shows;
# `cached_part` is the program's own word for one.
import ast
import contextlib
import enum
import functools
import hashlib
import inspect
import json
import os
import sys
import time
import types
import weakref

import build123d as bd
from build123d.build_common import _get_build_scope

from _cad_runner import letters, opcache

# A piece made in less is made again as fast as it is read back.
_WORTH_S = 0.02
# Where a library's code makes the same of the same each time: what a function reads elsewhere may be the clock's, a
# random number's or the machine's, and its piece is not kept.
_STEADY = frozenset({"OCP", "_cad_runner", "abc", "bd_warehouse", "bisect", "build123d", "builtins", "cmath", "collections", "colorsys", "copy", "dataclasses", "enum", "fractions", "functools", "itertools", "json", "math", "numbers", "numpy", "operator", "re", "scipy", "statistics", "string", "typing"})
# Names whose reading tells nothing of what is read, or whose call leaves something a piece read back would not.
_UNTOLD_NAMES = frozenset({"__import__", "eval", "exec", "globals", "locals", "open", "random", "setattr", "vars", "warn", "Mesher", *(name for name in dir(bd) if name.lower().startswith("export"))})
# The calls the app makes itself: of the program as it stands, each to move or lay out what is shown.
_POSES = ("exploded", "printed")
_PLAIN = (bool, int, float, str, bytes, type(None))
# What a shape holds that says how it was made or where it hangs, told apart (`_Told.shape`) or of no use outside Select.
_APART = frozenset({"_wrapped", "label", "_color", "topo_path", "_history", "_NodeMixin__children", "_NodeMixin__parent"})
# What every shape holds from its making on, where nothing has set it since.
_BARE = {"for_construction": False, "_material": None, "joints": {}, "created_on": None}
# The classes a shape is made in of its geometry alone, the nearest first in a class of one's own ancestry: a `Cylinder` is a Part with its sizes.
_KINDS = (bd.Part, bd.Sketch, bd.Curve, bd.Compound, bd.Solid, bd.Shell, bd.Face, bd.Wire, bd.Edge, bd.Vertex)


class _Untold(Exception):
    """What a function reads cannot be told, so nothing tells when its piece is another."""


class _Told:
    """
    What one call of a function is given and reads, as a key tells it: every value whole, its own module's and the
    project's functions and classes by their source and what they read in turn. A library's code is the cache
    folder's (opcache.configure). `sworn` is the program's own word (`cached_part`) that the function is a plain one.
    """

    def __init__(self, sworn=False):
        self.in_project = _run[0]
        self.sworn = sworn
        self.shapes = set()  # the ids of the shapes told, which the function's piece is none of
        self.lines = []  # where each function told of starts, which its letters are said by
        self.draws = False
        self._followed = set()
        self._within = set()

    def value(self, val):
        if type(val) in _PLAIN:
            return val
        if isinstance(val, enum.Enum):
            return ("enum", type(val).__qualname__, val.name)
        if inspect.ismodule(val):
            return self._library(val.__name__)
        if inspect.isfunction(val):
            return self.function(val)
        if inspect.isclass(val):
            return self._class(val)
        if inspect.isbuiltin(val):
            # A method bound to a library's object, as `random.random` is, reads what the object holds.
            if val.__self__ is not None and not inspect.ismodule(val.__self__):
                raise _Untold
            return self._library(val.__module__ or "", val.__qualname__)
        if id(val) in self._within:
            raise _Untold
        self._within.add(id(val))
        try:
            return self._object(val)
        finally:
            self._within.discard(id(val))

    def _object(self, val):
        if isinstance(val, bd.Shape):
            return self.shape(val)
        kind = type(val).__name__
        if isinstance(val, (bool, int, float, str, bytes)):
            # One with more to it than its value, as a measured size is.
            base = next(b for b in (bool, int, float, str, bytes) if isinstance(val, b))
            return (kind, base(val), self._held(val))
        if isinstance(val, bd.Vector):
            return ("vector", val.X, val.Y, val.Z)
        if isinstance(val, bd.Location):
            t = val.wrapped.Transformation()
            return ("location", *(t.Value(r, c) for r in (1, 2, 3) for c in (1, 2, 3, 4)))
        if isinstance(val, bd.Plane):
            return ("plane", *(self.value(v) for v in (val.origin, val.x_dir, val.z_dir)))
        if isinstance(val, bd.Axis):
            return ("axis", self.value(val.position), self.value(val.direction))
        if isinstance(val, bd.BoundBox):
            return ("box", self.value(val.min), self.value(val.max))
        if isinstance(val, bd.Color):
            return ("color", *val)
        if isinstance(val, os.PathLike):
            return ("path", os.fspath(val))
        if isinstance(val, range):
            return ("range", val.start, val.stop, val.step)
        if isinstance(val, (tuple, list)):
            own = self._class(type(val)) if self._own(type(val)) else None
            return (kind, own, *(self.value(v) for v in val))
        if isinstance(val, (set, frozenset)):
            return (kind, *sorted(repr(self.value(v)) for v in val))
        if isinstance(val, dict):
            return (kind, *((self.value(k), self.value(v)) for k, v in val.items()))
        if isinstance(val, types.SimpleNamespace):
            return ("namespace", self.value(vars(val)))
        if all(hasattr(val, a) for a in ("dtype", "shape", "tobytes")):
            return ("array", str(val.dtype), tuple(val.shape), hashlib.blake2b(val.tobytes(), digest_size=16).digest())
        if self._own(type(val)):
            return ("object", self._class(type(val)), self._held(val))
        raise _Untold

    def _held(self, val):
        """The attributes an object holds, in its own dictionary and in its classes' slots."""
        held = dict(getattr(val, "__dict__", {}))
        for cls in type(val).__mro__:
            slots = cls.__dict__.get("__slots__", ())
            for name in (slots,) if isinstance(slots, str) else slots:
                if name not in ("__dict__", "__weakref__") and hasattr(val, name):
                    held[name] = getattr(val, name)
        return tuple((name, self.value(v)) for name, v in held.items())

    def shape(self, node):
        """A shape whole: its geometry, where it hangs, its label, color and marks, and its children each so."""
        self.shapes.add(id(node))
        raw = node._wrapped
        held = vars(node)
        more = tuple((name, self.value(val)) for name, val in sorted(_set_on(node).items()))
        over, hung = getattr(node, "parent", None), []
        while over is not None:
            hung.append(opcache.loc_bytes(over._wrapped.Location()) if over._wrapped is not None else b"")
            over = over.parent
        return (
            "shape",
            type(node).__name__,
            self._class(type(node)) if self._own(type(node)) else None,
            opcache.raw_key(raw),
            tuple(hung),
            # An edge is filleted on the shape it was taken from.
            tuple(opcache.raw_key(of._wrapped) if isinstance(of, bd.Shape) else repr(of) for of in held.get("topo_path") or ()),
            node.label,
            # Not `color`, whose reading gives the shape the one of what it hangs in.
            None if node._color is None else tuple(node._color),
            more,
            tuple(self.shape(kid) for kid in getattr(node, "children", ())),
        )

    def _own(self, code):
        """Whether a function or a class is of the program or of a file of its project."""
        if inspect.isfunction(code):
            return self.in_project(code.__code__.co_filename)
        module = sys.modules.get(code.__module__)
        return code.__module__ == "__main__" or bool(module and self.in_project(getattr(module, "__file__", None) or ""))

    def _library(self, module, name=""):
        if not self.sworn and module.partition(".")[0] not in _STEADY:
            raise _Untold
        return ("library", module, name)

    def function(self, fn):
        fn = getattr(fn, "_cad_plain", fn)
        if not self._own(fn):
            return self._library(fn.__module__ or "", fn.__qualname__)
        if fn in self._followed:
            return ("again", fn.__qualname__)
        self._followed.add(fn)
        self.lines.append(fn.__code__.co_firstlineno)
        return ("function", fn.__qualname__, _source(fn), self.value(fn.__defaults__), self.value(fn.__kwdefaults__), self._held(fn), self._reads(fn))

    def _class(self, cls):
        if not self._own(cls):
            return self._library(cls.__module__, cls.__qualname__)
        if cls in self._followed:
            return ("again", cls.__qualname__)
        self._followed.add(cls)
        reads = []
        for name, member in vars(cls).items():
            for fn in (getattr(member, "fget", None), getattr(member, "fset", None), getattr(member, "func", None), getattr(member, "__func__", member)):
                # One a library wrote, as a dataclass's own `__init__`, follows from the source.
                if inspect.isfunction(fn) and self._own(fn):
                    reads.append((name, self.value(fn.__defaults__), self.value(fn.__kwdefaults__), self._reads(fn)))
            # A class's own value may be set after it is written.
            if not name.startswith("__") and type(member) in (*_PLAIN, list, dict, tuple, set):
                reads.append((name, self.value(member)))
        return ("class", cls.__qualname__, _source(cls), tuple(reads), tuple(self._class(base) for base in cls.__bases__))

    def _reads(self, fn):
        """The values a function reads by name: its module's, those its closure holds, and those of the project's modules it reads them of."""
        names = dict.fromkeys(_names(fn.__code__))
        if not self.sworn and not _UNTOLD_NAMES.isdisjoint(names):
            raise _Untold
        self.draws = self.draws or "Text" in names
        told = [*self._named(names, fn.__globals__)]
        for name, cell in zip(fn.__code__.co_freevars, fn.__closure__ or ()):
            with contextlib.suppress(ValueError):  # a cell not filled yet
                told.append((name, self.value(cell.cell_contents)))
        return tuple(told)

    def _named(self, names, held):
        for name in names:
            if name not in held:
                continue
            val = held[name]
            if inspect.ismodule(val) and self.in_project(getattr(val, "__file__", None) or ""):
                if val not in self._followed:
                    self._followed.add(val)
                    yield (name, tuple(self._named(names, vars(val))))
            else:
                yield (name, self.value(val))


def _set_on(node):
    """What a shape holds besides what every shape does: its marks, the sizes a `Box` keeps, what the program set."""
    return {name: val for name, val in vars(node).items() if name not in _APART and not (name in _BARE and type(val) is type(_BARE[name]) and val == _BARE[name])}


def _names(code):
    """The names `code` reads, of globals and of attributes, with those its lambdas and inner functions read."""
    yield from code.co_names
    for const in code.co_consts:
        if inspect.iscode(const):
            yield from _names(const)


_sources = weakref.WeakKeyDictionary()  # read once while the function or class lives


def _source(code):
    if code not in _sources:
        try:
            # The program is no module, which a class's source is looked for in.
            _sources[code] = _classes[code.__qualname__] if inspect.isclass(code) and code.__module__ == "__main__" else inspect.getsource(code)
        except (KeyError, OSError, TypeError):
            raise _Untold from None
    return _sources[code]


def _key(fn, args, kwargs, told):
    """The key of the piece `fn` makes of these arguments; None where what it reads cannot be told."""
    try:
        parts = (told.function(fn), told.value(args), told.value(kwargs))
    except Exception:
        # `_Untold`, or whatever an object half made or of an unforeseen kind trips: the program runs as it is written.
        return None
    # A letter's line is said of the program as it was when the piece was made.
    return opcache.make_op_key("kept", opcache.project, repr(parts), repr(told.lines) if told.draws else "")


# ---- A piece as it is kept: the shapes a call returned, alone or in tuples, lists and dicts of them and of plain values.


def _plain(val):
    """A value a shape holds as JSON: a number or a word as it is, the rest under its kind."""
    if type(val) in (bool, int, float, str, type(None)):
        return val
    if type(val) in (tuple, list):
        return {type(val).__name__: [_plain(v) for v in val]}
    if type(val) is dict and all(type(k) is str for k in val):
        return {"dict": {k: _plain(v) for k, v in val.items()}}
    if isinstance(val, enum.Enum) and getattr(bd, type(val).__name__, None) is type(val):
        return {"enum": [type(val).__name__, val.name]}
    if isinstance(val, bd.Location):
        t = val.wrapped.Transformation()
        return {"location": [t.Value(r, c) for r in (1, 2, 3) for c in (1, 2, 3, 4)]}
    raise _Untold


def _valued(said):
    """The value `_plain` wrote."""
    if type(said) is not dict:
        return said
    ((kind, held),) = said.items()
    if kind == "dict":
        return {k: _valued(v) for k, v in held.items()}
    if kind == "enum":
        return getattr(getattr(bd, held[0]), held[1])
    if kind == "location":
        return opcache.location_of(held)
    return (tuple if kind == "tuple" else list)(_valued(v) for v in held)


def _shaped(meta, raw):
    """A shape of the class it was, holding what it held. A class of sizes makes its geometry of them, so it is given the geometry's own class first."""
    cls = getattr(bd, meta["t"])
    node = next(kind for kind in _KINDS if issubclass(cls, kind))(raw)
    node.__class__ = cls
    return node


class _Pieces:
    """The shapes of one answer, each once, however many places it stands in: a group and the body in it are both returned often."""

    def __init__(self):
        self.leaves = []
        self.roots = []
        self._at = {}  # id of a node -> the root it is in, and the way down to it

    def add(self, val):
        def nodes(node, root, way):
            self._at[id(node)] = [root, way]
            for i, kid in enumerate(getattr(node, "children", ())):
                nodes(kid, root, [*way, i])

        if isinstance(val, bd.Shape):
            if id(val) not in self._at and getattr(val, "parent", None) is None:
                nodes(val, len(self.roots), [])
                self.roots.append(val)
        elif type(val) in (tuple, list):
            for v in val:
                self.add(v)
        elif type(val) is dict:
            for v in val.values():
                self.add(v)

    def written(self, val):
        if isinstance(val, bd.Shape):
            if id(val) not in self._at:
                raise _Untold
            return {"at": self._at[id(val)]}
        if type(val) in (tuple, list):
            return {type(val).__name__: [self.written(v) for v in val]}
        if type(val) is dict and all(type(k) is str for k in val):
            return {"dict": [[k, self.written(v)] for k, v in val.items()]}
        if type(val) in (bool, int, float, str, type(None)):
            return {"is": val}
        raise _Untold

    def node(self, node):
        cls = type(node)
        if getattr(bd, cls.__name__, None) is not cls:
            raise _Untold
        out = {"t": cls.__name__, "l": node.label, "c": None if node._color is None else [float(c) for c in node._color]}
        held = {name: _plain(val) for name, val in _set_on(node).items()}
        if held:
            out["h"] = held
        kids = getattr(node, "children", ())
        if kids:
            if cls is not bd.Compound:
                raise _Untold
            # One never moved is told from one put where it was (opcache.loc_bytes).
            at = {} if node._wrapped.Location().IsIdentity() else {"m": _plain(node.location)["location"]}
            return {**out, **at, "k": [self.node(kid) for kid in kids]}
        # Its own handle on the shape: the program moves the one it holds.
        self.leaves.append(opcache.same_shape(node._wrapped))
        return {**out, "i": len(self.leaves) - 1}


def _read(meta, leaves):
    """The answer `meta` writes of `leaves`, made anew at each reading, as each call of the function makes it."""
    def node_of(node):
        if "k" in node:
            made = bd.Compound()
            made.children = [node_of(kid) for kid in node["k"]]
            if "m" in node:
                made.move(opcache.location_of(node["m"]))
        else:
            made = _shaped(node, opcache.same_shape(leaves[node["i"]]))
        made.label = node["l"]
        made._color = None if node["c"] is None else bd.Color(*node["c"])
        vars(made).update((name, _valued(val)) for name, val in node.get("h", {}).items())
        return made

    roots = [node_of(node) for node in meta["roots"]]

    def read(val):
        ((kind, held),) = val.items()
        if kind == "at":
            node = roots[held[0]]
            for i in held[1]:
                node = node.children[i]
            return node
        if kind == "is":
            return held
        return {k: read(v) for k, v in held} if kind == "dict" else (tuple if kind == "tuple" else list)(read(v) for v in held)

    return read(meta["answer"])


_mem = {}  # key -> (meta, leaves)
# The build under way: whether a file is the program's, and how much it has said and shown so far (`begin`).
_run = [lambda path: False, lambda: None]
_classes = {}  # the source of each class the program writes, by its name


def begin(in_project, said, tree):
    """A build of the program `tree` starts, in a process that may have run another."""
    _mem.clear()
    _run[:] = [in_project, said]
    _classes.clear()
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef):
            # One written twice, as under an `if`, is told by both.
            _classes[node.name] = _classes.get(node.name, "") + ast.unparse(node)


def _load(key):
    """The answer kept under `key`, in a tuple, its letters drawn again; None where none is."""
    if key not in _mem:
        read = opcache.read_tree(key)
        if read is None:
            return None
        _mem[key] = read
    meta, leaves = _mem[key]
    letters.drawn.extend((dict(said), glyphs) for said, glyphs in meta.get("drawn", ()))
    return (_read(meta, leaves),)


def _keep(key, answer, drawn, sworn):
    """Keep `answer` under `key` with the letters `drawn` in making it, where it reads back the same or is sworn to; whether it is kept."""
    pieces = _Pieces()
    pieces.add(answer)
    if not pieces.roots or any(root._wrapped is None or root._wrapped.IsNull() for root in pieces.roots):
        return False
    meta = {"answer": pieces.written(answer), "roots": [pieces.node(root) for root in pieces.roots]}
    if drawn:
        meta["drawn"] = drawn
    again = _read(meta, pieces.leaves)
    if not sworn and _Told().value(again) != _Told().value(answer):
        return False
    _mem[key] = (meta, pieces.leaves)
    opcache.write_tree(key, meta, pieces.leaves)
    return True


def _left_alone(fn, args, kwargs, key, told, answer):
    """Whether making `answer` left what `fn` reads as it was, and put no shape of that in it."""
    after, made = _Told(), _Told()
    if _key(fn, args, kwargs, after) != key:
        return False
    made.value(answer)
    return made.shapes.isdisjoint(told.shapes | after.shapes)


def keeping(fn, sworn=False):
    """
    `fn` with its pieces kept. One is kept only where reading it back is the same to the program as making it:
    nothing it reads was changed by making it, nothing was said meanwhile, and no shape it was given or reads is
    in it, since the program may turn that one later. `sworn`, the program says so itself (`cached_part`).
    """
    # Set once a call shows it makes no piece worth keeping, or none that can be: the calls after it go straight through.
    plainly = False

    @functools.wraps(fn)
    def kept(*args, **kwargs):
        nonlocal plainly
        # Inside a builder's `with`, what it makes is the builder's too.
        if plainly or _get_build_scope() is not None:
            return fn(*args, **kwargs)
        told = _Told(sworn)
        key = _key(fn, args, kwargs, told)
        if key is None:
            plainly = True
            return fn(*args, **kwargs)
        hit = _load(key)
        if hit is not None:
            return hit[0]
        said, letters_then, t0 = _run[1](), len(letters.drawn), time.perf_counter()
        answer = fn(*args, **kwargs)
        plainly = True
        if time.perf_counter() - t0 >= (opcache.MIN_CACHE_S if sworn else _WORTH_S):
            drawn = letters.drawn[letters_then:]
            with contextlib.suppress(Exception):
                # Letters drawn unseen are said by a line the key does not hold.
                if sworn or (_run[1]() == said and (told.draws or not drawn) and _left_alone(fn, args, kwargs, key, told, answer)):
                    plainly = not _keep(key, answer, drawn, sworn)
        return answer

    kept._cad_plain = fn
    return kept


def marked(tree, motions):
    """`tree` with each function of its own kept, as `_cad_keeping`, but those decorated and those the app calls itself."""
    called = {*motions, *_POSES}
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and not node.decorator_list and node.name not in called:
            node.decorator_list.append(ast.copy_location(ast.Name("_cad_keeping", ast.Load()), node))
    return tree

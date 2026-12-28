# What a part does as one thing about it changes, by formulas its program gives (`@study`): each function is worked
# out along its input as the part is built, and the page's study tab draws between those (src/cad/study).
import inspect
import math
import sys
import time

from build123d import Vector, Vertex

from _cad_runner.errors import AtLine

SAMPLES = 61
# How long one study may take over all its points: formulas take a thousandth of it, and a part built anew at each point many times it.
BUDGET_S = 2.0
_SHAPE = "(value, unit, piece, (x, y, z) where on it, 'max' or 'min', limit, what the limit is), each after the unit left out where there is none"
# How far a value's spot may be off its piece, of the piece's size: the middle of a hole in it is, and a place of another piece or another state is further.
SPOT_OFF = 0.1

_STATE = None


def begin():
    """Reset the declarations before a run of main.py."""
    global _STATE
    _STATE = []


def study(name, *, input, to, start=None, unit="", about="", assumes=(), sources=(), section=None, fill=None, push=None, motions=None):
    """
    Decorator: a function of one input, by formulas, that says what the part does at it. Shown as a tab with a chart, a slider and the part cut open in color.
    `@study("Bottle pressure", input="Pressure", unit="bar", to=(0, 12), start=6, about="How much pressure the cap holds.")` over
    `def bottle(bar): return {"Wall stress": (bar * 0.1 * r / wall, "MPa", cap, "max", 25, "PETG across its layers"), "Push on the cap": (bar * 0.1 * pi * r**2, "N", cap)}`.
    It returns a dict of values by label, the one that answers the question first: each `(value, unit)`, then the piece it is about, which is colored and named in the cut, then `"max"` or `"min"` with the limit it must stay on the right side of and a few words on what that limit is.
    A label with the value stands on that piece in the cut. Where the number is of one place on it, say the place after the piece, `(force, "N", chassis, (stop_x, 0, stop_z))`: a force where it acts, a stress where it is highest, a gap where it is measured.
    `to` is the input's range, wide enough that the first limit to be passed is passed inside it, and `start` where the slider stands. Say the part's sizes by its parameters, so the study follows them.
    Only arithmetic goes inside: it is worked out at 61 points of the input, so measure the part (`cap.volume`) once, above it. A value that does not exist at some input is None there.
    `assumes` says what the formulas leave out and `sources` where they and the limits come from, a sentence each: both are shown.
    `section` is the plane the part is cut on, `("y", 0)`; left out, the one that shows most of its pieces.
    Draw the input in the cut too, so the picture moves with the slider. What fills a piece: `fill=(tank, lambda ml: floor + ml * 1000 / area)`, the piece and how high it stands in it, mm; for a room measured another way, the axis too, `fill=(case, lambda l: face + l * 1e6 / opening, "y")`, or `"-y"` from the far end.
    What pushes on a piece: `push=((x, y, z), (0, 0, -1))`, where it pushes and which way, an arrow that grows with the input.
    A study of the part in another state than it is built in, a lever pulled to its stop, a lid open, says so: `motions={"pull_lever": 100}`, each of the part's motions by its name and its value in its range. The part moves there as the study opens, and is cut, labeled and pushed on as it stands there: `section`, `fill`, `push` and the places of values are where things are then.
    """

    caller = sys._getframe(1)
    file, line = caller.f_code.co_filename, caller.f_lineno

    def wrong(said):
        return AtLine(f"study {name!r}: {said}", file, line)

    if not isinstance(name, str) or not name.strip():
        raise AtLine('a study is named first: @study("Bottle pressure", input="Pressure", unit="bar", to=(0, 12))', file, line)
    try:
        if isinstance(to, (str, bytes, bytearray)):
            raise TypeError(to)
        vals = tuple(to)
        if len(vals) != 2:
            raise TypeError(to)
        lo, hi = (_scalar(v) for v in vals)
    except (TypeError, ValueError, OverflowError):
        raise wrong(f"to is the input's range, two numbers from the lower end to the higher, got {to!r}") from None
    if not (lo < hi):
        raise wrong(f"to is the input's range, from the lower end to the higher, got {to!r}")
    if start is None:
        first = (lo + hi) / 2
    else:
        try:
            first = _scalar(start)
        except (TypeError, ValueError, OverflowError):
            raise wrong(f"start={start!r} is outside to={to!r}: the slider stands in the input's range") from None
    if not (lo <= first <= hi):
        raise wrong(f"start={start!r} is outside to={to!r}: the slider stands in the input's range")
    if any(s["name"].lower() == name.strip().lower() for s in _STATE):
        raise wrong("there is one of that name already, and each is a tab of its own: name them apart")
    cut = None
    if section is not None:
        try:
            if isinstance(section, (str, bytes, bytearray)):
                raise TypeError(section)
            axis, at = section
            if not isinstance(axis, str):
                raise TypeError(axis)
            cut = {"axis": axis.lower(), "at": _scalar(at)}
        except (TypeError, ValueError, OverflowError):
            cut = {"axis": None, "at": math.nan}
        if cut["axis"] not in ("x", "y", "z"):
            raise wrong(f"section is the axis the cut is across and where along it, mm, as ('y', 0), got {section!r}")

    filled = None
    if fill is not None:
        piece, height, *along = fill if isinstance(fill, (list, tuple)) and len(fill) in (2, 3) else (None, None)
        axis = along[0].lower() if along and isinstance(along[0], str) else ("" if along else "z")
        if piece is None or not callable(height) or axis not in ("x", "y", "z", "-x", "-y", "-z"):
            raise wrong(f"fill is the piece it fills and a function of the input that says how far, mm: (tank, lambda ml: floor + ml * 1000 / area), then the axis where that is not up, got {fill!r}")
        if cut and cut["axis"] == axis[-1]:
            raise wrong(f"it fills along {axis[-1]} and is cut across it, so the cut would not show how far: cut it across another axis")
        filled = {"piece": piece, "to": height, "axis": axis}
    pushed = None
    if push is not None:
        try:
            if isinstance(push, (str, bytes, bytearray)):
                raise TypeError(push)
            raw = tuple(push)
            if len(raw) != 2 or any(isinstance(p, (str, bytes, bytearray)) for p in raw):
                raise TypeError(push)
            at, way = ([_scalar(v) for v in p] for p in raw)
        except (TypeError, ValueError, OverflowError):
            at = way = ()
        long = math.hypot(*way) if len(way) == 3 else 0.0
        if len(at) != 3 or len(way) != 3 or not long or not math.isfinite(long):
            raise wrong(f"push is where it pushes and which way, two points as ((x, y, z), (0, 0, -1)), got {push!r}")
        pushed = {"at": at, "way": [v / long for v in way]}
    try:
        stands = {str(k): _scalar(v) for k, v in dict(motions or {}).items()}
    except (TypeError, ValueError, OverflowError):
        raise wrong(f"motions is how far along each of the part's motions it stands, by their names, as {{'pull_lever': 100}}, got {motions!r}") from None

    def keep(fn):
        if not callable(fn):
            raise wrong("it goes over the function that works it out: @study(...) on the line above its def")
        needed = [p for p in inspect.signature(fn).parameters.values() if p.default is p.empty and p.kind not in (p.VAR_POSITIONAL, p.VAR_KEYWORD)]
        if len(needed) != 1:
            raise wrong(f"{fn.__name__} takes one input, the study's, got {len(needed)}: fix the others at a value, or give each a study of its own")
        said = {"name": name.strip(), "input": str(input), "unit": _unit(unit), "lo": lo, "hi": hi, "start": first, "about": str(about), "section": cut, "fill": filled, "push": pushed, "motions": stands, "fn": fn, "file": file, "line": line}
        # One sentence given bare is one sentence, not its letters.
        for key, given in (("assumes", assumes), ("sources", sources)):
            said[key] = [given] if isinstance(given, str) else [str(s) for s in given]
        _STATE.append(said)
        return fn

    return keep


def _unit(said):
    """A unit as it is shown: liters are L, as "0.49 l" reads as a one."""
    said = str(said)
    return "L" + said[1:] if said == "l" or said.startswith("l/") else said


def _is_bool(value):
    """Python bool and NumPy bool scalars, which do not subclass Python bool."""
    return isinstance(value, bool) or (type(value).__module__ == "numpy" and type(value).__name__ in ("bool", "bool_"))


def _scalar(value):
    """A finite real number, rejecting booleans and strings."""
    if _is_bool(value) or isinstance(value, (str, bytes, bytearray)):
        raise TypeError(value)
    out = float(value)
    if not math.isfinite(out):
        raise ValueError(value)
    return out


def _number(value):
    """A value as a number, or None where it is not one at this input: None, not finite, or the root of something negative."""
    if value is None or isinstance(value, complex):
        return None
    if _is_bool(value) or isinstance(value, (str, bytes, bytearray)):
        raise TypeError(value)
    try:
        value = float(value)
    except OverflowError:
        return None
    return value if math.isfinite(value) else None


def _point(said):
    """A place as it is given, a tuple, a list or a Vector, as three numbers; None where it is no place."""
    at = list(said) if isinstance(said, (tuple, list, Vector)) else ()
    if len(at) != 3:
        return None
    try:
        return [_scalar(v) for v in at]
    except (TypeError, ValueError, OverflowError):
        return None


def _read(label, said):
    """One value as the function gives it, or a ValueError saying what is wrong with it."""
    items = list(said) if isinstance(said, (list, tuple)) else [said]
    if not items:
        raise ValueError(f"{label!r} is empty: it is {_SHAPE}")
    value = items.pop(0)
    try:
        out = {"value": _number(value), "unit": "", "part": None, "spot": None, "limit": None}
    except (TypeError, ValueError):
        raise ValueError(f"{label!r} starts with {value!r}, which is not a number: it is {_SHAPE}") from None
    # Minutes are "min" too: it is a limit's side only where the limit comes next.
    if items and isinstance(items[0], str) and (items[0] not in ("max", "min") or (items[0] == "min" and not isinstance((*items[1:], "")[0], (int, float)))):
        out["unit"] = _unit(items.pop(0))
    if items and not isinstance(items[0], (str, int, float)):
        if _point(items[0]):
            raise ValueError(f"{label!r} has a spot and no piece it is on: it is {_SHAPE}")
        out["part"] = items.pop(0)
        if items and not isinstance(items[0], (str, int, float)):
            out["spot"] = _point(items.pop(0))
            if out["spot"] is None:
                raise ValueError(f"{label!r} is {_SHAPE}, got {said!r}")
    if items:
        side, *rest = items
        if side not in ("max", "min") or len(rest) not in (1, 2) or (len(rest) == 2 and not isinstance(rest[1], str)):
            raise ValueError(f"{label!r} is {_SHAPE}, got {said!r}")
        try:
            limit = _number(rest[0])
        except (TypeError, ValueError):
            raise ValueError(f"{label!r} is {_SHAPE}, got {said!r}") from None
        if limit is None:
            raise ValueError(f"{label!r} has a limit that is not a number: {rest[0]!r}")
        out["limit"] = {"side": side, "value": limit, "label": rest[1] if len(rest) == 2 else "Limit"}
    return out


def _along(s, solids_of, names, off):
    """One study's values, each at every point of its input."""

    def wrong(said, line=None):
        return AtLine(f"study {s['name']!r}: {said}", s["file"], line or s["line"])

    at = [s["lo"] + (s["hi"] - s["lo"]) * i / (SAMPLES - 1) for i in range(SAMPLES)]
    rows, thrown, began = {}, None, time.perf_counter()
    for i, x in enumerate(at):
        where = f"at {s['input']} = {x:g}{' ' + s['unit'] if s['unit'] else ''}"
        try:
            said = s["fn"](x)
        except (ArithmeticError, ValueError) as e:
            # Nothing there: divided by nothing, or a root or a logarithm of what has none. The chart has a gap.
            thrown = thrown or (e, where)
            continue
        except Exception as e:
            raise wrong(f"{type(e).__name__} {where}: {e}", _line_in(e, s["file"])) from e
        spent = time.perf_counter() - began
        if spent > BUDGET_S and i + 1 < SAMPLES:
            each = spent / (i + 1)
            raise wrong(f"it takes {each:.2g} s a point, {each * SAMPLES:.0f} s for its {SAMPLES}, where a study gets {BUDGET_S:g} s: keep arithmetic alone in {s['fn'].__name__}, and build or measure the part once, above it")
        if not isinstance(said, dict) or not said:
            raise wrong(f"{s['fn'].__name__} returns its values by label, {{'Wall stress': (stress, 'MPa', wall, 'max', 40)}}, got {said!r} {where}")
        for label, given in said.items():
            try:
                read = _read(label, given)
            except ValueError as e:
                raise wrong(f"{e}, {where}") from None
            as_said = {k: read[k] for k in ("unit", "part", "spot", "limit")}
            row = rows.setdefault(str(label), {"values": [None] * SAMPLES, **as_said})
            row["values"][i] = read["value"]
            if row["limit"] != read["limit"]:
                raise wrong(f"the limit of {label!r} changes with the input, {where}: a limit is one number. Return what is left to it instead, (limit - value, unit, piece, 'min', 0)")
            if row["spot"] != read["spot"]:
                raise wrong(f"the spot of {label!r} changes with the input, {where}: its label stands in one place, so give the place it matters most")
            # A group written in the function is another list at each point, of the same pieces.
            if row["unit"] != read["unit"] or (row["part"] is not read["part"] and (row["part"] is None or read["part"] is None or solids_of(row["part"]) != solids_of(read["part"]))):
                raise wrong(f"{label!r} changes its unit or its piece with the input, {where}: give each its own label")
    if not rows:
        e, where = thrown
        raise wrong(f"it has no value at any input. The first, {where}: {type(e).__name__}: {e}", _line_in(e, s["file"])) from e
    out = []
    for label, row in rows.items():
        if all(v is None for v in row["values"]):
            raise wrong(f"{label!r} is not a number at any input from {s['lo']:g} to {s['hi']:g}")
        value = {"key": f"v{len(out) + 1}", "label": label, "unit": row["unit"], "values": row["values"]}
        if row["part"] is not None:
            solids = solids_of(row["part"])
            if not solids:
                raise wrong(f"{label!r} is about a piece that is not in what the program shows: name one of the pieces shown, or a group of them")
            value["part"], value["solids"] = _called(row["part"], [names[h] for h in solids]), solids
            if row["spot"]:
                value["spot"] = row["spot"]
                if far := off(row["spot"], solids):
                    raise wrong(f"the spot of {label!r} is {far:.0f} mm off {value['part']}: it is where on the piece the value is, in the part's own coordinates")
        if row["limit"]:
            value["limit"] = row["limit"]
        out.append(value)
    out[0]["headline"] = True
    return at, out


def _filled(s, solids_of):
    """How far what fills a piece stands in it at each point of the input."""

    def wrong(said):
        return AtLine(f"study {s['name']!r}: {said}", s["file"], s["line"])

    fill = s["fill"]
    solids = solids_of(fill["piece"])
    if not solids:
        raise wrong("it fills a piece that is not in what the program shows: name one of the pieces shown, or a group of them")
    to = []
    for i in range(SAMPLES):
        x = s["lo"] + (s["hi"] - s["lo"]) * i / (SAMPLES - 1)
        try:
            to.append(_number(fill["to"](x)))
        except (ArithmeticError, ValueError):
            to.append(None)
        except Exception as e:
            raise wrong(f"fill's function: {type(e).__name__} at {s['input']} = {x:g}: {e}") from e
    if all(v is None for v in to):
        raise wrong("fill's function gives no number at any input")
    return {"solids": solids, "axis": fill["axis"][-1], "from": "high" if fill["axis"][0] == "-" else "low", "to": to}


def _line_in(e, file):
    """The line of the program an exception came from, the innermost."""
    tb, line = e.__traceback__, None
    while tb:
        if tb.tb_frame.f_code.co_filename == file:
            line = tb.tb_lineno
        tb = tb.tb_next
    return line


def _called(node, names):
    """What pieces are called together: their own label, else what their names have alike (four of "wheel 1" to "wheel 4" are "wheel"), else the first and how many more."""
    label = str(getattr(node, "label", "") or "").strip()
    if label:
        return label
    alike = {name.rstrip("0123456789 _-#") or name for name in names}
    if len(set(names)) == 1:
        return names[0]
    return alike.pop() if len(alike) == 1 else f"{names[0]} and {len(names) - 1} more"


def _stands(s, poses):
    """How far along each of the part's motions it stands in a study, those it is not at rest in, and the solids that are not where they are built."""

    def wrong(said):
        return AtLine(f"study {s['name']!r}: {said}", s["file"], s["line"])

    by_name = {m["name"]: m for m in poses.get("motions", ())}
    # One that moves no piece at this setting of the part's parameters leaves it at rest.
    still = {m["name"] for m in poses.get("still", ())}
    stands = {}
    for name, value in s["motions"].items():
        m = by_name.get(name)
        if m and not m["from"] <= value <= m["to"]:
            raise wrong(f"motions says {name} is at {value:g}, and it goes from {m['from']:g} to {m['to']:g}")
        if m and value:
            stands[name] = value
        elif not m and name not in still:
            has = f"it has {', '.join(by_name)}" if by_name else "it has none. One is a function with its range on its def line, def pull_lever(pulled):  # [0:100]"
            raise wrong(f"motions says {name!r}, which is no motion this part plays: {has}")
    return stands, {int(h) for moved in (poses.get("moment"), *(at for name in stands for at in by_name[name]["positions"])) for h in moved or ()}


def _off(at, solids, shape_of, moved):
    """How far a spot is off the solids it is on, mm, None where it is on them, or by a hole in one."""
    # One of them is not where its shape is.
    if moved.intersection(solids):
        return None
    shapes = [shape_of(h) for h in solids]
    far = min(shape.distance_to(Vertex(*at)) for shape in shapes)
    return far if far > SPOT_OFF * max(shape.bounding_box().diagonal for shape in shapes) else None


def collect(solids_of, names, shape_of, poses):
    """Each study worked out along its input; None where the program has none. `solids_of` gives a node's solids by their places in the build, `names` is what each of those is called and `shape_of` its solid, and `poses` is what the build keeps of its motions (poses.py)."""
    out = []
    for k, s in enumerate(_STATE):
        stands, moved = _stands(s, poses)
        at, values = _along(s, solids_of, names, lambda spot, solids: _off(spot, solids, shape_of, moved))
        said = {"id": f"study_{k + 1}", "name": s["name"], "about": s["about"], "input": {"label": s["input"], "unit": s["unit"], "start": s["start"]}, "at": at, "values": values, "assumes": s["assumes"], "sources": s["sources"]}
        if s["section"]:
            said["section"] = s["section"]
        if stands:
            said["motions"] = stands
        if s["fill"]:
            said["input"]["fill"] = _filled(s, solids_of)
        if s["push"]:
            said["input"]["push"] = s["push"]
        out.append(said)
    return out or None

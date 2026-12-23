# Builtin size helpers: fit() checks the gap a program keeps between two printed
# pieces, and measured() reads a size the person measured from measurements.json.
import copy
import json
import math
import os
import warnings

# The gap on each side between two printed pieces, mm, by how they fit: a press or
# a snug hold, a push that slides, and a pair that turns or slides freely.
FITS = {"close": 0.1, "medium": 0.2, "loose": 0.4}

# Under this two printed faces fuse or jam: a bind, not a fit.
BIND = 0.1

# Under this a pair that moves against each other rubs and sticks.
MOVING = 0.3


def _rebuild_float(cls, value, kwargs):
    return cls(value, **kwargs)


class _FloatData(float):
    """Float subclass carrying named metadata attributes through copy, deepcopy, and pickle."""

    _FIELDS = ()

    def _kwargs(self, deepcopy_memo=None):
        if deepcopy_memo is None:
            return {k: getattr(self, k) for k in self._FIELDS}
        return {k: copy.deepcopy(getattr(self, k), deepcopy_memo) for k in self._FIELDS}

    def __copy__(self):
        return type(self)(float(self), **self._kwargs())

    def __deepcopy__(self, memo):
        res = type(self)(float(self), **self._kwargs(memo))
        memo[id(self)] = res
        return res

    def __reduce__(self):
        return (_rebuild_float, (type(self), float(self), self._kwargs()))

    def __reduce_ex__(self, protocol):
        return self.__reduce__()


class Fit(_FloatData):
    """A gap between two printed pieces in mm on each side, checked (behaves as a float)."""

    _FIELDS = ("kind", "moving")

    def __new__(cls, gap, *, kind, moving):
        obj = super().__new__(cls, float(gap))
        obj.gap = float(gap)
        obj.kind = kind
        obj.moving = bool(moving)
        return obj

    def __str__(self):
        return f"{self.gap:g} mm a side ({self.kind}{', moving' if self.moving else ''})"

    def __repr__(self):
        return f"Fit({self})"


def fit(gap, moving=False):
    """The gap between two printed pieces, mm on each side, checked; keep it a slider of its own.

    The gap is the program's own parameter, so a print that comes out too tight or
    too loose is fixed by turning one number: `pin_gap = 0.2  # [0.1:0.05:0.6]`,
    then `hole_d = pin_d + 2 * fit(pin_gap)`. Start it from the fit table, mm a side:
    close 0.1 (a press or snug hold), medium 0.2 (slides with a push), loose 0.4 (turns
    or slides freely). Pass `moving=True` for a pair that moves against each other,
    a hinge, a slider, a wheel on its axle: it needs 0.3 or more. The build warns of a
    gap under 0.1, a bind: printed faces that close fuse or jam. Returns the gap, its
    `.kind` (bind, close, medium or loose) and `.moving`.
    """
    if isinstance(gap, (bool, str, bytes)):
        raise TypeError(f"fit(gap, moving=False) expects a numeric clearance in mm (e.g. fit(0.2)), not {gap!r}")
    try:
        gap = float(gap)
    except (TypeError, ValueError):
        raise TypeError(f"fit(gap, moving=False) expects a numeric clearance in mm (e.g. fit(0.2)), not {gap!r}") from None
    if not math.isfinite(gap):
        raise ValueError(f"fit(gap, moving=False) expects a finite numeric clearance in mm (e.g. fit(0.2)), not {gap!r}")
    kind = "bind" if gap < BIND else max((name for name, at in FITS.items() if gap >= at), key=FITS.get)
    if gap < BIND:
        warnings.warn(f"fit({gap:g}): a gap under {BIND:g} mm a side binds: printed faces that close fuse or jam; close is {FITS['close']:g}", stacklevel=2)
    elif moving and gap < MOVING:
        warnings.warn(f"fit({gap:g}, moving=True): a moving pair under {MOVING:g} mm a side rubs and sticks; loose is {FITS['loose']:g}", stacklevel=2)
    return Fit(gap, kind=kind, moving=moving)


class Measured(_FloatData):
    """A size the person measured on a measuring sheet, as on file (behaves as a float: the mean of its readings)."""

    _FIELDS = ("step", "title", "values", "unit", "sheet", "tool", "unsure")

    def __new__(cls, value, *, step, title, values, unit, sheet, tool, unsure):
        obj = super().__new__(cls, float(value))
        obj.step = step
        obj.title = title
        obj.values = list(values)
        obj.unit = unit
        obj.sheet = sheet
        obj.tool = tool
        obj.unsure = bool(unsure)
        return obj

    def __str__(self):
        return f"{float(self):g} {self.unit} ({self.title}, sheet {self.sheet}{', not sure' if self.unsure else ''})"

    def __repr__(self):
        return f"Measured({self})"


def _number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and abs(v) != float("inf")


def _sizes():
    """Every size on file, its latest reading by step id: the project's measurements.json, where a part of a project reads it (src/document/links.ts), then the document's own, which wins."""
    on_file = [s for s in (_sizes_in(os.path.join(".cad-project", "measurements.json")), _sizes_in("measurements.json")) if s is not None]
    return {k: v for s in on_file for k, v in s.items()} if on_file else None


def _sizes_in(path):
    """Every size a measurements.json has, its latest reading by step id, as the app reads them (src/cad/measure/sizes.ts sizesOnFile)."""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return None
    sheets = data.get("sheets") if isinstance(data, dict) else None
    sizes = {}
    for sheet in sorted((s for s in sheets or [] if isinstance(s, dict) and _number(s.get("sheet"))), key=lambda s: s["sheet"]):
        for st in sheet.get("steps") or []:
            values = st.get("values") if isinstance(st, dict) else None
            if st.get("kind") == "number" and isinstance(st.get("id"), str) and isinstance(values, list) and values and all(_number(v) for v in values):
                sizes[st["id"]] = (sheet, st)
    return sizes


def measured(step):
    """A size the person measured, read from measurements.json by its step id: `rim = measured("rim-depth")`.

    The latest sheet's reading of that step, the mean where it took several, in the
    step's unit (mm unless the sheet asked another); it follows a new sheet that
    measures the step again, and the panel shows it with how it was measured. Read
    every measured size so, never copied in as a number; keep a fit's gap apart, as
    its own slider (fit). Returns the number, with `.values`, `.unit`, `.title`,
    `.sheet`, `.tool` and `.unsure`. An id not on file fails, naming those that are.
    """
    sizes = _sizes()
    if sizes is None:
        raise LookupError(f'measured("{step}"): the project has no measurements.json: measure the size with a measuring sheet first')
    if step not in sizes:
        raise LookupError(f'measured("{step}"): measurements.json has no size of that id; it has {", ".join(sorted(sizes)) or "none"}')
    sheet, st = sizes[step]
    values = st["values"]
    return Measured(
        sum(values) / len(values),
        step=step,
        title=st.get("title") or step,
        values=values,
        unit=st.get("unit") or "mm",
        sheet=sheet["sheet"],
        tool=st.get("tool"),
        unsure=st.get("unsure") is True,
    )

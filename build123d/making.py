# How a part is made and put together, as its program says it: `build_step` and `before_start`, and a piece's
# `made_by` mark, which the page's Build it tab plays and lists (src/cad/making). What a program does not say is
# worked out from its pieces (src/cad/making/plan.ts).
import math
import re
import sys

from _cad_runner.errors import AtLine

PROCESSES = ("print", "laser", "mill", "mold", "hand")
TOOLS = ("hex-key", "screwdriver", "wrench", "soldering-iron", "glue", "press", "cutters", "hammer")
# The short names in capitals in a material's own name that are words, not what it is called by (ABS, PA12).
WORDS = {"HOT", "COLD", "HALF", "HARD", "SOFT", "PURE", "CAST", "OAK", "ASH", "GOLD"}

_STATE = None


def begin():
    """Reset the declarations before a run of main.py."""
    global _STATE
    _STATE = {"steps": [], "before": []}


def build_step(title, *parts, note="", tool=None, look=None, up=None):
    """
    Say one step of the part's assembly instructions, in the order the calls are made: `build_step("Fit the axle", axle, note="It clicks past the ridge.")`.
    `parts` are the pieces and bought parts that go in, in that order, as they stand in the assembly; `note` is what to do and watch for.
    One that goes into a piece a later step puts in is put into it as it lies by itself, and the two go in together.
    `tool` names what drives them home (`"hex-key"`, `"screwdriver"`, `"wrench"`, `"soldering-iron"`, `"glue"`, `"press"`, `"cutters"`, `"hammer"`).
    `look` is the direction the step is looked at from, and `up` the side of the assembly that is up on the bench for it, each a 3D vector out of the part.
    A program that says no steps has them worked out from its pieces; of one that says some, what is set into a piece comes first (inserts, what is pressed in), a piece its screws go through ahead of them, and the rest after all it says.
    """
    caller = sys._getframe(1)
    at = (caller.f_code.co_filename, caller.f_lineno)
    if not isinstance(title, str) or not title.strip():
        raise AtLine('build_step is given its title first, what the person does in a few words: build_step("Fit the axle", axle)', *at)
    if not parts:
        raise AtLine(f"build_step({title!r}) names no parts: pass the pieces that go in", *at)
    if tool is not None and tool not in TOOLS:
        raise AtLine(f"build_step({title!r}) has tool={tool!r}: say one of {', '.join(repr(t) for t in TOOLS)}", *at)
    ways = {}
    for key, way in (("look", look), ("up", up)):
        if way is not None:
            try:
                x, y, z = (float(v) for v in way)
            except (TypeError, ValueError):
                x = y = z = 0.0
            if not 0 < math.hypot(x, y, z) < math.inf:
                raise AtLine(f"build_step({title!r}) has {key}={way!r}: it is a direction out of the part, three numbers, like (0, 0, 1) for its top", *at)
            ways[key] = [x, y, z]
    _STATE["steps"].append({"title": title.strip(), "parts": parts, "said": {"note": str(note or "").strip(), "tool": tool, **ways}, "at": at})


def before_start(*notes):
    """Say what a person has to know ahead of making the part, a sentence each, shown first in the Build it tab: `before_start("Print the arm on its side, so its layers run along it.")`."""
    _STATE["before"].extend(str(n).strip() for n in notes if str(n).strip())


def named_material(material):
    """A bd_materials material as a person says it: `Alu_G6061_T6` is "Aluminum 6061 T6", `Hardwood_WALNUT` "Hardwood walnut"; None for a part that has none."""
    name = getattr(material, "name", None)
    if not name:
        return None
    words = re.sub(r"(?<=[a-z])(?=[A-Z])", "_", str(name)).split("_")
    words = [w if re.search(r"\d", w) or (len(w) < 5 and w.isupper() and w not in WORDS) else w.lower() for w in words if w.lower() != "generic"]
    said = re.sub(r"\bg(?=a?\d)", "", " ".join(words), flags=re.I).replace("alu ", "aluminum ")
    return said[:1].upper() + said[1:]


def collect(solids_of):
    """What the program said, its parts by the places of their solids, in the order it gave them; None where it said nothing. `solids_of` gives a node's solids."""
    if not _STATE["steps"] and not _STATE["before"]:
        return None
    steps = []
    for said in _STATE["steps"]:
        solids = list(dict.fromkeys(k for p in said["parts"] for k in solids_of(p)))
        if not solids:
            raise AtLine(f"build_step({said['title']!r}) names parts that are not in what the program shows. A part that was copied, as `hardware()` copies what it is given, is named by its copy", *said["at"])
        steps.append({"title": said["title"], "solids": solids, **{k: v for k, v in said["said"].items() if v}})
    return {"steps": steps, "before": _STATE["before"]}

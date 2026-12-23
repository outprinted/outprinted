# The other parts of a project, as a program links them: part("name") reads the
# latest good build of another part of the same project, which the app lays in the
# run folder as a binary `.vxpart` preserving tree metadata (src/document/links.ts).
import json
import os

FOLDER = ".cad-project"


def _about():
    try:
        with open(os.path.join(FOLDER, "parts.json"), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return None


def _leaves(node):
    kids = list(getattr(node, "children", ()) or ())
    if not kids:
        yield node
    for kid in kids:
        yield from _leaves(kid)


def _labelled(node, label):
    if getattr(node, "label", "") == label:
        return node
    for kid in getattr(node, "children", ()) or ():
        found = _labelled(kid, label)
        if found is not None:
            return found
    return None


def _same(a, b):
    """Whether a value as parts.json keeps it is the one a call gives: True is no 1, a number is the same as a float or an int, a list as a tuple."""
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return float(a) == float(b)
    if isinstance(a, list) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return type(a) is type(b) and a == b


def _setting(params):
    return ", ".join(f"{k}={v!r}" for k, v in params.items())


def part(name, piece=None, **params):
    """Another part of this project, as its latest good build: `case = part("bottom-case")`.

    Exact solids in the project's coordinates, with the part's labels and colors, so
    a printed part is fitted to the part it meets, never to a copy of its numbers:
    `tray = tray - part("bottom-case")`. A part the person has (a reference part:
    measured or imported, never printed) comes back as bought, shown with Hardware;
    a printed one as it prints. `piece` takes one labelled piece of it:
    `part("plate", "stabilizer")`. Its parameters set, as its sliders take them,
    it is that part built at those values, kept as any build: `part("tray",
    width=40)`; write each value out, a number, True or False, a string or a list
    of numbers, as the app reads them from the call to build it. Show linked parts
    in the project's assembly; in a part, use them to fit and leave them out of what
    it shows. Each build follows the linked part's latest version; the version it
    was built against is kept with it.
    """
    import build123d as bd

    about = _about()
    if about is None:
        raise LookupError(f'part("{name}"): this document is no part of a project, so it links no other part')
    missing = about.get("missing") or {}
    if name in missing:
        raise LookupError(f'part("{name}"): {missing[name]}')
    linked = (about.get("parts") or {}).get(name)
    if linked is None:
        if name in (about.get("names") or []):
            raise LookupError(f'part({name!r}): a part is linked by its name written out, part("{name}"): the app reads the parts a program links from its text, to lay their builds beside it')
        names = ", ".join(sorted(about.get("names") or [])) or "none yet"
        raise LookupError(f'part({name!r}): the project has no part of that name; its parts are {names}')
    # The build it reads: its own, or the one at the setting the call gives, which marks what it marks bought there.
    build = {"file": os.path.join("parts", f"{name}.vxpart"), "bought": linked.get("bought")}
    if params:
        build = next((s for s in linked.get("settings") or [] if set(s.get("params") or {}) == set(params) and all(_same(s["params"][k], v) for k, v in params.items())), None)
        if build is None:
            raise LookupError(f'part("{name}", {_setting(params)}): the app builds a part at other values where the call writes each out, a number, True or False, a string or a list of numbers: part("{name}", width=40)')
        if build.get("error"):
            raise LookupError(f'part("{name}", {_setting(params)}): {build["error"]}')
    part_path = os.path.join(FOLDER, build["file"])
    if part_path.endswith(".vxpart"):
        import sys

        opc = sys.modules.get("_cad_runner.opcache")
        if opc is None:
            import opcache as opc
        shape = opc.read_vxpart(part_path)
    else:
        shape = bd.import_step(part_path)
    # Its pieces are found and marked by their own labels before the whole is named for the part: a part of one solid has no other.
    if linked.get("role") != "reference":
        bought = set(build.get("bought") or [])
        for leaf in _leaves(shape):
            if getattr(leaf, "label", "") in bought and getattr(leaf, "bought", None) is None:
                leaf.bought = True
    found = shape if piece is None else _labelled(shape, piece)
    if found is None:
        labels = sorted({label for label in (getattr(n, "label", "") for n in _leaves(shape)) if label})
        raise LookupError(f'part("{name}", "{piece}"): {name} has no piece labelled {piece}; its pieces are {", ".join(labels) or "unlabelled"}')
    if piece is None:
        shape.label = name
    if linked.get("role") == "reference":
        found.bought = True
    return found

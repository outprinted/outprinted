# Assembly tree traversal, STEP assembly prep, snaps_over validation, motion directives, and pose/motion evaluation.
import json
import math
import traceback

import build123d as bd
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.TopLoc import TopLoc_Location

POSITIONS = 24
MOST = 96
IDENTITY = (1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0)


def nodes(node):
    yield node
    for kid in getattr(node, "children", ()):
        yield from nodes(kid)


def leaves(node):
    kids = list(getattr(node, "children", ()))
    if not kids:
        yield node
    for kid in kids:
        yield from leaves(kid)


def pieces(node, root, path=()):
    kids = list(getattr(node, "children", ()))
    if not kids:
        yield "/".join(p for p in (*path, node.label) if p) or "part", node
    for kid in kids:
        yield from pieces(kid, root, (*path, node.label) if node is not root else ())


def mark_of(node, name):
    """What the program says of a part by the attribute `name`: its own, or that of the nearest group round it that has one."""
    while node is not None:
        found = getattr(node, name, None)
        if found is not None:
            return found
        node = getattr(node, "parent", None)
    return None


def path_of(node, root):
    labels = []
    while node is not None and node is not root:
        labels.append(node.label)
        node = getattr(node, "parent", None)
    return "/".join(p for p in reversed(labels or [root.label]) if p) or "part"


def one_piece_of(leaf, root):
    node = leaf
    while node is not None:
        if getattr(node, "one_piece", False) is True:
            return node
        if node is root:
            return None
        node = getattr(node, "parent", None)
    return None


def print_in_place_of(leaf, root):
    found = None
    node = leaf
    while node is not None:
        if getattr(node, "print_in_place", False) is True:
            found = node
        if node is root:
            return found
        node = getattr(node, "parent", None)
    return found


def pieces_in_subtree(node):
    return [leaf for leaf in leaves(node) if leaf.solids()]


_CELLS = [(r, c) for r in (1, 2, 3) for c in (1, 2, 3, 4)]


def matrix(raw_loc):
    """A TopLoc_Location's move as a 3x4 matrix, row by row, its last column the move."""
    t = raw_loc.Transformation()
    return tuple([t.Value(r, c) for r, c in _CELLS])


def is_finite_matrix(m):
    return all(math.isfinite(x) for x in m)


def short_num(v):
    return f"{v:g}"


def farthest(a, b):
    return max(
        abs(a[0] - b[0]),
        abs(a[1] - b[1]),
        abs(a[2] - b[2]),
        abs(a[3] - b[3]),
        abs(a[4] - b[4]),
        abs(a[5] - b[5]),
        abs(a[6] - b[6]),
        abs(a[7] - b[7]),
        abs(a[8] - b[8]),
        abs(a[9] - b[9]),
        abs(a[10] - b[10]),
        abs(a[11] - b[11]),
    )


def compose(a, b):
    a0, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11 = a
    b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11 = b
    return (
        a0 * b0 + a1 * b4 + a2 * b8,
        a0 * b1 + a1 * b5 + a2 * b9,
        a0 * b2 + a1 * b6 + a2 * b10,
        a0 * b3 + a1 * b7 + a2 * b11 + a3,
        a4 * b0 + a5 * b4 + a6 * b8,
        a4 * b1 + a5 * b5 + a6 * b9,
        a4 * b2 + a5 * b6 + a6 * b10,
        a4 * b3 + a5 * b7 + a6 * b11 + a7,
        a8 * b0 + a9 * b4 + a10 * b8,
        a8 * b1 + a9 * b5 + a10 * b9,
        a8 * b2 + a9 * b6 + a10 * b10,
        a8 * b3 + a9 * b7 + a10 * b11 + a11,
    )


def same(a, b):
    return farthest(a, b) <= 1e-6 * (1.0 + max(abs(x) for x in a))


def commute(a, b):
    return same(compose(a, b), compose(b, a))


def turned(a, b):
    trace = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[4] * b[4] + a[5] * b[5] + a[6] * b[6] + a[8] * b[8] + a[9] * b[9] + a[10] * b[10]
    return math.degrees(math.acos(max(-1.0, min(1.0, (trace - 1.0) * 0.5))))


def ordinal(n):
    return f"{n}{'th' if 10 <= n % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def own_copy(s):
    """Distinct TShape preserving location and orientation so STEP writes separate products."""
    was = s.wrapped
    cp = BRepBuilderAPI_Copy(was.Located(TopLoc_Location())).Shape()
    cp.Location(was.Location())
    cp.Orientation(was.Orientation())
    out_s = bd.Shape(cp)
    out_s.label = s.label
    out_s.color = s.color
    return out_s


def regroup(group, kids):
    at = group.location
    group.children = kids
    group.location = at


def as_it_stands(node):
    for nd in reversed(list(nodes(node))):
        kids = list(getattr(nd, "children", ()))
        if kids:
            regroup(nd, kids)


def written_assembly(root_node):
    """Build a fresh export tree with unique TShapes and per-solid colors for multi-solid colored leaves."""
    used = set()

    def unique(s):
        if s.wrapped is not None:
            key = hash(s.wrapped.TShape())
            if key in used:
                return own_copy(s)
            used.add(key)
        return s

    undo = []
    for leaf in list(leaves(root_node)):
        solids = leaf.solids()
        color = mark_of(leaf, "color")
        if len(solids) >= 2 and color is not None:
            parts = []
            for solid in solids:
                part = unique(solid)
                part.label, part.color = "", color
                parts.append(part)
            group = bd.Compound(children=parts, label=leaf.label)
            if leaf is root_node:
                root_node = group
                continue
            parent, kids = leaf.parent, list(leaf.parent.children)
            regroup(parent, [group if kid is leaf else kid for kid in kids])
            undo.append((parent, kids))
        else:
            copied = unique(leaf)
            if copied is not leaf:
                if leaf is root_node:
                    root_node = copied
                elif leaf.parent is not None:
                    parent, kids = leaf.parent, list(leaf.parent.children)
                    regroup(parent, [copied if kid is leaf else kid for kid in kids])
                    undo.append((parent, kids))
    return root_node, lambda: [regroup(parent, kids) for parent, kids in reversed(undo)]


def validate_snaps_over(root, snaps_lines, say_error_and_exit):
    """Validate snaps_over declarations (string or iterable of label strings) against build labels and return (mine_ids, over_ids) leaf pairs."""
    snaps_leaf_pairs = []
    all_tree_nodes = list(nodes(root))
    for node in all_tree_nodes:
        target_label = getattr(node, "snaps_over", None)
        if target_label is None:
            continue
        targets = list(target_label) if isinstance(target_label, (list, tuple, set)) else [target_label]
        mine = pieces_in_subtree(node)
        mine_ids = {id(x) for x in mine}
        for raw_target in targets:
            name = str(raw_target)
            at_file, at_line = snaps_lines.get(name, (None, None))
            over = []
            if name:
                for other in all_tree_nodes:
                    if getattr(other, "label", "") == name:
                        over.extend(pieces_in_subtree(other))
            if not over:
                labels = []
                for leaf in pieces_in_subtree(root):
                    lbl = getattr(leaf, "label", "")
                    if lbl and lbl not in labels:
                        labels.append(lbl)
                listed = ", ".join(labels)
                say_error_and_exit(
                    f'"{name}" is no piece of the build: a piece snaps over another named by its label' + (f", one of {listed}" if listed else ""),
                    at_file,
                    at_line,
                )
            if any(id(x) in mine_ids for x in over):
                say_error_and_exit(f'"{name}" is the piece itself: a piece snaps over another, named by its label', at_file, at_line)
            snaps_leaf_pairs.append((mine_ids, {id(x) for x in over}))
    return snaps_leaf_pairs


def parse_motion_directives(main_text):
    """Parse comment directives (`# motions at: {...}`, `# motions in steps: {...}`) from main.py."""
    motions_at = {}
    motions_in_steps = {}
    for line in main_text.splitlines():
        stripped = line.strip()
        if stripped.startswith("# motions at:"):
            try:
                motions_at.update(json.loads(stripped[len("# motions at:") :].strip()))
            except Exception:
                pass
        elif stripped.startswith("# motions in steps:"):
            try:
                motions_in_steps.update(json.loads(stripped[len("# motions in steps:") :].strip()))
            except Exception:
                pass
    return motions_at, motions_in_steps


def parse_guide_directive(main_text):
    """What an assembly guide is to draw, from the comment directive its run ends in (`# guide draws: {...}`; guide_svg.py `draw`)."""
    said = [line for line in main_text.splitlines() if line.startswith("# guide draws:")]
    return json.loads(said[-1][len("# guide draws:") :])


def apply_motions_at(root, built, all_motions, motions_at, scope, main_rel, say_error_and_exit, failed):
    """Pose the assembly at `# motions at: {...}` before exporting STEP and VXOB; the move each leaf it moves makes, by the leaf's id."""
    moves = {}
    if not motions_at:
        return moves
    try:
        every = list(nodes(root))

        def back_to_built():
            for nd in every:
                if id(nd) in built:
                    nd.location = built[id(nd)]

        back_to_built()
        leaf_pairs = list(pieces(root, root))
        start = {id(n): n.global_location for _, n in leaf_pairs}
        for motion in all_motions:
            if motion["name"] not in motions_at:
                continue
            val = motions_at[motion["name"]]
            fn = scope[motion["name"]]
            fn(val)
            for pname, n in leaf_pairs:
                m = n.global_location * start[id(n)].inverse()
                if not is_finite_matrix(matrix(m.wrapped)):
                    say_error_and_exit(
                        f"{motion['name']}({short_num(val)}) puts {pname} at a place that is not a number, as a square root of a negative, an acos past 1 or a division by zero makes one",
                        main_rel,
                        motion["line"],
                    )
                moves[id(n)] = moves[id(n)] * m if id(n) in moves else m
            try:
                fn(0)
            except BaseException:
                pass
            back_to_built()
        for _, n in leaf_pairs:
            if id(n) in moves:
                over = n.global_location * n.location.inverse()
                n.location = over.inverse() * moves[id(n)] * start[id(n)]
    except BaseException as e:
        failed(e)
    return moves


def evaluate_poses(
    root,
    built,
    scope,
    main_rel,
    all_motions,
    unplayed_motions,
    has_params,
    motions_in_steps,
    solids_at,
    held_of,
    bought_as,
    in_project,
    rel,
    say_warning,
    moment,
):
    """Evaluate exploded/printed poses and motion sweeps, warning of a piece one tears apart and of two motions whose order matters."""
    for u in unplayed_motions:
        if u.get("takes"):
            say_warning(f"{u['name']} has a range but takes more or fewer than one parameter, so it is not played: a motion takes one value, `def {u['name']}(value):`", main_rel, u["line"])
        else:
            say_warning(f"{u['name']}'s range [{u['bracket']}] is not of numbers, so it is not played: write its ends as numbers, `# [0:6.2832]`", main_rel, u["line"])

    poses = [name for name in ("exploded", "printed") if callable(scope.get(name))]
    motions = [m for m in all_motions if callable(scope.get(m["name"]))]
    kept = {}
    if not (poses or motions):
        return kept

    placed = [(node, built.get(id(node), node.location)) for node in nodes(root)]
    for node, loc in placed:
        node.location = loc
    at_rest = list(pieces(root, root))
    P = len(at_rest)
    leaf_index = {id(node): k for k, (_, node) in enumerate(at_rest)}
    base_parent_loc = root.parent.global_location.wrapped if root.parent is not None else TopLoc_Location()

    def fast_leaf_globals():
        out_g = [None] * P
        stack = [(root, base_parent_loc)]
        while stack:
            nd, p_loc = stack.pop()
            w = getattr(nd, "wrapped", None)
            n_loc = w.Location() if w is not None else nd.location.wrapped
            g_loc = n_loc if p_loc.IsIdentity() else p_loc.Multiplied(n_loc)
            kids = getattr(nd, "children", ())
            if not kids:
                idx = leaf_index.get(id(nd))
                if idx is not None:
                    out_g[idx] = g_loc
            else:
                for kid in kids:
                    stack.append((kid, g_loc))
        return out_g

    rest_raw = fast_leaf_globals()
    rest_inv = [g.Inverted() for g in rest_raw]
    # How each piece is bought: True, "after" the print, or None for a printed one.
    solids_of, first, leaf_bought = [], 0, []
    for _, node in at_rest:
        n_sol = len(solids_at[id(node)])
        solids_of.append([held_of[k] for k in range(first, first + n_sol)])
        leaf_bought.append(bought_as[first] if n_sol > 0 else None)
        first += n_sol

    def named(k):
        name = at_rest[k][0]
        alike = [j for j, (other, _) in enumerate(at_rest) if other == name]
        return name if len(alike) == 1 else f"the {ordinal(alike.index(k) + 1)} of the {len(alike)} pieces named {name}"

    def restore():
        for node, loc in placed:
            w = getattr(node, "wrapped", None)
            if w is None or not w.Location().IsEqual(loc.wrapped):
                node.location = loc

    def rested(fns):
        for fn in fns:
            try:
                fn(0)
            except BaseException:
                pass
        restore()

    def raised_at(e, at_line):
        frames = [f for f in traceback.extract_tb(e.__traceback__) if in_project(f.filename)]
        if frames:
            return rel(frames[-1].filename), frames[-1].lineno
        return (main_rel if at_line else None), at_line

    def posed(name, arg=None, at_line=None, unplayed_msg=None):
        called = f"{name}({short_num(arg) if arg is not None else ''})"
        if unplayed_msg is None:
            unplayed_msg = "its positions from there on are not played" if arg is not None else "the pieces stay where they are at rest for it"
        try:
            if arg is None:
                scope[name]()
            else:
                scope[name](arg)
            cur_g = fast_leaf_globals()
            moved = []
            for k in range(P):
                gk = cur_g[k]
                if gk.IsEqual(rest_raw[k]):
                    continue
                m = matrix(gk.Multiplied(rest_inv[k]))
                if not is_finite_matrix(m):
                    say_warning(
                        f"{called} puts {named(k)} at a place that is not a number, as a square root of a negative, an acos past 1 or a division by zero makes one; {unplayed_msg}",
                        main_rel if at_line else None,
                        at_line,
                    )
                    return None
                if farthest(m, IDENTITY) > 1e-9:
                    moved.append((k, m))
            return moved
        except BaseException as e:
            say_warning(f"{called} raised {type(e).__name__}: {e}; {unplayed_msg}", *raised_at(e, at_line))
            return None
        finally:
            restore()

    def by_solid(moved):
        return {str(s): [float(x) for x in m] for k, m in moved for s in solids_of[k]}

    said_torn = set()

    def torn(pose, position_dicts):
        first_in = {}
        for k in range(P):
            grp = None if leaf_bought[k] else one_piece_of(at_rest[k][1], root)
            if grp is None:
                continue
            gid = id(grp)
            if gid not in first_in:
                first_in[gid] = (k, grp)
                continue
            f, grp_node = first_in[gid]
            if any(farthest(moved.get(k, IDENTITY), moved.get(f, IDENTITY)) > 1e-6 for moved in position_dicts):
                if (pose, gid) not in said_torn:
                    said_torn.add((pose, gid))
                    say_warning(
                        f"{pose} moves {named(f)} and {named(k)} apart, which print as one piece ({path_of(grp_node, root)} is marked one_piece): move their group instead, so every pose moves them as one"
                    )

    if "exploded" in poses:
        apart = posed("exploded")
        if apart is not None:
            kept["exploded"] = by_solid(apart)

    if "printed" in poses:
        laid = posed("printed")
        if laid is not None:
            kept["printed"] = by_solid(laid)
            torn("printed()", [dict(laid)])

    # The poses above are from where the pieces are built, and at a moment they are exported where it has them: what reads a pose over the export has to know how far off that is.
    if moment:
        kept["moment"] = by_solid([(k, m) for k, (_, node) in enumerate(at_rest) if farthest(m := matrix(moment[id(node)].wrapped), IDENTITY) > 1e-9])

    moved_by = {}
    played = {}
    of_steps = {}
    for motion in motions:
        mname = motion["name"]
        mline = motion["line"]
        mfrom, mto = motion["from"], motion["to"]
        fn = scope[mname]
        if not math.isfinite(mto - mfrom):
            say_warning(f"{mname}'s range [{short_num(mfrom)}:{short_num(mto)}] is past what a number holds: write its ends, and the length between them, as numbers under 1e308; it is not played", main_rel, mline)
            continue
        if mfrom > mto:
            say_warning(f"{mname}'s range [{short_num(mfrom)}:{short_num(mto)}] runs backwards: write it from the smaller end to the larger; it is not played", main_rel, mline)
            continue
        if mfrom == mto:
            say_warning(f"{mname}'s range [{short_num(mfrom)}:{short_num(mto)}] has no length, its two ends the same: write the ends it moves between, the smaller first; it is not played", main_rel, mline)
            continue
        if not (mfrom <= 0 <= mto):
            say_warning(f"{mname}'s range [{short_num(mfrom)}:{short_num(mto)}] leaves out 0, where the part is built; it is not played", main_rel, mline)
            continue
        rest_moved = posed(mname, 0.0, mline, "it is not played")
        if rest_moved is None:
            continue
        if rest_moved:
            say_warning(f"{mname}(0) moves {', '.join(named(k) for k, _ in rest_moved)}: at 0 a motion leaves every piece where it is built; it is not played", main_rel, mline)
            continue

        def sample_positions(shares):
            got = []
            for s in shares:
                res = posed(mname, mfrom + (mto - mfrom) * s, mline)
                if res is None:
                    break
                got.append(dict(res))
            return got

        asked_n = motions_in_steps.get(mname)
        n = int(asked_n) if asked_n is not None else POSITIONS
        got = sample_positions([k / n for k in range(n + 1)])
        while asked_n is None and len(got) > 1:
            halves = sample_positions([(k + 0.5) / n for k in range(len(got) - 1)])
            far = sorted(
                {
                    p
                    for a, half, b in zip(got, halves, got[1:])
                    for p in (set(a) | set(half) | set(b))
                    if turned(a.get(p, IDENTITY), half.get(p, IDENTITY)) + turned(half.get(p, IDENTITY), b.get(p, IDENTITY)) > 90
                }
            )
            if not far:
                break
            if n >= MOST:
                it = "it" if len(far) == 1 else "them"
                say_warning(
                    f"{mname} turns {', '.join(named(k) for k in far)} more than a quarter turn between two of its {n + 1} positions, so Play may turn {it} the wrong way between them: turn {it} fewer times across the range",
                    main_rel,
                    mline,
                )
                break
            got = [x for pair in zip(got, halves) for x in pair] + got[len(halves) :][:1]
            n *= 2
        rested([fn])
        if len(got) < 2:
            continue
        if not any(got):
            if not has_params:
                say_warning(f"{mname} moves no piece anywhere in its range; it is not played", main_rel, mline)
            else:
                kept.setdefault("still", []).append({"name": mname, "line": mline})
            continue
        ends = set(got[0]) | set(got[-1])
        loops = len(got) == n + 1 and all(farthest(got[0].get(p, IDENTITY), got[-1].get(p, IDENTITY)) < 1e-4 for p in ends)
        of_steps[mname] = n
        played[mname] = got
        torn(mname, got)
        at_positions = [by_solid(m.items()) for m in got] + [None] * (n + 1 - len(got))
        kept.setdefault("motions", []).append(
            {"name": mname, "from": mfrom, "to": mto, "about": motion["about"], "loops": loops, "positions": at_positions}
        )
        for moved in got:
            for k in moved:
                moved_by.setdefault(k, [])
                if mname not in moved_by[k]:
                    moved_by[k].append(mname)

    by_name = {m["name"]: m for m in motions}

    def val_at(name, i):
        m = by_name[name]
        return m["from"] + (m["to"] - m["from"]) * i / of_steps[name]

    together_cache = {}
    said_together = set()

    def together_all(a, x, b, y):
        ck = (a, x, b, y)
        if ck in together_cache:
            return together_cache[ck]
        va, vb = val_at(a, x), val_at(b, y)
        try:
            scope[a](va)
            scope[b](vb)
            cur_g = fast_leaf_globals()
            res = [IDENTITY if cur_g[idx].IsEqual(rest_raw[idx]) else matrix(cur_g[idx].Multiplied(rest_inv[idx])) for idx in range(P)]
        except BaseException as e:
            # Each played alone at its value (posed), so what raises is the two together: said as posed says one, not as an order.
            if (a, b) not in said_together:
                said_together.add((a, b))
                say_warning(
                    f"{a}({short_num(va)}) and then {b}({short_num(vb)}) raised {type(e).__name__}: {e}; whether their order matters is not checked",
                    *raised_at(e, by_name[a]["line"]),
                )
            res = None
        finally:
            rested([scope[a], scope[b]])
        together_cache[ck] = res
        return res

    apart_cache = {}
    for k, by in moved_by.items():
        for j, first_m in enumerate(by):
            for then_m in by[j + 1 :]:
                ma = tuple(m.get(k, IDENTITY) for m in played[first_m])
                mb = tuple(m.get(k, IDENTITY) for m in played[then_m])
                tkey = (first_m, then_m, ma, mb)
                sampled = apart_cache.get(tkey)
                if sampled is None:
                    apart_pairs = [(x, y) for x in range(len(ma)) for y in range(len(mb)) if not commute(ma[x], mb[y])]
                    stride = max(1, len(apart_pairs) // 8)
                    sampled = apart_pairs[::stride]
                    apart_cache[tkey] = sampled
                depends = False
                for x, y in sampled:
                    got_all = together_all(first_m, x, then_m, y)
                    if got_all is None:
                        break
                    if not same(compose(ma[x], mb[y]), got_all[k]):
                        depends = True
                        break
                if depends:
                    say_warning(
                        f"{named(k)} is moved by {first_m} and {then_m}, and where it goes depends on their order: motions combine in the order main.py defines them, the first outermost, so {then_m} moves it as if {first_m} stood at rest"
                    )

    return kept

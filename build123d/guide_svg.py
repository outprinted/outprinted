# Progressive HLR assembly guide renderer: draws per-step vector SVGs
# (prior fitted solids in grey, newly added parts in black pulled along their
# insertion axis, dashed landing trajectories, and lettered callout balloons)
# plus per-part isometric thumbnails directly from OpenCascade B-Rep solids.
# What the steps are is worked out in one place, src/cad/making/steps.ts.
import math
from html import escape

from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepLib import BRepLib
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
from OCP.HLRAlgo import HLRAlgo_Projector
from OCP.HLRBRep import HLRBRep_Algo, HLRBRep_HLRToShape
from OCP.TopAbs import TopAbs_EDGE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

from _cad_runner import blueprint


_VIEWS = {
    "iso": ((1.0, -1.0, 0.85), (1.0, 1.0, 0.0)),
    "below": ((1.0, -1.0, -0.85), (1.0, 1.0, 0.0)),
}


def _norm(v):
    m = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    return (v[0] / m, v[1] / m, v[2] / m) if m > 1e-9 else (0.0, 0.0, 1.0)


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _camera_basis(view_name):
    z_raw, x_raw = _VIEWS.get(view_name, _VIEWS["iso"])
    zdir = _norm(z_raw)
    # Match gp_Ax2's local projection plane by orthogonalizing xdir against zdir.
    dot_xz = _dot(x_raw, zdir)
    x_orth = (x_raw[0] - dot_xz * zdir[0], x_raw[1] - dot_xz * zdir[1], x_raw[2] - dot_xz * zdir[2])
    xdir = _norm(x_orth)
    ydir = _norm(_cross(zdir, xdir))
    return zdir, xdir, ydir


def _project_pt(pt, xdir, ydir):
    return (_dot(pt, xdir), _dot(pt, ydir))


def _bbox_of(shapes):
    box = Bnd_Box()
    for sh in shapes:
        BRepBndLib.Add_s(sh, box)
    if box.IsVoid():
        return (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    lo = box.CornerMin()
    hi = box.CornerMax()
    return (lo.X(), lo.Y(), lo.Z(), hi.X(), hi.Y(), hi.Z())


def _center_of(shapes):
    x0, y0, z0, x1, y1, z1 = _bbox_of(shapes)
    return ((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5)


def _translate_shape(shape, vec):
    if abs(vec[0]) < 1e-6 and abs(vec[1]) < 1e-6 and abs(vec[2]) < 1e-6:
        return shape
    trsf = gp_Trsf()
    trsf.SetTranslation(gp_Vec(vec[0], vec[1], vec[2]))
    return BRepBuilderAPI_Transform(shape, trsf, True).Shape()


def _edges_to_svg(edges, to_svg, scale, *, stroke, width, dash=None):
    parts = []
    extra = f' stroke-dasharray="{dash}"' if dash else ""
    for edge in edges:
        item = blueprint._edge_svg(edge, to_svg, scale)
        if item is None:
            continue
        kind, payload = item
        if kind == "circle":
            cx, cy, r = payload
            parts.append(f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r:.2f}" fill="none" stroke="{stroke}" stroke-width="{width}"{extra}/>')
        else:
            parts.append(f'<path d="{payload}" fill="none" stroke="{stroke}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"{extra}/>')
    return "".join(parts)


def _edge_bounds_2d(edges):
    from OCP.BRepAdaptor import BRepAdaptor_Curve

    xs, ys = [], []
    for edge in edges:
        c = BRepAdaptor_Curve(edge)
        t0, t1 = c.FirstParameter(), c.LastParameter()
        if not (math.isfinite(t0) and math.isfinite(t1)):
            continue
        for i in range(9):
            p = c.Value(t0 + (t1 - t0) * i / 8.0)
            xs.append(p.X())
            ys.append(p.Y())
    if not xs:
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def _visible_edges_of(h2s, shape):
    edges = []
    for comp in (h2s.VCompound(shape), h2s.OutLineVCompound(shape)):
        if comp is None or comp.IsNull():
            continue
        BRepLib.BuildCurves3d_s(comp)
        exp = TopExp_Explorer(comp, TopAbs_EDGE)
        while exp.More():
            edges.append(TopoDS.Edge(exp.Current()))
            exp.Next()
    return edges


def _project_scene_hlr(prior_shapes, new_shapes, zdir, xdir):
    """Run one HLR pass across every shape in the step so foreground parts occlude background ones."""
    hlr = HLRBRep_Algo()
    for sh in prior_shapes:
        hlr.Add(sh)
    for sh in new_shapes:
        hlr.Add(sh)
    ax = gp_Ax2(gp_Pnt(0.0, 0.0, 0.0), gp_Dir(*zdir), gp_Dir(*xdir))
    hlr.Projector(HLRAlgo_Projector(ax))
    hlr.Update()
    hlr.Hide()
    h2s = HLRBRep_HLRToShape(hlr)

    prior_vis = []
    for sh in prior_shapes:
        prior_vis.extend(_visible_edges_of(h2s, sh))
    new_vis = []
    for sh in new_shapes:
        new_vis.extend(_visible_edges_of(h2s, sh))
    return prior_vis, new_vis


def _render_item_svg(shapes, label, size=116):
    zdir, xdir, _ = _camera_basis("iso")
    _, vis_all = _project_scene_hlr([], shapes, zdir, xdir)
    bounds = _edge_bounds_2d(vis_all)
    aria = escape(label, quote=True)
    if bounds is None:
        return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" role="img" aria-label="{aria}"></svg>'
    min_x, min_y, max_x, max_y = bounds
    span_x = max(max_x - min_x, 1e-3)
    span_y = max(max_y - min_y, 1e-3)
    pad = 12.0
    scale = min((size - 2 * pad) / span_x, (size - 2 * pad) / span_y)
    ox = (size - span_x * scale) * 0.5 - min_x * scale
    oy = (size + span_y * scale) * 0.5 + min_y * scale
    to_svg = lambda x, y: (ox + x * scale, oy - y * scale)
    drawn = _edges_to_svg(vis_all, to_svg, scale, stroke="#111827", width="1.35")
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" role="img" aria-label="{aria}">{drawn}</svg>'


def _render_step_svg(step_num, prior_shapes, new_entries, view_name="iso", width=680, height=500):
    zdir, xdir, ydir = _camera_basis(view_name)

    moved_new = []
    trails_2d = []
    balloon_anchors = {}
    for entry in new_entries:
        moved = [_translate_shape(sh, entry["pull"]) for sh in entry["shapes"]]
        moved_new.extend(moved)
        seat_c = _center_of(entry["shapes"])
        pulled_c = (seat_c[0] + entry["pull"][0], seat_c[1] + entry["pull"][1], seat_c[2] + entry["pull"][2])
        p_seat = _project_pt(seat_c, xdir, ydir)
        p_pull = _project_pt(pulled_c, xdir, ydir)
        if math.hypot(p_pull[0] - p_seat[0], p_pull[1] - p_seat[1]) > 0.5:
            trails_2d.append((p_seat, p_pull))
        letter = entry["letter"]
        prev = balloon_anchors.get(letter)
        if prev is None or p_pull[1] > prev[1]:
            balloon_anchors[letter] = p_pull

    prior_vis, new_vis = _project_scene_hlr(prior_shapes, moved_new, zdir, xdir)
    bounds = _edge_bounds_2d(prior_vis + new_vis)
    if bounds is None:
        return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img" aria-label="Assembly step {step_num}"></svg>'
    min_x, min_y, max_x, max_y = bounds
    for p_seat, p_pull in trails_2d:
        min_x = min(min_x, p_seat[0], p_pull[0])
        max_x = max(max_x, p_seat[0], p_pull[0])
        min_y = min(min_y, p_seat[1], p_pull[1])
        max_y = max(max_y, p_seat[1], p_pull[1])

    pad_x = 84.0
    pad_y = 56.0
    span_x = max(max_x - min_x, 1e-3)
    span_y = max(max_y - min_y, 1e-3)
    scale = min((width - 2 * pad_x) / span_x, (height - 2 * pad_y) / span_y)
    ox = (width - span_x * scale) * 0.5 - min_x * scale
    oy = (height + span_y * scale) * 0.5 + min_y * scale
    to_svg = lambda x, y: (ox + x * scale, oy - y * scale)

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img" aria-label="Assembly step {step_num}">',
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>',
        f'<text x="26" y="54" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="38" font-weight="700" fill="#111827">{step_num}</text>',
    ]

    if prior_vis:
        parts.append('<g class="prior-parts">')
        parts.append(_edges_to_svg(prior_vis, to_svg, scale, stroke="#b4b9c2", width="0.95"))
        parts.append("</g>")

    if trails_2d:
        parts.append('<g class="trails">')
        for p_seat, p_pull in trails_2d:
            sx, sy = to_svg(p_seat[0], p_seat[1])
            px, py = to_svg(p_pull[0], p_pull[1])
            parts.append(f'<line x1="{px:.1f}" y1="{py:.1f}" x2="{sx:.1f}" y2="{sy:.1f}" stroke="#4b5563" stroke-width="1.25" stroke-dasharray="5 4"/>')
            parts.append(f'<circle cx="{sx:.1f}" cy="{sy:.1f}" r="2.6" fill="#4b5563"/>')
        parts.append("</g>")

    if new_vis:
        parts.append('<g class="new-parts">')
        parts.append(_edges_to_svg(new_vis, to_svg, scale, stroke="#111827", width="1.55"))
        parts.append("</g>")

    # Place lettered callouts along the nearest side margin and nudge vertically to avoid overlap.
    placed = []
    mid_x = width * 0.5
    sorted_anchors = sorted(balloon_anchors.items(), key=lambda kv: to_svg(kv[1][0], kv[1][1])[1])
    for letter, anchor in sorted_anchors:
        ax, ay = to_svg(anchor[0], anchor[1])
        side = -1 if ax < mid_x else 1
        bx = max(48.0, ax - 54.0) if side < 0 else min(width - 48.0, ax + 54.0)
        by = max(46.0, min(height - 36.0, ay - 22.0))
        for prev_x, prev_y in placed:
            if abs(bx - prev_x) < 38.0 and abs(by - prev_y) < 36.0:
                by = min(height - 34.0, prev_y + 38.0)
        placed.append((bx, by))
        parts.append(f'<line x1="{ax:.1f}" y1="{ay:.1f}" x2="{bx:.1f}" y2="{by:.1f}" stroke="#374151" stroke-width="1.05"/>')
        parts.append(f'<circle cx="{ax:.1f}" cy="{ay:.1f}" r="2.2" fill="#111827"/>')
        parts.append(f'<circle cx="{bx:.1f}" cy="{by:.1f}" r="14.5" fill="#ffffff" stroke="#111827" stroke-width="1.5"/>')
        parts.append(
            f'<text x="{bx:.1f}" y="{by + 4.8:.1f}" text-anchor="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13.5" font-weight="700" fill="#111827">{escape(letter, quote=True)}</text>',
        )

    parts.append("</svg>")
    return "".join(parts)


def draw(plan, shapes_at):
    """
    The pictures of an assembly guide: `{"items": [svg], "steps": [svg]}`, one of each item of the kit and one of each step, in the order `plan` lists them.
    `plan` is what src/cad/making works out (print/assembly/guide.ts): every item's `solids`, and for every step what is there already (`prior`), what goes in (`parts`, each with its `letter`, its `solids` and how far it is pulled back, `pull`), and whether it is seen from `below`.
    `shapes_at` gives the shapes of some solids by their places in the build, where they stand in the assembly.
    """
    return {
        "items": [_render_item_svg(shapes_at(item["solids"]), item["name"]) for item in plan["items"]],
        "steps": [
            _render_step_svg(
                number,
                shapes_at(step["prior"]),
                [{"letter": part["letter"], "shapes": shapes_at(part["solids"]), "pull": tuple(part["pull"])} for part in step["parts"]],
                view_name="below" if step["below"] else "iso",
            )
            for number, step in enumerate(plan["steps"], start=1)
        ],
    }

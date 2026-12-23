# Exact B-Rep 2D dimensioned orthographic blueprint exporter (ISO third-angle SVG).
# Uses OpenCascade HLRBRep_Algo for true visible/hidden curve projection and
# extracts exact analytic circular/cylindrical hole & boss diameters (Ø).
import math
from xml.sax.saxutils import escape


def _fmt_mm(val):
    if abs(val) < 1e-4:
        return "0"
    r = round(val, 2)
    if abs(r - round(r)) < 1e-3:
        return f"{round(r):.1f}" if abs(r) < 1000 else f"{int(round(r))}"
    s = f"{r:.2f}".rstrip("0").rstrip(".")
    return s


def _fmt_scale(px_per_mm):
    # Convert SVG px/mm (at ~3.78 px/mm = 96 dpi) into a human drafting ratio.
    ratio = px_per_mm / 3.7795
    if ratio >= 1.0:
        r = round(ratio, 1)
        return f"{r:g}:1"
    inv = round(1.0 / max(ratio, 1e-6), 1)
    return f"1:{inv:g}"


def _edge_svg(edge, to_svg, scale):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GCPnts import GCPnts_QuasiUniformDeflection
    from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Line

    c = BRepAdaptor_Curve(edge)
    t0, t1 = c.FirstParameter(), c.LastParameter()
    if not (math.isfinite(t0) and math.isfinite(t1)) or abs(t1 - t0) < 1e-9:
        return None
    ctype = c.GetType()
    if ctype == GeomAbs_Line:
        p0, p1 = c.Value(t0), c.Value(t1)
        x0, y0 = to_svg(p0.X(), p0.Y())
        x1, y1 = to_svg(p1.X(), p1.Y())
        if math.hypot(x1 - x0, y1 - y0) < 0.25:
            return None
        return ("path", f"M{x0:.2f},{y0:.2f}L{x1:.2f},{y1:.2f}")
    if ctype == GeomAbs_Circle and abs(t1 - t0) >= 2.0 * math.pi - 1e-3:
        circ = c.Circle()
        cx, cy = to_svg(circ.Location().X(), circ.Location().Y())
        r = circ.Radius() * scale
        if r < 0.3:
            return None
        return ("circle", (cx, cy, r))

    defl = max(0.02, 0.35 / max(scale, 1e-3))
    pts = []
    try:
        algo = GCPnts_QuasiUniformDeflection(c, defl)
        if algo.IsDone() and algo.NbPoints() >= 2:
            n = algo.NbPoints()
            step = max(1, n // 96)
            for i in range(1, n + 1, step):
                p = algo.Value(i)
                pts.append(to_svg(p.X(), p.Y()))
            if (n - 1) % step != 0:
                p = algo.Value(n)
                pts.append(to_svg(p.X(), p.Y()))
    except Exception:
        pts = []
    if len(pts) < 2:
        samples = 24
        pts = [to_svg(p.X(), p.Y()) for p in (c.Value(t0 + (t1 - t0) * i / samples) for i in range(samples + 1))]
    d = f"M{pts[0][0]:.2f},{pts[0][1]:.2f}" + "".join(f"L{x:.2f},{y:.2f}" for x, y in pts[1:])
    return ("path", d)


def _project_hlr(shape, zdir, xdir):
    from OCP.BRepLib import BRepLib
    from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
    from OCP.HLRAlgo import HLRAlgo_Projector
    from OCP.HLRBRep import HLRBRep_Algo, HLRBRep_HLRToShape
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    hlr = HLRBRep_Algo()
    hlr.Add(shape)
    ax = gp_Ax2(gp_Pnt(0.0, 0.0, 0.0), gp_Dir(*zdir), gp_Dir(*xdir))
    hlr.Projector(HLRAlgo_Projector(ax))
    hlr.Update()
    hlr.Hide()
    h2s = HLRBRep_HLRToShape(hlr)

    vis_edges = []
    hid_edges = []
    for comp, bucket in (
        (h2s.VCompound(), vis_edges),
        (h2s.OutLineVCompound(), vis_edges),
        (h2s.HCompound(), hid_edges),
        (h2s.OutLineHCompound(), hid_edges),
    ):
        if comp is None or comp.IsNull():
            continue
        BRepLib.BuildCurves3d_s(comp)
        exp = TopExp_Explorer(comp, TopAbs_EDGE)
        while exp.More():
            bucket.append(TopoDS.Edge(exp.Current()))
            exp.Next()
    return vis_edges, hid_edges


# How a view draws its hidden lines, how its paths of them end, and its visible lines: the isometric's hidden
# lines lighter, as it is drawn to look at rather than measure.
_ORTHO_LINES = ('stroke="#94a3b8" stroke-width="0.75" stroke-dasharray="4 3"', ' stroke-linecap="round"', 'stroke="#0f172a" stroke-width="1.35"')
_ISO_LINES = ('stroke="#cbd5e1" stroke-width="0.65" stroke-dasharray="3 3"', "", 'stroke="#0f172a" stroke-width="1.2"')


def _edges_svg(vis, hid, to_svg, scale, lines):
    """A view's projected edges as SVG, hidden ones under visible ones: each kind's paths in one element, then its circles."""
    hidden, hidden_end, visible = lines
    out = []
    for edges, stroke, path_end in ((hid, hidden, hidden_end), (vis, visible, ' stroke-linecap="round" stroke-linejoin="round"')):
        paths, circles = [], []
        for e in edges:
            el = _edge_svg(e, to_svg, scale)
            if el is not None:
                (circles if el[0] == "circle" else paths).append(el[1])
        if paths:
            out.append(f'<path d="{" ".join(paths)}" fill="none" {stroke}{path_end}/>')
        for cx, cy, r in circles:
            out.append(f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r:.2f}" fill="none" {stroke}/>')
    return "\n".join(out)


def _project_bounds(edges):
    from OCP.BRepAdaptor import BRepAdaptor_Curve

    xs, ys = [], []
    for e in edges:
        c = BRepAdaptor_Curve(e)
        t0, t1 = c.FirstParameter(), c.LastParameter()
        if not (math.isfinite(t0) and math.isfinite(t1)):
            continue
        for k in range(5):
            p = c.Value(t0 + (t1 - t0) * k / 4.0)
            xs.append(p.X())
            ys.append(p.Y())
    if not xs:
        return (0.0, 0.0, 1.0, 1.0)
    return (min(xs), min(ys), max(xs), max(ys))


def _extract_circles(shape):
    """Collect analytic cylinder faces (full Ø holes/bosses vs partial R fillets) and full circular edges."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Cylinder
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS

    found = []
    fexp = TopExp_Explorer(shape, TopAbs_FACE)
    while fexp.More():
        surf = BRepAdaptor_Surface(TopoDS.Face(fexp.Current()), True)
        if surf.GetType() == GeomAbs_Cylinder:
            cyl = surf.Cylinder()
            r = float(cyl.Radius())
            if r >= 0.2:
                loc = cyl.Location()
                d = cyl.Axis().Direction()
                u_span = abs(float(surf.LastUParameter()) - float(surf.FirstUParameter()))
                is_full = u_span >= 1.9 * math.pi
                found.append(((loc.X(), loc.Y(), loc.Z()), (d.X(), d.Y(), d.Z()), r, is_full))
        fexp.Next()

    eexp = TopExp_Explorer(shape, TopAbs_EDGE)
    while eexp.More():
        c = BRepAdaptor_Curve(TopoDS.Edge(eexp.Current()))
        if c.GetType() == GeomAbs_Circle:
            t0, t1 = c.FirstParameter(), c.LastParameter()
            if math.isfinite(t0) and math.isfinite(t1) and abs(t1 - t0) >= 2.0 * math.pi - 0.05:
                circ = c.Circle()
                r = float(circ.Radius())
                if r >= 0.2:
                    loc = circ.Location()
                    d = circ.Axis().Direction()
                    found.append(((loc.X(), loc.Y(), loc.Z()), (d.X(), d.Y(), d.Z()), r, True))
        eexp.Next()
    return found


def _view_circles(circles, normal, proj_uv):
    """Filter analytic cylinders/circles coaxial with `normal`, deduplicate in 2D, and group by (kind, radius)."""
    nx, ny, nz = normal
    dedup = []
    # Prefer full circles over partial arcs when coaxial at the same center & radius.
    for (cx, cy, cz), (ax, ay, az), radius, is_full in sorted(circles, key=lambda item: (not item[3], -item[2])):
        if abs(ax * nx + ay * ny + az * nz) < 0.995:
            continue
        u, v = proj_uv(cx, cy, cz)
        if any(math.hypot(u - eu, v - ev) < 0.15 and abs(radius - er) < 0.04 for eu, ev, er, _ in dedup):
            continue
        dedup.append((u, v, radius, is_full))

    groups = []
    for u, v, radius, is_full in dedup:
        placed = False
        for g in groups:
            if g["full"] == is_full and abs(g["r"] - radius) < 0.03:
                g["pts"].append((u, v))
                placed = True
                break
        if not placed:
            groups.append({"r": radius, "full": is_full, "pts": [(u, v)]})
    # Prioritize full holes/bosses first, then repeated patterns and larger features; cap at 4 per view.
    groups.sort(key=lambda g: (not g["full"], -len(g["pts"]), -g["r"]))
    return dedup, groups[:4]


def _dim_horizontal(x0, x1, y_part, y_dim, label):
    if abs(x1 - x0) < 2.0:
        return ""
    mid = 0.5 * (x0 + x1)
    a = 6.0
    parts = [
        f'<line x1="{x0:.2f}" y1="{y_part + 4:.2f}" x2="{x0:.2f}" y2="{y_dim + 5:.2f}" stroke="#2563eb" stroke-width="0.8"/>',
        f'<line x1="{x1:.2f}" y1="{y_part + 4:.2f}" x2="{x1:.2f}" y2="{y_dim + 5:.2f}" stroke="#2563eb" stroke-width="0.8"/>',
        f'<line x1="{x0:.2f}" y1="{y_dim:.2f}" x2="{x1:.2f}" y2="{y_dim:.2f}" stroke="#2563eb" stroke-width="1.0"/>',
        f'<polygon points="{x0:.2f},{y_dim:.2f} {x0 + a:.2f},{y_dim - 2.4:.2f} {x0 + a:.2f},{y_dim + 2.4:.2f}" fill="#2563eb"/>',
        f'<polygon points="{x1:.2f},{y_dim:.2f} {x1 - a:.2f},{y_dim - 2.4:.2f} {x1 - a:.2f},{y_dim + 2.4:.2f}" fill="#2563eb"/>',
    ]
    w = max(44.0, len(label) * 6.8 + 10.0)
    parts.append(f'<rect x="{mid - w / 2:.2f}" y="{y_dim - 7.5:.2f}" width="{w:.2f}" height="14" fill="#ffffff"/>')
    parts.append(f'<text x="{mid:.2f}" y="{y_dim + 3.5:.2f}" text-anchor="middle" font-size="11" font-weight="600" fill="#1d4ed8">{escape(label)}</text>')
    return "\n".join(parts)


def _dim_vertical(y0, y1, x_part, x_dim, label):
    if abs(y1 - y0) < 2.0:
        return ""
    top, bot = min(y0, y1), max(y0, y1)
    mid = 0.5 * (top + bot)
    a = 6.0
    parts = [
        f'<line x1="{x_part + 4:.2f}" y1="{top:.2f}" x2="{x_dim + 5:.2f}" y2="{top:.2f}" stroke="#2563eb" stroke-width="0.8"/>',
        f'<line x1="{x_part + 4:.2f}" y1="{bot:.2f}" x2="{x_dim + 5:.2f}" y2="{bot:.2f}" stroke="#2563eb" stroke-width="0.8"/>',
        f'<line x1="{x_dim:.2f}" y1="{top:.2f}" x2="{x_dim:.2f}" y2="{bot:.2f}" stroke="#2563eb" stroke-width="1.0"/>',
        f'<polygon points="{x_dim:.2f},{top:.2f} {x_dim - 2.4:.2f},{top + a:.2f} {x_dim + 2.4:.2f},{top + a:.2f}" fill="#2563eb"/>',
        f'<polygon points="{x_dim:.2f},{bot:.2f} {x_dim - 2.4:.2f},{bot - a:.2f} {x_dim + 2.4:.2f},{bot - a:.2f}" fill="#2563eb"/>',
    ]
    w = max(44.0, len(label) * 6.8 + 10.0)
    parts.append(f'<rect x="{x_dim + 6:.2f}" y="{mid - 7.5:.2f}" width="{w:.2f}" height="14" fill="#ffffff"/>')
    parts.append(f'<text x="{x_dim + 9:.2f}" y="{mid + 3.5:.2f}" font-size="11" font-weight="600" fill="#1d4ed8">{escape(label)}</text>')
    return "\n".join(parts)


def _draw_circle_callouts(dedup, groups, to_svg, scale, box_px):
    """Draw + center marks for full circles and up to 4 non-overlapping Ø / R leaders in the view margins."""
    bx0, by0, bx1, by1 = box_px
    svg = []
    seen_centers = []
    for u, v, r, is_full in dedup:
        if not is_full:
            continue
        if any(math.hypot(u - cu, v - cv) < 0.15 for cu, cv in seen_centers):
            continue
        seen_centers.append((u, v))
        cx, cy = to_svg(u, v)
        arm = max(3.5, min(7.0, r * scale * 0.5))
        svg.append(f'<line x1="{cx - arm:.2f}" y1="{cy:.2f}" x2="{cx + arm:.2f}" y2="{cy:.2f}" stroke="#94a3b8" stroke-width="0.7"/>')
        svg.append(f'<line x1="{cx:.2f}" y1="{cy - arm:.2f}" x2="{cx:.2f}" y2="{cy + arm:.2f}" stroke="#94a3b8" stroke-width="0.7"/>')

    # Leader slots placed in top margins below the view heading (away from bottom/right overall dims).
    slots = [
        ("top-right", bx1 - 14.0, by0 + 38.0, "end"),
        ("top-left", bx0 + 14.0, by0 + 40.0, "start"),
        ("top-right-2", bx1 - 14.0, by0 + 60.0, "end"),
        ("top-left-2", bx0 + 14.0, by0 + 62.0, "start"),
    ]
    for idx, g in enumerate(groups[: len(slots)]):
        _, lx, ly, anchor = slots[idx]
        best = min(g["pts"], key=lambda pt: math.hypot(to_svg(pt[0], pt[1])[0] - lx, to_svg(pt[0], pt[1])[1] - ly))
        cx, cy = to_svg(best[0], best[1])
        r_px = g["r"] * scale
        dx, dy = lx - cx, ly - cy
        dist = math.hypot(dx, dy) or 1.0
        px, py = cx + (dx / dist) * r_px, cy + (dy / dist) * r_px
        count = len(g["pts"])
        sym = f"Ø{_fmt_mm(2.0 * g['r'])}" if g["full"] else f"R{_fmt_mm(g['r'])}"
        text = f"{count}× {sym}" if count > 1 else sym
        shelf_w = len(text) * 6.4 + 6.0
        elbow_x = lx - shelf_w if anchor == "end" else lx + shelf_w
        svg.append(f'<polyline points="{px:.2f},{py:.2f} {elbow_x:.2f},{ly:.2f} {lx:.2f},{ly:.2f}" fill="none" stroke="#0f766e" stroke-width="0.9"/>')
        svg.append(f'<circle cx="{px:.2f}" cy="{py:.2f}" r="1.8" fill="#0f766e"/>')
        tx = lx - 2.0 if anchor == "end" else lx + 2.0
        svg.append(f'<text x="{tx:.2f}" y="{ly - 3.0:.2f}" text-anchor="{anchor}" font-size="10.5" font-weight="600" fill="#0f766e">{escape(text)}</text>')
    return "\n".join(svg)


def render_blueprint_svg(shape, volume, *, title="Part", piece_count=1):
    """Generate a 1200×900 3rd-angle dimensioned orthographic + isometric SVG blueprint."""
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib

    bb = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, bb, False, False)
    if bb.IsVoid():
        raise ValueError("empty geometry: nothing to draw in blueprint")
    lo, hi = bb.CornerMin(), bb.CornerMax()
    xmin, ymin, zmin = float(lo.X()), float(lo.Y()), float(lo.Z())
    xmax, ymax, zmax = float(hi.X()), float(hi.Y()), float(hi.Z())
    sx, sy, sz = max(xmax - xmin, 1e-6), max(ymax - ymin, 1e-6), max(zmax - zmin, 1e-6)

    # Four sheet quadrants (3rd-angle alignment: TOP above FRONT, RIGHT beside FRONT).
    top_box = (30.0, 32.0, 580.0, 428.0)     # x0, y0, x1, y1
    front_box = (30.0, 444.0, 580.0, 868.0)
    right_box = (596.0, 444.0, 1170.0, 774.0)
    iso_box = (596.0, 32.0, 1170.0, 428.0)

    # Shared orthographic scale so TOP aligns with FRONT (X) and FRONT aligns with RIGHT (Z).
    pad_l, pad_r, pad_t, pad_b = 58.0, 96.0, 58.0, 52.0
    ortho_scale = min(
        (top_box[2] - top_box[0] - pad_l - pad_r) / sx,
        (top_box[3] - top_box[1] - pad_t - pad_b) / sy,
        (front_box[2] - front_box[0] - pad_l - pad_r) / sx,
        (right_box[3] - right_box[1] - pad_t - pad_b) / sz,
        (right_box[2] - right_box[0] - pad_l - pad_r) / sy,
    )
    ortho_scale = max(ortho_scale, 1e-4)

    # Shared X alignment center for TOP and FRONT; shared Z alignment center for FRONT and RIGHT.
    x_center_px = 0.5 * (top_box[0] + pad_l + top_box[2] - pad_r)
    top_y_center_px = 0.5 * (top_box[1] + pad_t + top_box[3] - pad_b)
    z_center_px = 0.5 * (right_box[1] + pad_t + right_box[3] - pad_b)
    right_y_center_px = 0.5 * (right_box[0] + pad_l + right_box[2] - pad_r)

    xc, yc, zc = 0.5 * (xmin + xmax), 0.5 * (ymin + ymax), 0.5 * (zmin + zmax)

    to_top = lambda u, v: (x_center_px + (u - xc) * ortho_scale, top_y_center_px - (v - yc) * ortho_scale)
    to_front = lambda u, v: (x_center_px + (u - xc) * ortho_scale, z_center_px - (v - zc) * ortho_scale)
    to_right = lambda u, v: (right_y_center_px + (u - yc) * ortho_scale, z_center_px - (v - zc) * ortho_scale)

    circles = _extract_circles(shape)

    # Project Isometric independently to fit its box nicely.
    iso_vis, iso_hid = _project_hlr(shape, (1.0, -1.0, 0.85), (1.0, 1.0, 0.0))
    ix0, iy0, ix1, iy1 = _project_bounds(iso_vis + iso_hid)
    isx, isy = max(ix1 - ix0, 1e-6), max(iy1 - iy0, 1e-6)
    iso_scale = min((iso_box[2] - iso_box[0] - 80.0) / isx, (iso_box[3] - iso_box[1] - 72.0) / isy)
    iso_cx = 0.5 * (iso_box[0] + iso_box[2])
    iso_cy = 0.5 * (iso_box[1] + 24.0 + iso_box[3])
    ixc, iyc = 0.5 * (ix0 + ix1), 0.5 * (iy0 + iy1)
    to_iso = lambda u, v: (iso_cx + (u - ixc) * iso_scale, iso_cy - (v - iyc) * iso_scale)

    top_geo = _edges_svg(*_project_hlr(shape, (0.0, 0.0, 1.0), (1.0, 0.0, 0.0)), to_top, ortho_scale, _ORTHO_LINES)
    front_geo = _edges_svg(*_project_hlr(shape, (0.0, -1.0, 0.0), (1.0, 0.0, 0.0)), to_front, ortho_scale, _ORTHO_LINES)
    right_geo = _edges_svg(*_project_hlr(shape, (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)), to_right, ortho_scale, _ORTHO_LINES)
    iso_geo = _edges_svg(iso_vis, iso_hid, to_iso, iso_scale, _ISO_LINES)

    # Analytic Ø callouts per orthographic view.
    top_dedup, top_groups = _view_circles(circles, (0.0, 0.0, 1.0), lambda x, y, z: (x, y))
    front_dedup, front_groups = _view_circles(circles, (0.0, -1.0, 0.0), lambda x, y, z: (x, z))
    right_dedup, right_groups = _view_circles(circles, (1.0, 0.0, 0.0), lambda x, y, z: (y, z))

    top_callouts = _draw_circle_callouts(top_dedup, top_groups, to_top, ortho_scale, top_box)
    front_callouts = _draw_circle_callouts(front_dedup, front_groups, to_front, ortho_scale, front_box)
    right_callouts = _draw_circle_callouts(right_dedup, right_groups, to_right, ortho_scale, right_box)

    # Overall dimensions (X, Y, Z) placed outside each view's projected bounding box.
    tx0, ty_top = to_top(xmin, ymax)
    tx1, ty_bot = to_top(xmax, ymin)
    fx0, fz_top = to_front(xmin, zmax)
    fx1, fz_bot = to_front(xmax, zmin)
    ry0, rz_top = to_right(ymin, zmax)
    ry1, rz_bot = to_right(ymax, zmin)

    dims = [
        _dim_horizontal(tx0, tx1, ty_bot, ty_bot + 24.0, f"{_fmt_mm(sx)} mm"),
        _dim_vertical(ty_top, ty_bot, tx1, tx1 + 22.0, f"{_fmt_mm(sy)} mm"),
        _dim_horizontal(fx0, fx1, fz_bot, fz_bot + 24.0, f"{_fmt_mm(sx)} mm"),
        _dim_vertical(fz_top, fz_bot, fx1, fx1 + 22.0, f"{_fmt_mm(sz)} mm"),
        _dim_horizontal(ry0, ry1, rz_bot, rz_bot + 24.0, f"{_fmt_mm(sy)} mm"),
        _dim_vertical(rz_top, rz_bot, ry1, ry1 + 22.0, f"{_fmt_mm(sz)} mm"),
    ]

    vol_str = f"{volume / 1000.0:.2f} cm³" if volume >= 1000.0 else f"{volume:.1f} mm³"
    pieces_str = f"{piece_count} PIECE" if piece_count == 1 else f"{piece_count} PIECES"
    part_title = (title or "Part").strip()[:42]

    return f"""<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<rect width="1200" height="900" fill="#ffffff"/>
<rect x="20" y="20" width="1160" height="860" fill="none" stroke="#1e293b" stroke-width="1.8"/>
<line x1="588" y1="20" x2="588" y2="880" stroke="#e2e8f0" stroke-width="1"/>
<line x1="20" y1="436" x2="1180" y2="436" stroke="#e2e8f0" stroke-width="1"/>
<g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">
<text x="36" y="46" font-size="12" font-weight="700" fill="#475569">TOP (X–Y)</text>
<text x="606" y="46" font-size="12" font-weight="700" fill="#475569">ISOMETRIC 3/4</text>
<text x="36" y="462" font-size="12" font-weight="700" fill="#475569">FRONT (X–Z)</text>
<text x="606" y="462" font-size="12" font-weight="700" fill="#475569">RIGHT (Y–Z)</text>
<g id="view-top">
{top_geo}
{top_callouts}
</g>
<g id="view-front">
{front_geo}
{front_callouts}
</g>
<g id="view-right">
{right_geo}
{right_callouts}
</g>
<g id="view-iso">
{iso_geo}
</g>
<g id="dimensions">
{chr(10).join(dims)}
</g>
<g id="title-block">
<rect x="604" y="790" width="562" height="76" fill="#f8fafc" stroke="#1e293b" stroke-width="1.4"/>
<line x1="604" y1="818" x2="1166" y2="818" stroke="#cbd5e1" stroke-width="1"/>
<line x1="910" y1="818" x2="910" y2="866" stroke="#cbd5e1" stroke-width="1"/>
<text x="618" y="809" font-size="13" font-weight="700" fill="#0f172a">PART: {escape(part_title)}</text>
<text x="1152" y="809" text-anchor="end" font-size="11" font-weight="700" fill="#2563eb">3RD ANGLE · MM</text>
<text x="618" y="838" font-size="11" fill="#334155">SIZE: {_fmt_mm(sx)} × {_fmt_mm(sy)} × {_fmt_mm(sz)} mm</text>
<text x="618" y="856" font-size="11" fill="#334155">VOL:  {escape(vol_str)}  |  {escape(pieces_str)}</text>
<text x="924" y="838" font-size="11" fill="#334155">SCALE: {_fmt_scale(ortho_scale)}</text>
<text x="924" y="856" font-size="11" font-weight="600" fill="#0f766e">EXACT B-REP HLR</text>
</g>
</g>
</svg>
"""

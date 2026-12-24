# Quadratic (P2 10-node tetrahedral) linear-elastic FEA solver and persistent
# warm JSON-lines worker for structural deflection, singularity-aware stress,
# printed shell/infill stiffness, and interlayer orientation ranking.
import base64
import hashlib
import json
import math
import os
import sys
import time
from collections import OrderedDict

import numpy as np
import scipy.sparse as sp
import scipy.sparse.linalg as spla
from scipy.spatial import Delaunay, cKDTree

if "__file__" in globals():
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import supports  # noqa: E402

# Hard resource caps so interactive solves stay responsive and never OOM.
MAX_DOF = 66_000
MAX_TETS = 14_000
TIME_BUDGET_S = 25.0
CACHE_LIMIT = 8

_EDGES_LOCAL = ((0, 1), (0, 2), (0, 3), (1, 2), (1, 3), (2, 3))
_TRI_I, _TRI_J = np.triu_indices(30)


def _p2_ref_grad(x, y, z):
    """Gradient of the 10 quadratic shape functions on the reference tetrahedron."""
    L = np.array([1.0 - x - y - z, x, y, z], dtype=np.float64)
    dL = np.array(
        [
            [-1.0, -1.0, -1.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    g = np.zeros((10, 3), dtype=np.float64)
    for i in range(4):
        g[i] = (4.0 * L[i] - 1.0) * dL[i]
    for k, (i, j) in enumerate(_EDGES_LOCAL):
        g[4 + k] = 4.0 * (L[i] * dL[j] + L[j] * dL[i])
    return g


def _build_ref_tensor():
    """Exact 4-point Gauss quadrature integral of dNa/dxir * dNb/dxis over the reference tet, normalized by volume."""
    a = (5.0 - math.sqrt(5.0)) / 20.0
    b = (5.0 + 3.0 * math.sqrt(5.0)) / 20.0
    M = np.zeros((10, 10, 3, 3), dtype=np.float64)
    for x, y, z in ((a, a, a), (b, a, a), (a, b, a), (a, a, b)):
        g = _p2_ref_grad(x, y, z)
        M += (1.0 / 24.0) * np.einsum("ar,bs->abrs", g, g)
    return M * 6.0


_M_REF = _build_ref_tensor()
_M_FLAT = np.ascontiguousarray(_M_REF.reshape(100, 9).T)
_G_CENTROID = _p2_ref_grad(0.25, 0.25, 0.25)
_Q_A = (5.0 - math.sqrt(5.0)) / 20.0
_Q_B = (5.0 + 3.0 * math.sqrt(5.0)) / 20.0
_G_GAUSS = np.stack(
    [_p2_ref_grad(x, y, z) for x, y, z in ((_Q_A, _Q_A, _Q_A), (_Q_B, _Q_A, _Q_A), (_Q_A, _Q_B, _Q_A), (_Q_A, _Q_A, _Q_B))],
    axis=0,
)  # (4, 10, 3)


def _weld_surface(positions, index):
    """Weld duplicated crease vertices of a watertight display mesh and return (verts, tris, orig_to_welded)."""
    verts = np.asarray(positions, dtype=np.float64).reshape(-1, 3)
    tris = np.asarray(index, dtype=np.int32).reshape(-1, 3)
    keys = np.round(verts * 1e4).astype(np.int64)
    _, uniq_idx, inv = np.unique(keys, axis=0, return_index=True, return_inverse=True)
    w_verts = verts[uniq_idx]
    w_tris = inv[tris]
    valid = (w_tris[:, 0] != w_tris[:, 1]) & (w_tris[:, 1] != w_tris[:, 2]) & (w_tris[:, 2] != w_tris[:, 0])
    return w_verts, w_tris[valid], inv


def _surface_area_and_volume(verts, tris):
    p0 = verts[tris[:, 0]]
    p1 = verts[tris[:, 1]]
    p2 = verts[tris[:, 2]]
    cr = np.cross(p1 - p0, p2 - p0)
    area = 0.5 * float(np.linalg.norm(cr, axis=1).sum())
    vol = abs(float(np.einsum("ij,ij->i", p0, cr).sum())) / 6.0
    return max(area, 1e-6), max(vol, 1e-6)


def _points_inside_mesh(pts, verts, tris):
    """Vectorized ray-parity point-in-solid classifier accelerated by a 2D spatial grid perpendicular to the ray."""
    n = len(pts)
    if n == 0 or len(tris) == 0:
        return np.zeros(n, dtype=bool)
    p0, p1, p2 = verts[tris[:, 0]], verts[tris[:, 1]], verts[tris[:, 2]]
    d = np.array([1.0, 1.37e-5, 2.71e-5], dtype=np.float64)
    d /= np.linalg.norm(d)
    u = np.array([-d[1], d[0], 0.0], dtype=np.float64)
    u /= np.linalg.norm(u)
    w = np.cross(d, u)
    t0u, t0w = p0 @ u, p0 @ w
    t1u, t1w = p1 @ u, p1 @ w
    t2u, t2w = p2 @ u, p2 @ w
    umin = np.minimum(np.minimum(t0u, t1u), t2u) - 1e-7
    umax = np.maximum(np.maximum(t0u, t1u), t2u) + 1e-7
    wmin = np.minimum(np.minimum(t0w, t1w), t2w) - 1e-7
    wmax = np.maximum(np.maximum(t0w, t1w), t2w) + 1e-7
    e1, e2 = p1 - p0, p2 - p0
    h = np.cross(d, e2)
    a = np.einsum("ij,ij->i", e1, h)
    valid_t = np.abs(a) > 1e-12
    f = np.zeros_like(a)
    f[valid_t] = 1.0 / a[valid_t]
    pu, pw = pts @ u, pts @ w
    gu0, gu1 = float(umin.min()), float(umax.max())
    gw0, gw1 = float(wmin.min()), float(wmax.max())
    nx = ny = 32
    du = max(1e-6, (gu1 - gu0) / nx)
    dw = max(1e-6, (gw1 - gw0) / ny)
    cells = [[[] for _ in range(ny)] for _ in range(nx)]
    ix0 = np.clip(((umin - gu0) / du).astype(int), 0, nx - 1)
    ix1 = np.clip(((umax - gu0) / du).astype(int), 0, nx - 1)
    iy0 = np.clip(((wmin - gw0) / dw).astype(int), 0, ny - 1)
    iy1 = np.clip(((wmax - gw0) / dw).astype(int), 0, ny - 1)
    for ti in np.nonzero(valid_t)[0]:
        for ix in range(ix0[ti], ix1[ti] + 1):
            for iy in range(iy0[ti], iy1[ti] + 1):
                cells[ix][iy].append(ti)
    pix = np.clip(((pu - gu0) / du).astype(int), 0, nx - 1)
    piy = np.clip(((pw - gw0) / dw).astype(int), 0, ny - 1)
    cell_id = pix * ny + piy
    order = np.argsort(cell_id)
    sorted_cid = cell_id[order]
    splits = np.flatnonzero(np.diff(sorted_cid)) + 1
    groups = np.split(order, splits)
    g_cids = sorted_cid[np.concatenate([[0], splits])]
    inside = np.zeros(n, dtype=bool)
    for cid, pidxs in zip(g_cids, groups):
        ix, iy = divmod(int(cid), ny)
        tlist = cells[ix][iy]
        if not tlist:
            continue
        tarr = np.asarray(tlist, dtype=np.int32)
        for s0 in range(0, len(pidxs), 256):
            sub_idx = pidxs[s0 : s0 + 256]
            qp = pts[sub_idx]
            qu, qw = pu[sub_idx][:, None], pw[sub_idx][:, None]
            mask = (qu >= umin[tarr]) & (qu <= umax[tarr]) & (qw >= wmin[tarr]) & (qw <= wmax[tarr])
            bi, tj = np.nonzero(mask)
            if len(bi) == 0:
                continue
            ti = tarr[tj]
            sv = qp[bi] - p0[ti]
            bu = f[ti] * np.einsum("ij,ij->i", sv, h[ti])
            ok = (bu >= 0.0) & (bu <= 1.0)
            if not np.any(ok):
                continue
            bi, ti, sv, bu = bi[ok], ti[ok], sv[ok], bu[ok]
            qv = np.cross(sv, e1[ti])
            bv = f[ti] * (qv @ d)
            ok2 = (bv >= 0.0) & (bu + bv <= 1.0)
            if not np.any(ok2):
                continue
            bi, ti, qv = bi[ok2], ti[ok2], qv[ok2]
            tval = f[ti] * np.einsum("ij,ij->i", e2[ti], qv)
            hit = tval > 1e-7
            if np.any(hit):
                counts = np.bincount(bi[hit], minlength=len(sub_idx))
                inside[sub_idx] = (counts % 2) == 1
    return inside


def _sample_surface(verts, tris, h):
    """Uniformly seed points on the surface mesh with spacing ~h while preserving sharp feature corners."""
    p0, p1, p2 = verts[tris[:, 0]], verts[tris[:, 1]], verts[tris[:, 2]]
    pts_list = [verts]
    e01 = np.linalg.norm(p1 - p0, axis=1)
    e12 = np.linalg.norm(p2 - p1, axis=1)
    e20 = np.linalg.norm(p0 - p2, axis=1)
    maxlen = np.maximum(np.maximum(e01, e12), e20)
    big = np.nonzero(maxlen > h)[0]
    for ti in big:
        n = min(14, int(math.ceil(maxlen[ti] / h)))
        a, b, c = p0[ti], p1[ti], p2[ti]
        tri_pts = []
        for i in range(n + 1):
            for j in range(n + 1 - i):
                if (i == 0 and j == 0) or (i == n and j == 0) or (i == 0 and j == n):
                    continue
                uc, vc = i / n, j / n
                tri_pts.append((1.0 - uc - vc) * a + uc * b + vc * c)
        if tri_pts:
            pts_list.append(np.asarray(tri_pts, dtype=np.float64))
    all_pts = np.vstack(pts_list)
    cell = 0.48 * h
    keys = np.floor(all_pts / cell).astype(np.int64)
    _, uniq_idx = np.unique(keys, axis=0, return_index=True)
    uniq_idx.sort()
    cand = all_pts[uniq_idx]
    tree = cKDTree(cand)
    keep = np.ones(len(cand), dtype=bool)
    min_r = 0.44 * h
    for i in range(len(cand)):
        if not keep[i]:
            continue
        for j in tree.query_ball_point(cand[i], min_r):
            if j > i:
                keep[j] = False
    return cand[keep]


def _choose_spacing(area, vol, diag, target_dofs):
    """Solve for mesh spacing h balancing surface-dominated thin shells and chunky volumes against target DOF."""
    # Empirically with 0.44*h surface thinning and BCC interior seeding: N_c ~ 1.4*A/h^2 + 1.0*V/h^3, P2 DOF ~ 20*N_c.
    target_nc = max(320.0, target_dofs / 20.0)
    lo = max(diag / 120.0, 0.25)
    hi = max(diag / 2.0, 2.0)
    for _ in range(28):
        mid = 0.5 * (lo + hi)
        est = 1.4 * area / (mid * mid) + 1.0 * vol / (mid * mid * mid)
        if est > target_nc:
            lo = mid
        else:
            hi = mid
    return hi


def _largest_component(tets):
    """Keep only the largest edge-connected component of tetrahedra to drop stray surface slivers."""
    nt = len(tets)
    if nt <= 1:
        return np.ones(nt, dtype=bool)
    # Build face adjacency (shared 3-vertex faces) via sorted triples.
    faces = np.vstack([tets[:, [0, 1, 2]], tets[:, [0, 1, 3]], tets[:, [0, 2, 3]], tets[:, [1, 2, 3]]])
    faces.sort(axis=1)
    tet_of = np.tile(np.arange(nt, dtype=np.int32), 4)
    order = np.lexsort((faces[:, 2], faces[:, 1], faces[:, 0]))
    sf = faces[order]
    st = tet_of[order]
    same = np.all(sf[1:] == sf[:-1], axis=1)
    a = st[:-1][same]
    b = st[1:][same]
    if len(a) == 0:
        return np.ones(nt, dtype=bool)
    adj = sp.coo_matrix((np.ones(len(a) * 2, dtype=np.int8), (np.concatenate([a, b]), np.concatenate([b, a]))), shape=(nt, nt))
    n_comp, labels = sp.csgraph.connected_components(adj, directed=False)
    if n_comp <= 1:
        return np.ones(nt, dtype=bool)
    counts = np.bincount(labels)
    best = int(np.argmax(counts))
    return labels == best


def build_p2_mesh(sverts, stris, quality="standard"):
    """Mesh a watertight triangle surface into 10-node quadratic tetrahedra with surface distance per tet."""
    t0 = time.perf_counter()
    area, vol = _surface_area_and_volume(sverts, stris)
    bmin, bmax = sverts.min(axis=0), sverts.max(axis=0)
    diag = float(np.linalg.norm(bmax - bmin))
    target_dofs = {"fast": 14_000, "standard": 22_000, "fine": 38_000}.get(quality, 22_000)
    h = _choose_spacing(area, vol, diag, target_dofs)

    # Adjust h once if actual point count overshoots MAX_DOF.
    for _ in range(3):
        surf_pts = _sample_surface(sverts, stris, h)
        xs = np.arange(bmin[0] + 0.5 * h, bmax[0], h)
        ys = np.arange(bmin[1] + 0.5 * h, bmax[1], h)
        zs = np.arange(bmin[2] + 0.5 * h, bmax[2], h)
        interior = np.empty((0, 3), dtype=np.float64)
        if len(xs) and len(ys) and len(zs) and (len(xs) * len(ys) * len(zs) <= 400_000):
            gx, gy, gz = np.meshgrid(xs, ys, zs, indexing="ij")
            g1 = np.column_stack([gx.ravel(), gy.ravel(), gz.ravel()])
            grid = np.vstack([g1, g1 + 0.5 * h])
            in_m = _points_inside_mesh(grid, sverts, stris)
            cand = grid[in_m]
            if len(cand):
                dists, _ = cKDTree(surf_pts).query(cand)
                interior = cand[dists >= 0.45 * h]
        pts = np.vstack([surf_pts, interior]) if len(interior) else surf_pts
        if len(pts) * 24 <= MAX_DOF * 1.15:
            break
        h *= 1.28

    if len(pts) < 4:
        raise ValueError("solid has too few vertices to tetrahedralize")

    tets = Delaunay(pts).simplices.astype(np.int32)
    p0 = pts[tets[:, 0]]
    d1, d2, d3 = pts[tets[:, 1]] - p0, pts[tets[:, 2]] - p0, pts[tets[:, 3]] - p0
    det = np.einsum("ij,ij->i", d1, np.cross(d2, d3))
    neg = det < 0
    tets[neg, 1], tets[neg, 2] = tets[neg, 2].copy(), tets[neg, 1].copy()
    vols = np.abs(det) / 6.0

    e_lens = np.stack([np.linalg.norm(pts[tets[:, i]] - pts[tets[:, j]], axis=1) for i, j in _EDGES_LOCAL], axis=1)
    l_rms = np.sqrt(np.mean(e_lens ** 2, axis=1))
    qual = 6.0 * math.sqrt(2.0) * vols / np.maximum(l_rms ** 3, 1e-18)
    ok_q = (vols > 1e-6 * (h ** 3)) & (qual > 0.02)
    tets, vols = tets[ok_q], vols[ok_q]

    centroids = 0.25 * (pts[tets[:, 0]] + pts[tets[:, 1]] + pts[tets[:, 2]] + pts[tets[:, 3]])
    in_tets = _points_inside_mesh(centroids, sverts, stris)
    tets, vols, centroids = tets[in_tets], vols[in_tets], centroids[in_tets]
    if len(tets) == 0:
        raise ValueError("no interior tetrahedra found inside solid — verify the part is closed and watertight")

    keep_c = _largest_component(tets)
    tets, vols, centroids = tets[keep_c], vols[keep_c], centroids[keep_c]

    # Upgrade linear tets to 10-node quadratic (P2) tets.
    all_edges = np.vstack([np.sort(tets[:, [i, j]], axis=1) for i, j in _EDGES_LOCAL])
    uniq_edges, inv_e = np.unique(all_edges, axis=0, return_inverse=True)
    mid_pts = 0.5 * (pts[uniq_edges[:, 0]] + pts[uniq_edges[:, 1]])
    n_corner = len(pts)
    nodes = np.vstack([pts, mid_pts])
    nt = len(tets)
    tets10 = np.empty((nt, 10), dtype=np.int32)
    tets10[:, :4] = tets
    for k in range(6):
        tets10[:, 4 + k] = n_corner + inv_e[k * nt : (k + 1) * nt]
    used = np.unique(tets10)
    remap = np.full(len(nodes), -1, dtype=np.int32)
    remap[used] = np.arange(len(used), dtype=np.int32)
    nodes = nodes[used]
    tets10 = remap[tets10]

    # Precompute Jacobian inverse transpose G[e, p, r] = dxi_r / dx_p.
    tp0 = nodes[tets10[:, 0]]
    J = np.stack([nodes[tets10[:, 1]] - tp0, nodes[tets10[:, 2]] - tp0, nodes[tets10[:, 3]] - tp0], axis=2)
    G = np.linalg.inv(J).transpose(0, 2, 1)

    # Distance from each node to dense surface points for exact shell volume fraction inside boundary tets.
    dense_surf = _sample_surface(sverts, stris, max(0.5, h * 0.4))
    node_surf_dist, _ = cKDTree(dense_surf).query(nodes)

    return {
        "nodes": nodes,
        "tets10": tets10,
        "vols": vols,
        "centroids": centroids,
        "G": G,
        "node_surf_dist": node_surf_dist,
        "node_tree": cKDTree(nodes),
        "h": h,
        "area": area,
        "vol": vol,
        "diag": diag,
        "mesh_s": time.perf_counter() - t0,
    }


def _tet_shell_fraction(corner_d, shell_t):
    """Exact volume fraction of a tetrahedron where linear-interpolated wall distance d(x) <= shell_t."""
    d = np.sort(corner_d, axis=1)
    d0, d1, d2, d3 = d[:, 0], d[:, 1], d[:, 2], d[:, 3]
    t = float(shell_t)
    frac = np.zeros(len(d), dtype=np.float64)
    m_all = d3 <= t
    frac[m_all] = 1.0
    m1 = (~m_all) & (d0 < t) & (t <= d1)
    if np.any(m1):
        num = (t - d0[m1]) ** 3
        den = np.maximum((d1[m1] - d0[m1]) * (d2[m1] - d0[m1]) * (d3[m1] - d0[m1]), 1e-18)
        frac[m1] = np.clip(num / den, 0.0, 1.0)
    m2 = (~m_all) & (d1 < t) & (t <= d2)
    if np.any(m2):
        a0, a1, a2, a3 = d0[m2], d1[m2], d2[m2], d3[m2]
        same01 = (a1 - a0) < 1e-7
        f_m2 = np.empty_like(a0)
        if np.any(same01):
            p = np.clip((t - a0[same01]) / np.maximum(a2[same01] - a0[same01], 1e-12), 0.0, 1.0)
            q = np.clip((t - a0[same01]) / np.maximum(a3[same01] - a0[same01], 1e-12), 0.0, 1.0)
            f_m2[same01] = p * q * (3.0 - p - q)
        if np.any(~same01):
            ns = ~same01
            f_m2[ns] = (
                ((t - a0[ns]) ** 3) / np.maximum((a1[ns] - a0[ns]) * (a2[ns] - a0[ns]) * (a3[ns] - a0[ns]), 1e-18)
                - ((t - a1[ns]) ** 3) / np.maximum((a1[ns] - a0[ns]) * (a2[ns] - a1[ns]) * (a3[ns] - a1[ns]), 1e-18)
            )
        frac[m2] = np.clip(f_m2, 0.0, 1.0)
    m3 = (~m_all) & (d2 < t) & (t < d3)
    if np.any(m3):
        num = (d3[m3] - t) ** 3
        den = np.maximum((d3[m3] - d0[m3]) * (d3[m3] - d1[m3]) * (d3[m3] - d2[m3]), 1e-18)
        frac[m3] = np.clip(1.0 - num / den, 0.0, 1.0)
    return frac


def _element_moduli(mesh_data, E_mpa, print_settings):
    """Per-tet stiffness modulus (E_elem) and plastic fiber stress modulus (E_stress) for solid or walls+infill prints."""
    nt = len(mesh_data["vols"])
    mode = (print_settings or {}).get("mode", "solid")
    if mode != "printed":
        full = np.full(nt, float(E_mpa), dtype=np.float64)
        return full, full, "Solid (100% infill)", 1.0

    walls = max(1, int((print_settings or {}).get("walls") or 2))
    line_width = max(0.2, float((print_settings or {}).get("lineWidth") or 0.42))
    infill = max(0.0, min(100.0, float((print_settings or {}).get("infill") if (print_settings or {}).get("infill") is not None else 15.0)))
    shell_t = walls * line_width
    rho = infill / 100.0
    # Gibson-Ashby effective cellular core modulus for 3D-printed grid/gyroid infill.
    core_ratio = 1.0 if rho >= 0.99 else max(0.04, 0.35 * rho + 0.65 * (rho ** 2))
    corner_d = mesh_data["node_surf_dist"][mesh_data["tets10"][:, :4]]
    shell_f = _tet_shell_fraction(corner_d, shell_t)
    eff_ratio = shell_f + (1.0 - shell_f) * core_ratio
    shell_vol_frac = float((mesh_data["vols"] * shell_f).sum() / max(1e-9, mesh_data["vols"].sum()))
    E_elem = float(E_mpa) * eff_ratio
    # Outer perimeter plastic carries full filament modulus E_mpa for the computed bending strain.
    E_stress = np.where(shell_f > 0.05, float(E_mpa), E_elem)
    note = f"{walls} walls ({shell_t:.1f} mm shell) + {infill:.0f}% infill ({shell_vol_frac * 100:.0f}% shell volume)"
    return E_elem, E_stress, note, core_ratio


def _assemble_stiffness(mesh_data, E_elem, nu):
    """Assemble global symmetric CSC stiffness matrix K for heterogeneous P2 tetrahedra."""
    t0 = time.perf_counter()
    tets10 = mesh_data["tets10"]
    vols = mesh_data["vols"]
    G = mesh_data["G"]
    nt = len(tets10)
    nn = len(mesh_data["nodes"])
    ndof = 3 * nn

    lam_e = E_elem * nu / ((1.0 + nu) * (1.0 - 2.0 * nu))
    mu_e = E_elem / (2.0 * (1.0 + nu))
    eye3 = np.eye(3, dtype=np.float64)[None, :, :, None, None]

    # Pre-allocate upper-triangle COO arrays once to avoid quadratic CSC addition.
    total_entries = nt * len(_TRI_I)
    rows = np.empty(total_entries, dtype=np.int32)
    cols = np.empty(total_entries, dtype=np.int32)
    vals = np.empty(total_entries, dtype=np.float64)
    stride = len(_TRI_I)
    chunk = 2000
    for s0 in range(0, nt, chunk):
        s1 = min(nt, s0 + chunk)
        Gc = G[s0:s1]
        Vc = vols[s0:s1]
        lamc = (Vc * lam_e[s0:s1])[:, None, None, None, None]
        muc = (Vc * mu_e[s0:s1])[:, None, None, None, None]
        GtG = np.einsum("ckr,cks->crs", Gc, Gc)
        Cmat = (
            lamc * (Gc[:, :, None, :, None] * Gc[:, None, :, None, :])
            + muc * (Gc[:, None, :, :, None] * Gc[:, :, None, None, :])
            + muc * eye3 * GtG[:, None, None, :, :]
        )
        Ke = (Cmat.reshape(-1, 9) @ _M_FLAT).reshape(-1, 3, 3, 10, 10).transpose(0, 3, 1, 4, 2).reshape(-1, 30, 30)
        tc = tets10[s0:s1]
        dofs = np.empty((s1 - s0, 30), dtype=np.int32)
        dofs[:, 0::3] = 3 * tc
        dofs[:, 1::3] = 3 * tc + 1
        dofs[:, 2::3] = 3 * tc + 2
        r = dofs[:, _TRI_I].ravel()
        c = dofs[:, _TRI_J].ravel()
        v = Ke[:, _TRI_I, _TRI_J].ravel()
        swap = r > c
        off0 = s0 * stride
        off1 = s1 * stride
        rows[off0:off1] = np.where(swap, c, r)
        cols[off0:off1] = np.where(swap, r, c)
        vals[off0:off1] = v

    K_upper = sp.coo_matrix((vals, (rows, cols)), shape=(ndof, ndof)).tocsc()
    diag = K_upper.diagonal()
    K = K_upper + K_upper.T - sp.diags(diag, format="csc")
    return K, time.perf_counter() - t0


def _group_vertex_coords(positions, index, groups, face_ids):
    """Collect surface vertices belonging to the specified faceIds."""
    fset = set(face_ids)
    idxs = []
    for g in groups:
        if g["faceId"] in fset:
            s, c = int(g["start"]), int(g["count"])
            idxs.append(index[s : s + c])
    if not idxs:
        return np.empty((0, 3), dtype=np.float64)
    u = np.unique(np.concatenate(idxs))
    return positions[u]


def _match_boundary_nodes(mesh_data, positions, index, groups, spec):
    """Resolve a clamp or force spec (faceIds, geometric regions, or point+radius) onto P2 mesh node indices."""
    nodes = mesh_data["nodes"]
    tree = mesh_data["node_tree"]
    h = mesh_data["h"]
    tol = max(0.35, 0.35 * h)
    matched = set()

    # 1. Exact faceIds (interactive browser picks).
    face_ids = spec.get("faceIds") or []
    if face_ids:
        pts = _group_vertex_coords(positions, index, groups, face_ids)
        if len(pts):
            # Include both triangle vertices and triangle midpoints so coarse faces still catch interior P2 nodes.
            fset = set(face_ids)
            sample_pts = [pts]
            for g in groups:
                if g["faceId"] not in fset:
                    continue
                tri_i = index[int(g["start"]) : int(g["start"]) + int(g["count"])].reshape(-1, 3)
                p0, p1, p2 = positions[tri_i[:, 0]], positions[tri_i[:, 1]], positions[tri_i[:, 2]]
                sample_pts.append((p0 + p1 + p2) / 3.0)
                sample_pts.append(0.5 * (p0 + p1))
                sample_pts.append(0.5 * (p1 + p2))
                sample_pts.append(0.5 * (p2 + p0))
            all_p = np.vstack(sample_pts)
            # Match nodes near the face triangles (within plane + bbox for planar faces, or KDTree tolerance).
            for g in groups:
                if g["faceId"] not in fset:
                    continue
                tri_i = index[int(g["start"]) : int(g["start"]) + int(g["count"])].reshape(-1, 3)
                gp = positions[np.unique(tri_i)]
                gmin, gmax = gp.min(axis=0) - tol, gp.max(axis=0) + tol
                in_box = np.nonzero(
                    (nodes[:, 0] >= gmin[0]) & (nodes[:, 0] <= gmax[0])
                    & (nodes[:, 1] >= gmin[1]) & (nodes[:, 1] <= gmax[1])
                    & (nodes[:, 2] >= gmin[2]) & (nodes[:, 2] <= gmax[2])
                )[0]
                if len(in_box) == 0:
                    continue
                # Compute exact distance from candidate nodes to triangle sample points / plane.
                if g.get("kind") == "planar" and len(tri_i) > 0:
                    v0, v1, v2 = positions[tri_i[0, 0]], positions[tri_i[0, 1]], positions[tri_i[0, 2]]
                    n = np.cross(v1 - v0, v2 - v0)
                    nl = float(np.linalg.norm(n))
                    if nl > 1e-12:
                        n /= nl
                        d_plane = np.abs((nodes[in_box] - v0) @ n)
                        on_plane = in_box[d_plane <= max(0.25, 0.22 * h)]
                        if len(on_plane):
                            # Verify within 2D distance of actual face samples to exclude opposite walls in same box.
                            dists, _ = cKDTree(all_p).query(nodes[on_plane])
                            matched.update(on_plane[dists <= max(0.85 * h, 1.5)].tolist())
                            continue
                dists, _ = cKDTree(all_p).query(nodes[in_box])
                matched.update(in_box[dists <= max(0.55 * h, 0.8)].tolist())

    # 2. Geometric region descriptors (from Python build-time clamp()/load() marks).
    regions = spec.get("regions") or []
    rad_override = spec.get("radius")
    for reg in regions:
        kind = reg.get("kind")
        if kind == "point" and "center" in reg:
            r = float(rad_override or max(1.5 * h, 3.0))
            matched.update(tree.query_ball_point(reg["center"], r))
        elif kind == "contact" and "bbox" in reg:
            b = reg["bbox"]
            pad = float(rad_override or max(0.45 * h, 0.8))
            in_b = np.nonzero(
                (nodes[:, 0] >= b[0] - pad) & (nodes[:, 0] <= b[3] + pad)
                & (nodes[:, 1] >= b[1] - pad) & (nodes[:, 1] <= b[4] + pad)
                & (nodes[:, 2] >= b[2] - pad) & (nodes[:, 2] <= b[5] + pad)
            )[0]
            matched.update(in_b.tolist())
        elif kind == "face" and "bbox" in reg:
            b = reg["bbox"]
            pad = max(0.35 * h, 0.6)
            in_b = np.nonzero(
                (nodes[:, 0] >= b[0] - pad) & (nodes[:, 0] <= b[3] + pad)
                & (nodes[:, 1] >= b[1] - pad) & (nodes[:, 1] <= b[4] + pad)
                & (nodes[:, 2] >= b[2] - pad) & (nodes[:, 2] <= b[5] + pad)
            )[0]
            if len(in_b) and "normal" in reg and "center" in reg:
                n = np.asarray(reg["normal"], dtype=np.float64)
                nl = float(np.linalg.norm(n))
                if nl > 1e-9:
                    n /= nl
                    c = np.asarray(reg["center"], dtype=np.float64)
                    # If the face's bbox is flat along its normal, filter strictly to the plane.
                    ext = abs((b[3] - b[0]) * n[0]) + abs((b[4] - b[1]) * n[1]) + abs((b[5] - b[2]) * n[2])
                    if ext < 0.5:
                        d_pl = np.abs((nodes[in_b] - c) @ n)
                        in_b = in_b[d_pl <= max(0.3, 0.25 * h)]
            matched.update(in_b.tolist())

    # 3. Direct point + radius (interactive drag of force onto arbitrary surface point).
    if "point" in spec and spec["point"] is not None:
        r = float(rad_override or max(1.35 * h, 3.0))
        hits = tree.query_ball_point(spec["point"], r)
        if not hits:
            _, idx_near = tree.query(spec["point"], k=min(6, len(nodes)))
            hits = np.atleast_1d(idx_near).tolist()
        matched.update(hits)

    # Fallback: if faceIds/regions yielded nothing, snap to nearest surface patch around target center.
    if not matched:
        pt = spec.get("point")
        if pt is None and regions and "center" in regions[0]:
            pt = regions[0]["center"]
        if pt is None and face_ids:
            for g in groups:
                if g["faceId"] in face_ids:
                    pt = g["center"]
                    break
        if pt is not None:
            _, idx_near = tree.query(pt, k=min(8, len(nodes)))
            matched.update(np.atleast_1d(idx_near).tolist())

    return np.asarray(sorted(matched), dtype=np.int32)


def _compute_tet_stress(mesh_data, U, E_elem, nu):
    """Compute per-tet 6-component Cauchy stress tensor (sxx, syy, szz, sxy, syz, szx) at centroids and Gauss points."""
    tets10 = mesh_data["tets10"]
    G = mesh_data["G"]
    Ue = U[tets10]  # (nt, 10, 3)
    lam_e = E_elem * nu / ((1.0 + nu) * (1.0 - 2.0 * nu))
    mu_e = E_elem / (2.0 * (1.0 + nu))

    # Centroid stress tensor (nt, 6) for fast nodal recovery & volume statistics.
    dNdx = np.einsum("ejr,ar->eaj", G, _G_CENTROID)
    gradU = np.einsum("eai,eaj->eij", Ue, dNdx)
    eps = 0.5 * (gradU + gradU.transpose(0, 2, 1))
    tr = eps[:, 0, 0] + eps[:, 1, 1] + eps[:, 2, 2]
    sxx = 2.0 * mu_e * eps[:, 0, 0] + lam_e * tr
    syy = 2.0 * mu_e * eps[:, 1, 1] + lam_e * tr
    szz = 2.0 * mu_e * eps[:, 2, 2] + lam_e * tr
    sxy = 2.0 * mu_e * eps[:, 0, 1]
    syz = 2.0 * mu_e * eps[:, 1, 2]
    szx = 2.0 * mu_e * eps[:, 2, 0]
    tet_sig = np.column_stack([sxx, syy, szz, sxy, syz, szx])  # (nt, 6)

    # Also evaluate 4 Gauss points per tet for accurate surface/bending stress recovery!
    # At each Gauss point q, shape gradient captures linear bending variation across thin walls.
    dNdx_q = np.einsum("ejr,qar->eqaj", G, _G_GAUSS)  # (nt, 4, 10, 3)
    gradU_q = np.einsum("eai,eqaj->eqij", Ue, dNdx_q)  # (nt, 4, 3, 3)
    eps_q = 0.5 * (gradU_q + gradU_q.transpose(0, 1, 3, 2))
    tr_q = eps_q[:, :, 0, 0] + eps_q[:, :, 1, 1] + eps_q[:, :, 2, 2]
    m2 = (2.0 * mu_e)[:, None]
    lm = lam_e[:, None]
    sig_q = np.stack(
        [
            m2 * eps_q[:, :, 0, 0] + lm * tr_q,
            m2 * eps_q[:, :, 1, 1] + lm * tr_q,
            m2 * eps_q[:, :, 2, 2] + lm * tr_q,
            m2 * eps_q[:, :, 0, 1],
            m2 * eps_q[:, :, 1, 2],
            m2 * eps_q[:, :, 2, 0],
        ],
        axis=2,
    )  # (nt, 4, 6)
    return tet_sig, sig_q


def _effective_stress(sig6, brittle=False):
    """Compute von Mises (ductile) or max principal tensile stress (brittle PLA) from (..., 6) stress arrays."""
    sxx, syy, szz = sig6[..., 0], sig6[..., 1], sig6[..., 2]
    sxy, syz, szx = sig6[..., 3], sig6[..., 4], sig6[..., 5]
    vm = np.sqrt(
        np.maximum(
            0.0,
            0.5 * ((sxx - syy) ** 2 + (syy - szz) ** 2 + (szz - sxx) ** 2) + 3.0 * (sxy ** 2 + syz ** 2 + szx ** 2),
        )
    )
    if not brittle:
        return vm
    # Closed-form largest eigenvalue of 3x3 symmetric stress tensor (Smith 1961) for brittle tension criterion,
    # blended with a 0.35*vm floor so pure compression still shows visual load paths.
    p1 = sxy ** 2 + szx ** 2 + syz ** 2
    q = (sxx + syy + szz) / 3.0
    p2 = (sxx - q) ** 2 + (syy - q) ** 2 + (szz - q) ** 2 + 2.0 * p1
    p = np.sqrt(np.maximum(p2 / 6.0, 1e-24))
    inv_p = 1.0 / p
    b00, b11, b22 = (sxx - q) * inv_p, (syy - q) * inv_p, (szz - q) * inv_p
    b01, b02, b12 = sxy * inv_p, szx * inv_p, syz * inv_p
    det_b = b00 * (b11 * b22 - b12 * b12) - b01 * (b01 * b22 - b12 * b02) + b02 * (b01 * b12 - b11 * b02)
    r = np.clip(0.5 * det_b, -1.0, 1.0)
    phi = np.arccos(r) / 3.0
    s1 = q + 2.0 * p * np.cos(phi)
    return np.maximum(np.maximum(0.0, s1), 0.35 * vm)


def _recover_nodal_stress(mesh_data, sig_q):
    """Volume-weighted nodal stress recovery using corner-associated Gauss points so surface bending stress is sharp."""
    nn = len(mesh_data["nodes"])
    tets10 = mesh_data["tets10"]
    vols = mesh_data["vols"]
    node_sig = np.zeros((nn, 6), dtype=np.float64)
    node_w = np.zeros(nn, dtype=np.float64)
    # Gauss point 0 is near corner 0 (b,a,a -> actually 0=(a,a,a), 1=(b,a,a)->corner 1, 2=(a,b,a)->corner 2, 3=(a,a,b)->corner 3).
    # Average Gauss points weighted by proximity to each of the 10 nodes!
    # For corners 0..3: closest GP is 0,1,2,3 (Wait: (a,a,a) has L0 = 1-3a = b -> closest to corner 0!).
    for c in range(4):
        idx = tets10[:, c]
        np.add.at(node_w, idx, vols)
        for comp in range(6):
            np.add.at(node_sig[:, comp], idx, sig_q[:, c, comp] * vols)
    # Mid-edge nodes average the two endpoint Gauss points.
    for k, (i, j) in enumerate(_EDGES_LOCAL):
        idx = tets10[:, 4 + k]
        mid_sig = 0.5 * (sig_q[:, i, :] + sig_q[:, j, :])
        np.add.at(node_w, idx, vols)
        for comp in range(6):
            np.add.at(node_sig[:, comp], idx, mid_sig[:, comp] * vols)
    node_sig /= np.maximum(node_w[:, None], 1e-18)
    return node_sig


def _rank_orientations(sig_q, vols, mat, sustained, printed_normal=None):
    """Rank candidate build-plate orientations by tension-only cross-layer normal + interlayer shear margin."""
    if not mat.get("printed") or not mat.get("yield_z_mpa") or not mat.get("shear_z_mpa"):
        return []
    creep = float(mat.get("creep_factor", 1.0)) if sustained else 1.0
    sz_lim = float(mat["yield_z_mpa"]) * creep
    tau_lim = float(mat["shear_z_mpa"]) * creep

    candidates = [
        ("Z-up (as built)", [0.0, 0.0, 1.0]),
        ("X-up (on side)", [1.0, 0.0, 0.0]),
        ("Y-up (on front)", [0.0, 1.0, 0.0]),
    ]
    if printed_normal is not None:
        pn = np.asarray(printed_normal, dtype=np.float64)
        pl = float(np.linalg.norm(pn))
        if pl > 1e-6:
            pn = (pn / pl).tolist()
            # Replace or prepend if distinct from Z-up.
            if abs(pn[2]) < 0.995:
                candidates.insert(0, ("Printed pose", [round(x, 4) for x in pn]))

    # Flatten Gauss points (nt*4, 6) with quarter-tet volumes.
    flat_sig = sig_q.reshape(-1, 6)
    flat_v = np.repeat(vols * 0.25, 4)
    total_v = float(flat_v.sum())
    sxx, syy, szz = flat_sig[:, 0], flat_sig[:, 1], flat_sig[:, 2]
    sxy, syz, szx = flat_sig[:, 3], flat_sig[:, 4], flat_sig[:, 5]

    ranked = []
    for label, normal in candidates:
        nx, ny, nz = normal
        # Traction vector t = sigma * n
        tx = sxx * nx + sxy * ny + szx * nz
        ty = sxy * nx + syy * ny + syz * nz
        tz = szx * nx + syz * ny + szz * nz
        sn = tx * nx + ty * ny + tz * nz
        tension = np.maximum(0.0, sn)
        sx_t, sy_t, sz_t = tx - sn * nx, ty - sn * ny, tz - sn * nz
        shear = np.sqrt(np.maximum(0.0, sx_t * sx_t + sy_t * sy_t + sz_t * sz_t))
        idx = np.sqrt((tension / sz_lim) ** 2 + (shear / tau_lim) ** 2)

        def p995(arr):
            o = np.argsort(arr)
            cv = np.cumsum(flat_v[o]) / max(1e-12, total_v)
            return float(arr[o[min(len(o) - 1, int(np.searchsorted(cv, 0.995)))]])

        idx_p995 = p995(idx)
        ten_p995 = p995(tension)
        shr_p995 = p995(shear)
        sf = round(1.0 / idx_p995, 2) if idx_p995 > 1e-6 else 99.0
        ranked.append(
            {
                "label": label,
                "normal": [round(nx, 4), round(ny, 4), round(nz, 4)],
                "interlayerTensionMpa": round(ten_p995, 3),
                "interlayerShearMpa": round(shr_p995, 3),
                "safetyFactor": min(99.0, sf),
                "recommended": False,
            }
        )
    ranked.sort(key=lambda r: r["safetyFactor"], reverse=True)
    if ranked:
        ranked[0]["recommended"] = True
    return ranked


def _interpolate_to_display(mesh_data, display_pts, node_disp, node_sig):
    """Inverse-distance-weighted interpolation from P2 mesh nodes onto display vertices (O(V log N))."""
    k = min(4, len(mesh_data["nodes"]))
    dists, idxs = mesh_data["node_tree"].query(display_pts, k=k)
    if k == 1:
        dists = dists[:, None]
        idxs = idxs[:, None]
    exact = dists[:, 0] < 1e-6
    w = 1.0 / np.maximum(dists, 1e-6) ** 2
    w /= w.sum(axis=1, keepdims=True)
    disp = np.einsum("vk,vki->vi", w, node_disp[idxs])
    sig = np.einsum("vk,vki->vi", w, node_sig[idxs])
    if np.any(exact):
        disp[exact] = node_disp[idxs[exact, 0]]
        sig[exact] = node_sig[idxs[exact, 0]]
    return disp.astype(np.float32), sig.astype(np.float32)


class FeaCache:
    """In-process LRU cache of P2 meshes and factorized Kff matrices so moving forces solves in ~20 ms."""

    def __init__(self, limit=CACHE_LIMIT):
        self.meshes = OrderedDict()
        self.factors = OrderedDict()
        self.limit = limit

    def get_mesh(self, key, builder):
        if key in self.meshes:
            self.meshes.move_to_end(key)
            return self.meshes[key], True
        val = builder()
        self.meshes[key] = val
        while len(self.meshes) > self.limit:
            self.meshes.popitem(last=False)
        return val, False

    def get_factor(self, key, builder):
        if key in self.factors:
            self.factors.move_to_end(key)
            return self.factors[key], True
        val = builder()
        self.factors[key] = val
        while len(self.factors) > self.limit:
            self.factors.popitem(last=False)
        return val, False


_CACHE = FeaCache()


def _subdivide_display_surface(positions, index, groups, max_edge, max_tris=36_000):
    """Subdivide long display triangles (1-to-4 midpoint split) so planar bars and shells bend smoothly in WebGL."""
    tri_list = []
    norm_list = []
    for g in groups:
        ti = index[int(g["start"]) : int(g["start"]) + int(g["count"])].reshape(-1, 3)
        if len(ti) == 0:
            continue
        p0, p1, p2 = positions[ti[:, 0]], positions[ti[:, 1]], positions[ti[:, 2]]
        n = np.cross(p1 - p0, p2 - p0)
        nl = np.linalg.norm(n, axis=1, keepdims=True)
        n = n / np.maximum(nl, 1e-12)
        tri_list.append(ti)
        norm_list.append(n)
    if not tri_list:
        return np.empty((0, 3), dtype=np.float64), np.empty((0, 3), dtype=np.float64), np.empty((0, 3), dtype=np.int32)

    all_ti = np.vstack(tri_list)
    # Build per-triangle vertices (unshared across creases so crisp flat shading stays exact!).
    # First compact to vertices used by this body.
    used_v = np.unique(all_ti)
    remap = np.full(len(positions), -1, dtype=np.int32)
    remap[used_v] = np.arange(len(used_v), dtype=np.int32)
    v = positions[used_v].copy()
    t = remap[all_ti]
    # Compute smooth per-vertex normals within each face group (preserving crease splits already in `positions`).
    vn = np.zeros_like(v)
    p0, p1, p2 = v[t[:, 0]], v[t[:, 1]], v[t[:, 2]]
    fn = np.cross(p1 - p0, p2 - p0)
    for col in range(3):
        np.add.at(vn, t[:, col], fn)
    vn /= np.maximum(np.linalg.norm(vn, axis=1, keepdims=True), 1e-12)

    for _ in range(4):
        if len(t) >= max_tris:
            break
        p0, p1, p2 = v[t[:, 0]], v[t[:, 1]], v[t[:, 2]]
        l01 = np.linalg.norm(p1 - p0, axis=1)
        l12 = np.linalg.norm(p2 - p1, axis=1)
        l20 = np.linalg.norm(p0 - p2, axis=1)
        maxlen = np.maximum(np.maximum(l01, l12), l20)
        split = maxlen > max_edge
        if not np.any(split):
            break
        big = t[split]
        if len(t) + len(big) * 3 > max_tris:
            # Split only the longest triangles up to budget.
            budget = max(1, (max_tris - len(t)) // 3)
            big_idx = np.nonzero(split)[0]
            top = big_idx[np.argsort(maxlen[big_idx])[-budget:]]
            split = np.zeros(len(t), dtype=bool)
            split[top] = True
            big = t[split]
        m01 = 0.5 * (v[big[:, 0]] + v[big[:, 1]])
        m12 = 0.5 * (v[big[:, 1]] + v[big[:, 2]])
        m20 = 0.5 * (v[big[:, 2]] + v[big[:, 0]])
        n01 = vn[big[:, 0]] + vn[big[:, 1]]
        n12 = vn[big[:, 1]] + vn[big[:, 2]]
        n20 = vn[big[:, 2]] + vn[big[:, 0]]
        n01 /= np.maximum(np.linalg.norm(n01, axis=1, keepdims=True), 1e-12)
        n12 /= np.maximum(np.linalg.norm(n12, axis=1, keepdims=True), 1e-12)
        n20 /= np.maximum(np.linalg.norm(n20, axis=1, keepdims=True), 1e-12)
        base = len(v)
        k = len(big)
        v = np.vstack([v, m01, m12, m20])
        vn = np.vstack([vn, n01, n12, n20])
        i01 = np.arange(base, base + k, dtype=np.int32)
        i12 = np.arange(base + k, base + 2 * k, dtype=np.int32)
        i20 = np.arange(base + 2 * k, base + 3 * k, dtype=np.int32)
        keep = t[~split]
        t = np.vstack(
            [
                keep,
                np.column_stack([big[:, 0], i01, i20]),
                np.column_stack([i01, big[:, 1], i12]),
                np.column_stack([i20, i12, big[:, 2]]),
                np.column_stack([i01, i12, i20]),
            ]
        )

    # Deduplicate exact (position, normal) pairs introduced by independent edge splits.
    v_keys = np.hstack([np.round(v * 1e4).astype(np.int64), np.round(vn * 1e3).astype(np.int64)])
    _, uniq_idx, inv = np.unique(v_keys, axis=0, return_index=True, return_inverse=True)
    return v[uniq_idx], vn[uniq_idx], inv[t].astype(np.uint32)


def solve_simulation(req, cache=_CACHE):
    """Run one linear-elastic P2 FEA simulation and return summary stats plus binary vertex fields."""
    t_start = time.perf_counter()

    # Load display geometry of the target body from raw binary file or inline lists.
    mesh_file = req.get("meshFile")
    if mesh_file:
        with open(mesh_file, "rb") as fh:
            raw = fh.read()
        meta_len = int.from_bytes(raw[:4], "little")
        meta = json.loads(raw[4 : 4 + meta_len].decode("utf-8"))
        off = 4 + meta_len
        v_bytes = meta["vertexCount"] * 3 * 4
        i_bytes = meta["indexCount"] * 4
        positions = np.frombuffer(raw, dtype=np.float32, count=meta["vertexCount"] * 3, offset=off).reshape(-1, 3).astype(np.float64)
        index = np.frombuffer(raw, dtype=np.uint32, count=meta["indexCount"], offset=off + v_bytes).astype(np.int32)
        groups = meta["groups"]
        mesh_key_base = meta.get("meshKey") or hashlib.sha256(raw[: min(len(raw), 65536)]).hexdigest()[:16]
    else:
        positions = np.asarray(req["positions"], dtype=np.float64).reshape(-1, 3)
        index = np.asarray(req["index"], dtype=np.int32).ravel()
        groups = req.get("groups") or []
        mesh_key_base = req.get("meshKey") or hashlib.sha256(positions.tobytes()[:16384]).hexdigest()[:16]

    body = int(req.get("body", 0))
    # Extract triangles and unique display vertex indices belonging to `body`.
    body_groups = [g for g in groups if int(g.get("body", 0)) == body]
    if not body_groups:
        raise ValueError(f"body {body} has no faces in the mesh")
    body_tri_indices = np.concatenate([index[int(g["start"]) : int(g["start"]) + int(g["count"])] for g in body_groups])
    body_disp_verts = np.unique(body_tri_indices)
    body_disp_pts = positions[body_disp_verts]

    quality = str(req.get("quality") or "standard")
    mesh_cache_key = (mesh_key_base, body, quality)

    def _make_mesh():
        # Build welded watertight surface of just this body.
        remap = np.full(len(positions), -1, dtype=np.int32)
        remap[body_disp_verts] = np.arange(len(body_disp_verts), dtype=np.int32)
        local_tris = remap[body_tri_indices].reshape(-1, 3)
        sverts, stris, _ = _weld_surface(body_disp_pts, local_tris)
        return build_p2_mesh(sverts, stris, quality=quality)

    mesh_data, mesh_hit = cache.get_mesh(mesh_cache_key, _make_mesh)

    mat_input = req.get("material", "PLA")
    mat = supports.material_strength(mat_input) if isinstance(mat_input, str) else {**supports.material_strength("PLA"), **mat_input}
    E_mpa = float(mat["E_mpa"])
    nu = max(0.05, min(0.47, float(mat["nu"])))
    print_settings = req.get("printSettings") or {"mode": "solid"}
    sustained = bool(print_settings.get("sustained", False))
    creep = float(mat.get("creep_factor", 1.0)) if sustained else 1.0
    yield_xy = float(mat["yield_xy_mpa"]) * creep
    brittle = bool(mat.get("brittle", False))

    clamps = req.get("clamps") or []
    forces = req.get("forces") or []
    if not clamps:
        raise ValueError("add at least one clamp to hold the part in place")
    if not forces:
        raise ValueError("add at least one force to load the part")

    warnings = []
    if mat.get("flexible"):
        warnings.append("TPU is a flexible elastomer: linear small-strain FEA cannot model large bending or buckling reliably.")

    # Match clamp nodes.
    clamp_node_sets = []
    clamp_info = []
    for cl in clamps:
        ns = _match_boundary_nodes(mesh_data, positions, index, body_groups, cl)
        clamp_node_sets.append(ns)
        clamp_info.append({"id": cl.get("id", ""), "label": cl.get("label", "Clamp"), "matchedNodes": int(len(ns))})
        if len(ns) == 0:
            warnings.append(f"Clamp '{cl.get('label', 'Clamp')}' matched no nodes on the part.")
    fixed_nodes = np.unique(np.concatenate([x for x in clamp_node_sets if len(x) > 0])) if any(len(x) > 0 for x in clamp_node_sets) else np.empty(0, dtype=np.int32)
    if len(fixed_nodes) < 3:
        raise ValueError("clamps matched fewer than 3 mesh nodes — clamp a wider face or add a second clamp")

    # Check if clamped points are nearly collinear (rigid rotation risk).
    cl_pts = mesh_data["nodes"][fixed_nodes]
    cl_centered = cl_pts - cl_pts.mean(axis=0)
    _, sv, _ = np.linalg.svd(cl_centered, full_matrices=False)
    under_constrained = len(sv) < 2 or sv[1] < 1e-3 * max(1.0, mesh_data["diag"])
    if under_constrained:
        warnings.append("Clamped area is nearly a point or line — add a second clamp or hold a wider face to prevent free rotation.")

    E_elem, E_stress, shell_note, core_ratio = _element_moduli(mesh_data, E_mpa, print_settings)
    print_sig = (
        print_settings.get("mode", "solid"),
        int(print_settings.get("walls") or 2),
        round(float(print_settings.get("lineWidth") or 0.42), 3),
        round(float(print_settings.get("infill") if print_settings.get("infill") is not None else 15.0), 1),
    )
    clamp_hash = hashlib.sha256(fixed_nodes.tobytes()).hexdigest()[:16]
    factor_key = (mesh_cache_key, round(E_mpa, 2), round(nu, 4), print_sig, clamp_hash)

    ndof = 3 * len(mesh_data["nodes"])
    if ndof > MAX_DOF:
        raise ValueError(f"mesh exceeded DOF cap ({ndof} > {MAX_DOF})")

    def _build_factor():
        K, asm_s = _assemble_stiffness(mesh_data, E_elem, nu)
        t_f0 = time.perf_counter()
        fixed_dofs = np.concatenate([3 * fixed_nodes, 3 * fixed_nodes + 1, 3 * fixed_nodes + 2])
        free = np.ones(ndof, dtype=bool)
        free[fixed_dofs] = False
        free_idx = np.nonzero(free)[0]
        Kff = K[free_idx][:, free_idx].tocsc()
        if under_constrained:
            reg = 1e-8 * float(np.median(np.maximum(Kff.diagonal(), 1.0)))
            Kff = Kff + sp.diags(np.full(len(free_idx), reg), format="csc")
        lu = spla.splu(Kff)
        return {"lu": lu, "free_idx": free_idx, "asm_s": asm_s, "fac_s": time.perf_counter() - t_f0}

    fac_data, fac_hit = cache.get_factor(factor_key, _build_factor)
    lu = fac_data["lu"]
    free_idx = fac_data["free_idx"]

    # Subdivide long display triangles so planar bars/shells bend smoothly and show continuous stress gradients.
    include_fields = bool(req.get("includeFields", True))
    if include_fields:
        max_disp_edge = max(3.5, mesh_data["diag"] / 30.0)
        sim_surf_pts, sim_surf_norms, sim_surf_tris = _subdivide_display_surface(positions, index, body_groups, max_disp_edge)
    else:
        sim_surf_pts = body_disp_pts
        sim_surf_norms = None
        sim_surf_tris = None

    # Solve each force independently via super-fast triangular back-solve (~10-50 ms each!)
    # so the browser can scale any individual force magnitude live at 60 fps!
    t_solve0 = time.perf_counter()
    nn = len(mesh_data["nodes"])
    per_force_U = []
    per_force_sig_q = []
    per_force_disp_v = []
    per_force_sig_v = []
    force_info = []

    for fc in forces:
        ns = _match_boundary_nodes(mesh_data, positions, index, body_groups, fc)
        vec = np.asarray(fc.get("vector") or [0.0, 0.0, -10.0], dtype=np.float64)
        force_info.append({"id": fc.get("id", ""), "label": fc.get("label", "Force"), "matchedNodes": int(len(ns)), "magnitudeN": round(float(np.linalg.norm(vec)), 3)})
        if len(ns) == 0:
            warnings.append(f"Force '{fc.get('label', 'Force')}' matched no nodes on the part.")
            U_k = np.zeros((nn, 3), dtype=np.float64)
            sig_q_k = np.zeros((len(mesh_data["vols"]), 4, 6), dtype=np.float64)
            node_sig_k = np.zeros((nn, 6), dtype=np.float64)
        else:
            f_vec = np.zeros(ndof, dtype=np.float64)
            per = vec / len(ns)
            f_vec[3 * ns] += per[0]
            f_vec[3 * ns + 1] += per[1]
            f_vec[3 * ns + 2] += per[2]
            u_full = np.zeros(ndof, dtype=np.float64)
            u_full[free_idx] = lu.solve(f_vec[free_idx])
            U_k = u_full.reshape(nn, 3)
            _, sig_q_k = _compute_tet_stress(mesh_data, U_k, E_stress, nu)
            node_sig_k = _recover_nodal_stress(mesh_data, sig_q_k)
        per_force_U.append(U_k)
        per_force_sig_q.append(sig_q_k)
        if include_fields:
            dv, sv = _interpolate_to_display(mesh_data, sim_surf_pts, U_k, node_sig_k)
            per_force_disp_v.append(dv)
            per_force_sig_v.append(sv)

    solve_s = time.perf_counter() - t_solve0

    # Combined response for current force magnitudes.
    U_tot = sum(per_force_U)
    sig_q_tot = sum(per_force_sig_q)
    vols = mesh_data["vols"]
    flat_sig = sig_q_tot.reshape(-1, 6)
    flat_v = np.repeat(vols * 0.25, 4)
    eff_q = _effective_stress(flat_sig, brittle=brittle)

    order_s = np.argsort(eff_q)
    cumv = np.cumsum(flat_v[order_s]) / max(1e-12, float(flat_v.sum()))
    p995_eff = float(eff_q[order_s[min(len(order_s) - 1, int(np.searchsorted(cumv, 0.995)))]])
    p95_eff = float(eff_q[order_s[min(len(order_s) - 1, int(np.searchsorted(cumv, 0.95)))]])
    peak_idx_flat = int(np.argmax(eff_q))
    peak_eff = float(eff_q[peak_idx_flat])
    peak_tet = peak_idx_flat // 4
    peak_at = mesh_data["centroids"][peak_tet].tolist()

    # Always report true FEA-node maximum deflection so coarse flat faces never under-report mid-span bending.
    u_mag = np.linalg.norm(U_tot, axis=1)
    mi = int(np.argmax(u_mag))
    max_deflection = float(u_mag[mi])
    max_deflection_at = mesh_data["nodes"][mi].tolist()

    # Snap peak stress callout onto the subdivided visible surface and record its displacement vector.
    peak_disp = U_tot[mesh_data["tets10"][peak_tet, 0]].tolist()
    if include_fields and len(per_force_sig_v) > 0 and len(sim_surf_pts) > 0:
        sig_v_tot = sum(per_force_sig_v)
        eff_v_tot = _effective_stress(sig_v_tot, brittle=brittle)
        surf_peak_i = int(np.argmax(eff_v_tot))
        surf_peak_at = sim_surf_pts[surf_peak_i].tolist()
        disp_v_tot = sum(per_force_disp_v)
        peak_disp = disp_v_tot[surf_peak_i].tolist()
    else:
        surf_peak_at = peak_at

    # Singularity check: isolated sharp re-entrant corners blow up peak stress while p99.5 stays converged.
    ratio_peak_p995 = peak_eff / max(p995_eff, 1e-6)
    singularity_suspected = ratio_peak_p995 > 2.2 and peak_eff > max(3.0, 0.12 * yield_xy)
    if singularity_suspected:
        warnings.append(
            f"Localized peak ({peak_eff:.1f} MPa vs 99.5th percentile {p995_eff:.1f} MPa) sits at a sharp corner or clamp edge — add a fillet rather than chasing raw mesh peak."
        )

    # Use p99.5 as the singularity-robust design stress (and report peak beside it).
    design_stress = p995_eff if singularity_suspected else max(p995_eff, float(np.percentile(eff_q, 99.8)))
    sf_xy = yield_xy / design_stress if design_stress > 1e-6 else 99.0

    # Print orientation ranking by interlayer tension + shear.
    printed_normal = print_settings.get("layerNormal")
    orientations = _rank_orientations(sig_q_tot, vols, mat, sustained, printed_normal=printed_normal)
    # Current orientation safety factor (first matching Z-up or Printed pose).
    current_orient = next((o for o in orientations if o["label"] == "Printed pose"), None) or next((o for o in orientations if o["label"].startswith("Z-up")), None)
    best_orient = orientations[0] if orientations else None
    effective_sf = min(sf_xy, current_orient["safetyFactor"]) if current_orient else sf_xy
    limiting_mode = "interlayer bond" if (current_orient and current_orient["safetyFactor"] < sf_xy) else ("max principal tension" if brittle else "von Mises yield")
    effective_limit = yield_xy

    limits = req.get("limits") or {}
    max_def_limit = float(limits.get("maxDeflectionMm") or max(0.5, round(mesh_data["diag"] * 0.01, 2)))
    req_sf = float(limits.get("requiredSafetyFactor") or 2.0)

    # Suggest a clean default visual exaggeration scale (~5% of part diagonal, clamped [1, 80]).
    auto_exaggerate = 1.0 if max_deflection <= 1e-6 else max(1.0, min(80.0, round((0.055 * mesh_data["diag"]) / max_deflection, 1)))

    result = {
        "ok": True,
        "body": body,
        "quality": quality,
        "material": {
            "id": mat_input if isinstance(mat_input, str) else mat.get("name", "Custom"),
            "name": mat["name"],
            "E_mpa": E_mpa,
            "nu": nu,
            "yieldXyMpa": round(yield_xy, 2),
            "yieldZMpa": round(float(mat["yield_z_mpa"]) * creep, 2) if mat.get("yield_z_mpa") else None,
            "limitMpa": round(effective_limit, 2),
            "brittle": brittle,
            "printed": bool(mat.get("printed", True)),
            "sustained": sustained,
            "notes": mat.get("notes", ""),
        },
        "printModel": {
            "mode": print_settings.get("mode", "solid"),
            "note": shell_note,
            "coreRatio": round(core_ratio, 3),
        },
        "metrics": {
            "maxDeflectionMm": round(max_deflection, 4),
            "maxDeflectionAt": [round(x, 3) for x in max_deflection_at],
            "p995StressMpa": round(p995_eff, 3),
            "p95StressMpa": round(p95_eff, 3),
            "peakStressMpa": round(peak_eff, 3),
            "designStressMpa": round(design_stress, 3),
            "peakAt": [round(x, 3) for x in surf_peak_at],
            "peakDisp": [round(float(x), 4) for x in peak_disp],
            "singularitySuspected": singularity_suspected,
            "safetyFactor": round(min(99.0, effective_sf), 2),
            "safetyFactorXy": round(min(99.0, sf_xy), 2),
            "limitingMode": limiting_mode,
            "overloadedPct": round(max(0.0, (1.0 / max(effective_sf, 1e-6) - 1.0) * 100.0), 1),
            "yieldsAtScale": round(effective_sf, 3),
            "maxDeflectionLimitMm": max_def_limit,
            "requiredSafetyFactor": req_sf,
            "deflectionPass": max_deflection <= max_def_limit,
            "strengthPass": effective_sf >= req_sf,
            "autoExaggerate": auto_exaggerate,
        },
        "orientations": orientations,
        "bestOrientation": best_orient,
        "clamps": clamp_info,
        "forces": force_info,
        "warnings": warnings,
        "meshStats": {
            "tets": int(len(mesh_data["tets10"])),
            "nodes": int(nn),
            "dofs": int(ndof),
            "hMm": round(float(mesh_data["h"]), 3),
            "diagMm": round(float(mesh_data["diag"]), 2),
            "displayVertices": int(len(body_disp_verts)),
            "meshHit": mesh_hit,
            "factorHit": fac_hit,
            "meshMs": round(mesh_data["mesh_s"] * 1000.0, 1),
            "assembleMs": round(fac_data["asm_s"] * 1000.0, 1),
            "factorMs": round(fac_data["fac_s"] * 1000.0, 1),
            "solveMs": round(solve_s * 1000.0, 1),
            "totalMs": round((time.perf_counter() - t_start) * 1000.0, 1),
        },
    }

    if include_fields and sim_surf_norms is not None and sim_surf_tris is not None:
        # Pack subdivided smooth surface mesh + per-force displacements and stress tensors.
        disp_stack = np.stack(per_force_disp_v, axis=0).astype(np.float32)  # (F, V_sim, 3)
        sig_stack = np.stack(per_force_sig_v, axis=0).astype(np.float32)  # (F, V_sim, 6)
        result["fields"] = {
            "vertexCount": int(len(sim_surf_pts)),
            "triangleCount": int(len(sim_surf_tris)),
            "forceCount": int(len(forces)),
            "positionsB64": base64.b64encode(sim_surf_pts.astype(np.float32).tobytes()).decode("ascii"),
            "normalsB64": base64.b64encode(sim_surf_norms.astype(np.float32).tobytes()).decode("ascii"),
            "indicesB64": base64.b64encode(sim_surf_tris.astype(np.uint32).tobytes()).decode("ascii"),
            "displacementsB64": base64.b64encode(disp_stack.tobytes()).decode("ascii"),
            "stressesB64": base64.b64encode(sig_stack.tobytes()).decode("ascii"),
        }

    return result


def _run_worker():
    """Persistent JSON-lines FEA worker: reads one request JSON per line from stdin, writes one response JSON per line."""
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("cmd") == "ping":
                resp = {"id": req_id, "ok": True, "pong": True}
            else:
                resp = solve_simulation(req)
                resp["id"] = req_id
        except Exception as e:
            resp = {"id": req_id, "ok": False, "error": f"{type(e).__name__}: {e}"}
        sys.stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    if "--worker" in sys.argv:
        _run_worker()
    else:
        data = json.loads(sys.stdin.read())
        sys.stdout.write(json.dumps(solve_simulation(data), separators=(",", ":")) + "\n")
        sys.stdout.flush()

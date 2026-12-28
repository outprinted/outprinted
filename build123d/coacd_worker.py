# Warm worker that makes a solid's mesh into the convex pieces MuJoCo meets it by (JSON-lines over stdio), one ask at a
# time. src/cad/physics/decompose.ts starts several, on demand alone: an ordinary CAD build never runs one.
import base64
import json
import sys
import traceback

import coacd
import numpy as np

# How far the mesh that is split may stray from the one on screen, as a share of the solid's size, and between what (mm).
# What is split is a tenth of the triangles then, and the pieces stand off the part by more than this in any case.
THIN = 0.002
THIN_FROM, THIN_TO = 0.05, 0.25
# No piece need be truer than this (mm): a knurled insert of 5 mm would take longer than all of what it is melted into.
TRUE = 0.3
# The corners a piece may have: with fewer, one of a round foot or a rim falls millimeters short of it.
CORNERS = 200


def _signed_volume(verts, faces):
    if len(faces) == 0:
        return 0.0
    a, b, c = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    return abs(float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum()) / 6.0)


def _size(verts):
    return max(1e-6, float(np.ptp(verts, axis=0).max()))


def _welded(verts, faces):
    """The same mesh with one corner where the one on screen has another for each side of a crease, which leaves it open there."""
    at, name = np.unique(verts, axis=0, return_inverse=True)
    f = name.reshape(-1)[faces]
    return at.astype(np.float64), f[(f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 2] != f[:, 0])]


def _normals(corners):
    c = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    return c, np.linalg.norm(c, axis=1)


def _thinned(verts, faces, tol):
    """
    A closed mesh with as few triangles as stay within about `tol` of it: its edges are drawn together to a point, those
    that move the surface least first (Garland and Heckbert's quadrics). Each pass takes every edge that is the best of
    all that share a triangle with it, so that the whole pass is one step of numpy. A mesh that is not closed is let be.
    """
    v, f, n = verts.copy(), faces.astype(np.int64), len(verts)
    c, length = _normals(v[f])
    unit = c / np.maximum(length, 1e-12)[:, None]
    plane = np.concatenate([unit, -np.einsum("ij,ij->i", unit, v[f[:, 0]])[:, None]], axis=1)
    quad = np.zeros((n, 4, 4))
    for i in range(3):
        np.add.at(quad, f[:, i], np.einsum("ij,ik->ijk", plane, plane))
    refused = np.zeros(0, np.int64)
    first = True
    while True:
        e = np.sort(np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), axis=1)
        keys, sides = np.unique(e[:, 0] * n + e[:, 1], return_counts=True)
        if first and (sides != 2).any():
            return verts, faces
        first = False
        a, b = keys // n, keys % n
        # Where each edge would be drawn to: an end, its middle, or the point nearest to every plane it has been part of.
        q = quad[a] + quad[b]
        middle, long = (v[a] + v[b]) / 2, np.linalg.norm(v[a] - v[b], axis=1)
        best = middle.copy()
        solid = np.abs(np.linalg.det(q[:, :3, :3])) > 1e-3
        if solid.any():
            best[solid] = np.linalg.solve(q[solid][:, :3, :3], -q[solid][:, :3, 3][:, :, None])[:, :, 0]
        far = np.linalg.norm(best - middle, axis=1) > long
        best[far] = middle[far]
        spots = np.stack([v[a], v[b], middle, best])
        flat = np.concatenate([spots, np.ones((*spots.shape[:2], 1))], axis=2)
        costs = np.einsum("sij,ijk,sik->si", flat, q, flat)
        pick = costs.argmin(axis=0)
        cost = np.maximum(costs[pick, np.arange(len(a))], 0.0)
        open_to = np.flatnonzero((cost <= tol * tol) & ~np.isin(keys, refused))
        if not len(open_to):
            break
        # On a flat face all cost nothing: the shortest go first there, so that it does not end in slivers.
        order = np.argsort(cost[open_to] / (tol * tol) + 1e-3 * long[open_to] / long.max(), kind="stable")
        rank = np.full(len(a), len(a) + 1)
        rank[open_to[order]] = np.arange(len(open_to))
        low = np.full(n, len(a) + 1)
        np.minimum.at(low, a, rank)
        np.minimum.at(low, b, rank)
        near = low[f].min(axis=1)
        for i in range(3):
            np.minimum.at(low, f[:, i], near)
        take = open_to[(rank[open_to] == low[a[open_to]]) & (rank[open_to] == low[b[open_to]])]
        to = spots[pick[take], take]
        owner = np.full(n, -1)
        owner[a[take]] = owner[b[take]] = np.arange(len(take))
        # An edge whose ends share more corners than the two across from it would pinch the surface shut.
        u, w = np.concatenate([a, b]), np.concatenate([b, a])
        mine = owner[u] >= 0
        pair, times = np.unique(owner[u[mine]] * n + w[mine], return_counts=True)
        bad = np.bincount(pair[times == 2] // n, minlength=len(take)) != 2
        # And one that turns a triangle over would fold it.
        moved = v.copy()
        moved[a[take]] = moved[b[take]] = to
        own = owner[f]
        touched = (own >= 0).any(axis=1)
        g, own = f[touched], own[touched]
        gone = np.zeros(len(g), bool)
        for i, j in ((0, 1), (1, 2), (2, 0)):
            gone |= (own[:, i] >= 0) & (own[:, i] == own[:, j])
        (was, was_long), (now, now_long) = _normals(v[g]), _normals(moved[g])
        over = ~gone & ((np.einsum("ij,ij->i", was, now) < 0.2 * was_long * now_long) | (now_long < 1e-9))
        bad[np.unique(own.max(axis=1)[over])] = True
        refused = np.concatenate([refused, keys[take[bad]]])
        take, to = take[~bad], to[~bad]
        if not len(take):
            continue
        ta, tb = a[take], b[take]
        v[ta] = to
        quad[ta] += quad[tb]
        name = np.arange(n)
        name[tb] = ta
        # What was refused is looked at again once anything of it has changed.
        changed = np.zeros(n, bool)
        changed[ta] = changed[tb] = True
        refused = refused[~(changed[refused // n] | changed[refused % n])]
        f = name[f]
        f = f[(f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 2] != f[:, 0])]
    used, f = np.unique(f, return_inverse=True)
    return v[used], f.reshape(-1, 3)


def _split(verts, faces, threshold, most):
    """The convex pieces of a mesh. One that CoACD cannot take as it is, being open somewhere, it makes whole for itself first."""
    asked = {"threshold": threshold, "max_convex_hull": most, "mcts_iterations": 40, "mcts_max_depth": 3, "resolution": 1000, "decimate": True, "max_ch_vertex": CORNERS, "seed": 42}
    mesh = coacd.Mesh(verts, faces.astype(np.int32))
    try:
        parts = coacd.run_coacd(mesh, preprocess_mode="off", **asked)
    except Exception:
        parts = []
    return parts or coacd.run_coacd(mesh, preprocess_mode="auto", preprocess_resolution=35, **asked)


def _packed(verts, faces):
    v, f = np.ascontiguousarray(verts, dtype=np.float32), np.ascontiguousarray(faces, dtype=np.uint32)
    return {"vertsB64": base64.b64encode(v.tobytes()).decode("ascii"), "facesB64": base64.b64encode(f.tobytes()).decode("ascii"), "vertCount": len(v), "triCount": len(f)}


def _answer(ask):
    """The mesh in `ask`, with `thin` made ready to be split: welded, and in fewer triangles. Without, its pieces."""
    verts = np.frombuffer(base64.b64decode(ask["vertsB64"]), dtype=np.float32).reshape(-1, 3)
    faces = np.frombuffer(base64.b64decode(ask["facesB64"]), dtype=np.uint32).reshape(-1, 3).astype(np.int64)
    if ask.get("thin"):
        verts, faces = _welded(verts, faces)
        return _packed(*_thinned(verts, faces, min(THIN_TO, max(THIN_FROM, THIN * _size(verts)))))
    verts = verts.astype(np.float64)
    volume = _signed_volume(verts, faces)
    # CoACD counts in halves of the solid's size, and takes 1 at most.
    threshold = min(1.0, max(float(ask["threshold"]), TRUE / (_size(verts) / 2)))
    hulls = [(np.asarray(v), np.asarray(f, dtype=np.int64)) for v, f in _split(verts, faces, threshold, int(ask["most"])) if len(v) >= 4 and len(f) >= 4]
    return {"hulls": [_packed(v, f) for v, f in hulls], "volumeRatio": round(sum(_signed_volume(v, f) for v, f in hulls) / volume, 4) if volume > 1e-6 else 1.0}


def main():
    coacd.set_log_level("error")
    for raw in sys.stdin:
        if not raw.strip():
            continue
        try:
            out = {"ok": True, "result": _answer(json.loads(raw))}
        except Exception as e:
            out = {"ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()}
        sys.stdout.write(json.dumps(out, separators=(",", ":")) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()

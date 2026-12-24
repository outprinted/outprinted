# Persistent warm CoACD convex-decomposition worker (JSON-lines over stdio) for MuJoCo collision meshes.
# Runs lazily on demand — never invoked during ordinary CAD builds.
import base64
import json
import sys
import time
import traceback

import coacd
import numpy as np

COACD_VERSION = "1.0.14"


def _signed_volume(verts, faces):
    if len(faces) == 0:
        return 0.0
    a, b, c = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    return abs(float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum()) / 6.0)


def _decompose_one(item):
    t0 = time.perf_counter()
    v_bytes = base64.b64decode(item["vertsB64"])
    f_bytes = base64.b64decode(item["facesB64"])
    verts = np.frombuffer(v_bytes, dtype=np.float32).reshape(-1, 3).astype(np.float64)
    faces = np.frombuffer(f_bytes, dtype=np.uint32).reshape(-1, 3).astype(np.int32)
    threshold = float(item.get("threshold", 0.02))
    max_hulls = int(item.get("maxConvexHull", 32))
    seed = int(item.get("seed", 42))

    orig_vol = _signed_volume(verts, faces)
    coacd.set_log_level("error")
    used_preprocess = "off"
    try:
        parts = coacd.run_coacd(
            coacd.Mesh(verts, faces),
            threshold=threshold,
            max_convex_hull=max_hulls,
            preprocess_mode="off",
            mcts_iterations=40,
            mcts_max_depth=3,
            resolution=1000,
            decimate=True,
            max_ch_vertex=48,
            seed=seed,
        )
        if not parts:
            raise RuntimeError("CoACD returned zero hulls with preprocess_mode='off'")
    except Exception:
        used_preprocess = "auto"
        parts = coacd.run_coacd(
            coacd.Mesh(verts, faces),
            threshold=threshold,
            max_convex_hull=max_hulls,
            preprocess_mode="auto",
            preprocess_resolution=35,
            mcts_iterations=40,
            mcts_max_depth=3,
            resolution=1000,
            decimate=True,
            max_ch_vertex=48,
            seed=seed,
        )

    hulls = []
    hull_vol_sum = 0.0
    for pv, pf in parts:
        pv32 = np.ascontiguousarray(pv, dtype=np.float32)
        pf32 = np.ascontiguousarray(pf, dtype=np.uint32)
        if len(pv32) < 4 or len(pf32) < 4:
            continue
        hull_vol_sum += _signed_volume(pv32.astype(np.float64), pf32.astype(np.int32))
        hulls.append(
            {
                "vertsB64": base64.b64encode(pv32.tobytes()).decode("ascii"),
                "facesB64": base64.b64encode(pf32.tobytes()).decode("ascii"),
                "vertCount": int(len(pv32)),
                "triCount": int(len(pf32)),
            }
        )

    vol_ratio = round(hull_vol_sum / max(orig_vol, 1e-6), 4) if orig_vol > 1e-6 else 1.0
    return {
        "key": item["key"],
        "hulls": hulls,
        "version": COACD_VERSION,
        "preprocess": used_preprocess,
        "volumeRatio": vol_ratio,
        "ms": round((time.perf_counter() - t0) * 1000.0, 1),
    }


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            items = req.get("items") or []
            results = [_decompose_one(it) for it in items]
            out = {"id": req.get("id"), "ok": True, "results": results}
        except Exception as e:
            out = {"id": req.get("id"), "ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()}
        sys.stdout.write(json.dumps(out, separators=(",", ":")) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()

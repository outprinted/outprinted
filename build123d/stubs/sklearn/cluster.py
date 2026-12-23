# cKDTree-backed DBSCAN for build123d.brep_from_stl without shipping scikit-learn.
import numpy as np
from scipy.spatial import cKDTree


class DBSCAN:
    def __init__(self, eps: float = 0.5, min_samples: int = 5, metric: str = "euclidean") -> None:
        self.eps = float(eps)
        self.min_samples = int(min_samples)
        self.metric = metric
        self.labels_: np.ndarray = np.empty(0, dtype=np.int64)

    def fit(self, X: object) -> "DBSCAN":
        arr = np.asarray(X, dtype=np.float64)
        n = len(arr)
        labels = np.full(n, -1, dtype=np.int64)
        if n == 0:
            self.labels_ = labels
            return self
        if self.metric == "cosine":
            norms = np.linalg.norm(arr, axis=1, keepdims=True)
            norms = np.where(norms == 0, 1.0, norms)
            pts = arr / norms
            radius = float(np.sqrt(max(0.0, 2.0 * self.eps)))
        else:
            pts = arr
            radius = self.eps
        neighbors = cKDTree(pts).query_ball_point(pts, radius)
        core = [len(nb) >= self.min_samples for nb in neighbors]
        cluster = 0
        for i in range(n):
            if labels[i] != -1 or not core[i]:
                continue
            labels[i] = cluster
            queue = list(neighbors[i])
            head = 0
            while head < len(queue):
                j = int(queue[head])
                head += 1
                if labels[j] == -1:
                    labels[j] = cluster
                    if core[j]:
                        queue.extend(int(k) for k in neighbors[j] if labels[k] == -1)
            cluster += 1
        self.labels_ = labels
        return self

// Rays cast at triangles on the CPU (compute/kinds.hpp), backed by the unified Bvh.
#include "compute/kinds.hpp"

#include <oneapi/tbb/parallel_for.h>

#include <algorithm>
#include <cstddef>

namespace cadeng {

RayScene::RayScene(std::span<const double> corners) : bvh_(corners) {}

void RayScene::hits(const Point3& o, const Point3& d, double near, double far, std::vector<Hit>& out) const { bvh_.ray_hits(o, d, near, far, out); }

bool RayScene::any(const Point3& o, const Point3& d, double near, double far, const std::function<bool(std::uint32_t)>& match) const {
    return bvh_.ray_any(o, d, near, far, match);
}

void RayScene::cast(std::span<const Ray> rays, std::vector<Hit>& out, std::vector<std::size_t>& ends) const {
    // On the job's threads, a run of rays each, put together in their order.
    constexpr std::size_t RUN = 256;
    std::vector<std::vector<Hit>> runs((rays.size() + RUN - 1) / RUN);
    ends.resize(rays.size());
    tbb::parallel_for(std::size_t(0), runs.size(), [&](std::size_t r) {
        std::vector<Hit> one;
        for (std::size_t i = r * RUN; i < std::min(rays.size(), (r + 1) * RUN); ++i) {
            bvh_.ray_hits(rays[i].origin, rays[i].direction, rays[i].near, rays[i].far, one);
            runs[r].insert(runs[r].end(), one.begin(), one.end());
            ends[i] = one.size();
        }
    });
    out.clear();
    for (const std::vector<Hit>& run : runs) out.insert(out.end(), run.begin(), run.end());
    for (std::size_t i = 0, at = 0; i < rays.size(); ++i) ends[i] = at += ends[i];
}

}  // namespace cadeng

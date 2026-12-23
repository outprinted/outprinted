import type { ParsedMesh } from "./mesh/triangles";
import { objects } from "./mesh/names";
import { after } from "./jobs";
import { cadJob } from "./jobs.testing";
import { box } from "./mesh/mesh.testing";

/**
 * For the box's tests (src/engine/build/box.testing.ts `Geometry`): the
 * geometry they ask a box for, CAD's jobs — a 10 × 20 × 30 mm red box, its
 * viewport's mesh made as bytes, and what the box holds under a key
 * measured as a setting of the sweep is, its volume and bodies and,
 * measured again, its triangles, all its half of the engine's.
 */
export const CAD_GEOMETRY = {
  cube: box([0, 0, 0], [10, 20, 30], "#ff0000"),
  bytes: (mesh: ParsedMesh | null) => after("meshBytes", mesh as ParsedMesh),
  bytesHere: (mesh: ParsedMesh) => cadJob("meshBytes", mesh),
  weigh: (key: string) => after("measureSetting", objects(key), "weighed"),
  count: (key: string) => after("measureSetting", objects(key), "counted"),
};

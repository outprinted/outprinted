import * as THREE from "three";
import { compose, inverse, moved, posedBy } from "../../../cad/moves";
import type { DeclaredStudy, Studies } from "../../../cad/study/types";
import type { BuildMesh } from "../mesh";
import type { Work } from "../spread";

/**
 * The part in the state a study is about: a lever against its stop, a lid
 * open. The study is of the part as it stands then, so the mesh itself is
 * moved, and all that is worked out from it, the cut, the edges, where a name
 * stands, needs to know nothing of motions.
 */

/** Each solid's move, by its place in the build; undefined for one that stays. */
type Moves = ReadonlyArray<readonly number[] | undefined>;

/** How the part got into its state: each solid's move back from it, at a share of the way there. */
export type Coming = (share: number) => Moves;

const scaled = (values: Readonly<Record<string, number>>, share: number) => Object.fromEntries(Object.entries(values).map(([name, v]) => [name, v * share]));

/** `mesh` with the part in the study's state, and how it comes there from rest; as it is, where the study is of it at rest. */
export function* posed(mesh: BuildMesh, { motions: values }: Pick<DeclaredStudy, "motions">, motions: Studies["motions"]): Work<{ mesh: BuildMesh; coming?: Coming }> {
  const to = values ? posedBy(motions, values) : [];
  if (!to.some(Boolean)) return { mesh };
  const { geometry, groups } = mesh;
  const index = geometry.getIndex()!.array;
  const [at, facing] = [geometry.getAttribute("position").array.slice(), geometry.getAttribute("normal").array.slice()];
  // A point is one solid's alone, met once for each of its triangles.
  const done = new Uint8Array(at.length / 3);
  for (const { body, start, count } of groups) {
    const move = to[body];
    if (!move) continue;
    yield;
    const turn = [...move];
    turn[3] = turn[7] = turn[11] = 0;
    for (let i = start; i < start + count; i++) {
      const v = index[i]!;
      if (done[v]) continue;
      done[v] = 1;
      at.set(moved(move, [at[3 * v]!, at[3 * v + 1]!, at[3 * v + 2]!]), 3 * v);
      facing.set(moved(turn, [facing[3 * v]!, facing[3 * v + 1]!, facing[3 * v + 2]!]), 3 * v);
    }
  }
  const stands = new THREE.BufferGeometry();
  stands.setAttribute("position", new THREE.BufferAttribute(at, 3));
  stands.setAttribute("normal", new THREE.BufferAttribute(facing, 3));
  stands.setIndex(geometry.getIndex());
  stands.userData = geometry.userData;
  const back = to.map((m) => m && inverse(m));
  return {
    mesh: { ...mesh, geometry: stands },
    coming: (share) => {
      const now = posedBy(motions, scaled(values!, share));
      return back.map((b, k) => b && (now[k] ? compose(now[k], b) : b));
    },
  };
}

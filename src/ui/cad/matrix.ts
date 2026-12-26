import * as THREE from "three";

/** A move (cad/moves.ts: 3×4, row by row) as three.js wants it, into `into` where one is kept to be written over. */
export const matrixOf = (m: readonly number[], into = new THREE.Matrix4()): THREE.Matrix4 =>
  into.set(m[0]!, m[1]!, m[2]!, m[3]!, m[4]!, m[5]!, m[6]!, m[7]!, m[8]!, m[9]!, m[10]!, m[11]!, 0, 0, 0, 1);

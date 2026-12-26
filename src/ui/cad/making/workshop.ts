import * as THREE from "three";
import type { ToolKind } from "../../../cad/making/types";

/**
 * The workshop a part is made in, as the Build it tab draws it: a bench, the
 * machines on it, and the tools in the hand. Everything that moves is posed
 * by a number (`pose`), never by the clock: the same number gives the same
 * picture, so the timeline can be dragged both ways. mm, z up, the bench's
 * top at z = 0 and the middle of its mat at 0, 0.
 */

/** A thing in the workshop that is let go of with the scene. */
export interface Prop3 {
  readonly object: THREE.Object3D;
  dispose(): void;
}

export interface Bench extends Prop3 {
  /** The mat's half-width and half-depth: what is put together stands on it, and what is gathered lies round it. */
  readonly mat: [number, number];
  /** Where a machine stands, at the bench's left and facing the way the bench does: the place of its `object`. */
  readonly machine: THREE.Vector3;
}

/**
 * A machine at work: `pose(p)` shows it at `p` of its job, 0 to 1, what it
 * makes growing with it. Its `object` stands on the floor by its right side,
 * the one that faces the bench, so any machine goes to the same place. What
 * of its housing is between the eye and the work fades as the eye comes near.
 */
export interface Machine extends Prop3 {
  /** All it takes up, in `object`'s coordinates, for the camera to frame. */
  readonly box: THREE.Box3;
  /** Where it works, in `object`'s coordinates: what the camera comes near to. */
  readonly work: THREE.Box3;
  /** What it makes, in the load's own coordinates: its `matrixWorld` says where each piece lies once it is made. Hidden once the pieces themselves take over. */
  readonly made: THREE.Object3D;
  /** How high the layers it is drawn in are, mm, where it is made in layers. */
  readonly layer?: number;
  pose(p: number): void;
}

/** What a printer prints: the plate's pieces as they lie on it, in the plate's coordinates (its corner at 0, 0), one geometry with its colors. */
export interface PlateLoad {
  geometry: THREE.BufferGeometry;
  /** The plate's width and depth, mm. */
  bed: [number, number];
  layerMm: number;
  color: string;
}

/** What a laser, a mill or a press makes: one piece, lying as it is made, its lowest point at z = 0 and its middle at 0, 0. */
export interface PieceLoad {
  geometry: THREE.BufferGeometry;
  color: string;
}

/** A tool in the hand: what it works on at the origin, its shaft along +z. `pose(turns)` shows it turned that far, clockwise as whoever holds it sees it. */
export interface HandTool extends Prop3 {
  readonly kind: ToolKind;
  pose(turns: number): void;
}

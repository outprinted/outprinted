import { IDENTITY } from "../moves";
import type { ParsedMesh } from "./triangles";

/** Symbolic handles referencing build meshes already held on disk by the native engine. */
export type Held =
  /** The triangles of the objects held under `key`, as one mesh, those held aside left out; with `object`, only that object of a render made apart (the app's runner.ts), counted over those built and then those aside. */
  | { held: "output"; key: string; object?: number }
  /** Several as one, in order: a piece made of several solids, the far ends of an assembly's pieces. */
  | { held: "joined"; of: Held[] }
  /** One moved rigidly, by a 3×4 matrix, row by row, its last column the move: a piece of an exact build pulled apart. */
  | { held: "placed"; of: Held; matrix: number[] };

/** Each object held under `key`, in the file's order: those built, and with `all` those held aside after them too (an exact build's bought parts). */
export interface HeldObjects {
  held: "objects";
  key: string;
  all?: true;
}

/** What a job is sent of a mesh, by what it takes: a mesh named (`Held`), and a list of meshes as a build's objects (`HeldObjects`); the pairs a box half's jobs are typed by where they are asked (the core's `boxJobs`). */
export type MeshNames = [ParsedMesh, Held] | [ParsedMesh[], HeldObjects];


/** The objects held under `key`, as a mesh. */
export const output = (key: string, object?: number): Held => (object === undefined ? { held: "output", key } : { held: "output", key, object });

/** Each object held under `key`; with `all`, those held aside after them too. */
export const objects = (key: string, all = false): HeldObjects => (all ? { held: "objects", key, all: true } : { held: "objects", key });

/** One moved rigidly by `matrix` (3×4, row by row): the one itself where it is the identity. */
export const placed = (of: Held, matrix: number[]): Held => (matrix.every((v, i) => v === IDENTITY[i]) ? of : { held: "placed", of, matrix });

/** One moved by `by`, mm. */
export const moved = (of: Held, by: readonly number[]): Held => placed(of, [1, 0, 0, by[0], 0, 1, 0, by[1], 0, 0, 1, by[2]]);

/** Several as one: the one itself where there is one. */
export const joined = (of: Held[]): Held => (of.length === 1 ? of[0] : { held: "joined", of });

/** 80-byte STL header identifying the app and modeling language. */
export const stlHeader = (app: string, language: string): string => `${app} ${language} engine`;

/** Default sRGB gray written for uncolored triangles in exported meshes, as the engine writes it (engine/core/mesh.hpp BARE_HEX). */
export const BARE_HEX = "#c8ccd4";

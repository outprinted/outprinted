import type { MountedHost } from "../host";
import type { Moments } from "../moves";
import type { MotionRange, PartEntry } from "../shared";

/**
 * A study: what the part does as one thing about it changes (the pressure in
 * it, the load on it, the water it is filled with), worked out by a function
 * of its program (`@study`, build123d/studies.py) at each of `at` as the part
 * is built. The page draws between those, so its slider answers at once, and
 * every number on screen is one the program's own formulas gave.
 */

export interface StudyValue {
  /** Its key in what the function returns. */
  key: string;
  label: string;
  unit: string;
  /** What it is at each of the study's `at`; null where the function gave none. */
  values: Array<number | null>;
  /** The piece it is of, by what the person knows it as: its row and the piece in the section are drawn in one color. */
  part?: string;
  /** That piece's solids, by their places in the build's mesh with its bought parts (`GET …/making/mesh/<build>`). */
  solids?: number[];
  /** The place on that piece the value is at, mm, which its label stands on; where the program says none, wherever the piece has room for it. */
  spot?: [number, number, number];
  /** Where it must stay: over it, or under it, is a fault. `label` says what the limit is. */
  limit?: { value: number; label: string; side: "max" | "min" };
  /** The value the study is about, which its chart draws. */
  headline?: true;
}

/** The one thing a study changes, and how it is drawn in the cut where the program says: what fills a piece, or a push on one. */
export interface StudyInput {
  label: string;
  unit: string;
  start: number;
  /** It fills these solids along an axis, from the low or the high end of it to `to`, mm, at each of the study's `at`. */
  fill?: { solids: number[]; axis: "x" | "y" | "z"; from: "low" | "high"; to: Array<number | null> };
  /** Where it pushes, mm, and which way, one long. */
  push?: { at: [number, number, number]; way: [number, number, number] };
}

export interface DeclaredStudy {
  id: string;
  name: string;
  /** What it answers, a sentence. */
  about: string;
  input: StudyInput;
  /** Where it was worked out, rising. */
  at: number[];
  values: StudyValue[];
  /** What it leaves out and takes as given, a sentence each: shown with the result. */
  assumes: string[];
  /** Where its formulas and numbers come from. */
  sources: string[];
  /** The plane the part is cut on to show its inside: the axis across it and where along it, mm; unset, the one that shows most of its pieces (cut.ts `bestCut`). */
  section?: { axis: "x" | "y" | "z"; at: number };
  /** The state the part is in as it is studied, by its own motions: each by its name and its value in its range. Unset, it is at rest. The section, the push and the spots are where things are then. */
  motions?: Record<string, number>;
}

/** What `GET /api/session/:id/studies` answers. */
export interface Studies {
  /** The build they are of (BuildReport.build). */
  build: string | null;
  studies: DeclaredStudy[];
  /** The build's parts, printed and bought, each by its solids' places in the mesh. */
  parts: PartEntry[];
  /** The motions its studies have it stand by, with where they move its solids: what the page puts it in that state with (moves.ts `posedBy`). */
  motions: Array<MotionRange & { moments: Moments }>;
  /** Stationary horizontal mounting host (`have=True, fixed=True` desk/table/workbench/shelf), when present. */
  host?: MountedHost;
}

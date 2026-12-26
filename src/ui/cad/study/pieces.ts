import type { DeclaredStudy, StudyValue } from "../../../cad/study/types";

/** A piece the study's values are about: one color for it in the cut, on its values' rows and in the chart. */
export interface StudyPiece {
  key: string;
  name: string;
  solids: number[];
  color: string;
  /** Its values, by key, in the study's order. */
  values: string[];
}

/**
 * The colors of the pieces a study is about, in the order it names them:
 * told apart next to one another on the app's surfaces by every kind of
 * color sight, with the hatching and the names for what color alone does not
 * say. Past the last, a piece goes in a gray like those the study says
 * nothing of (cutScene.ts), and by its name.
 */
const COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
const PAST = "#a3a5ab";

/** The study's input wherever it is drawn: what fills a piece, a push's arrow, its name on the stage and as far as its slider stands. */
export const INPUT_COLOR = "#56d3f5";

/** The pieces a study's values are about, each once, whichever values share it. */
export function piecesOf({ values }: Pick<DeclaredStudy, "values">): StudyPiece[] {
  const out = new Map<string, StudyPiece>();
  for (const v of values) {
    if (!v.solids?.length) continue;
    const key = keyOf(v)!;
    const known = out.get(key);
    if (known) known.values.push(v.key);
    else out.set(key, { key, name: v.part ?? v.label, solids: v.solids, color: COLORS[out.size] ?? PAST, values: [v.key] });
  }
  return [...out.values()];
}

/** Which piece a value is about, none where it is of the whole. */
export const keyOf = (v: Pick<StudyValue, "solids">): string | undefined => (v.solids?.length ? v.solids.join() : undefined);

/** Whose color each solid takes: of the pieces it is in, the smallest, so a cap named by itself is told apart in the lid it is named in. */
export function pieceOfSolid(pieces: readonly StudyPiece[]): Map<number, number> {
  const out = new Map<number, number>();
  pieces
    .map((p, i) => ({ solids: p.solids, i }))
    .sort((a, b) => b.solids.length - a.solids.length)
    .forEach(({ solids, i }) => {
      for (const s of solids) out.set(s, i);
    });
  return out;
}

import type { Process } from "../../../cad/making/types";
import type { Work } from "../spread";
import { makeByHand } from "./byhand";
import { makeLaser } from "./laser";
import { makeMill } from "./mill";
import { makeMold } from "./mold";
import type { Machine, PieceLoad } from "./workshop";

export { makePrinter } from "./printer";

const MAKERS: Record<Exclude<Process, "print" | "buy">, (load: PieceLoad) => Work<Machine>> = { laser: makeLaser, mill: makeMill, mold: makeMold, hand: makeByHand };

/** The machine that makes a piece that is not printed. */
export const makeMachine = (process: Exclude<Process, "print" | "buy">, load: PieceLoad): Work<Machine> => MAKERS[process](load);

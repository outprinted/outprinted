/** Browser-safe measuring sheet types shared by server and UI. */

/** A point on the part, in the program's millimeters. */
type Point = [number, number, number];

/** What a step is measured with: which of the caliper's jaws, its depth rod, its step, or a ruler or tape. */
type SheetTool = "outside" | "inside" | "depth" | "step" | "ruler";

/** One step of a measuring sheet: a number to measure, or a photo to take. */
export interface SheetStep {
  /** Short and unique in the sheet ("rim-depth"): the program's parameters cite it. */
  id: string;
  kind: "number" | "photo";
  /** What, in a few words. */
  title: string;
  /** Where and how, in plain words. */
  how: string;
  tool?: SheetTool;
  /** "mm" when absent. */
  unit?: string;
  /** How many readings to take and write down; one when absent. */
  readings?: number;
  hint?: string;
  /** Where on the part: a red line between two points in the program's millimeters, on a close-up render from `view`'s side. */
  on?: { from: Point; to: Point; view?: string };
  /** Where on the object: a JPEG in the project (a photo the person sent, or one an earlier sheet took), shown with `marks` drawn on it. */
  photo?: string;
  /** Dots at `at`, lines on to `to`, in fractions of the photo's width and height from its top left, each with a number beside it. */
  marks?: Array<{ at: [number, number]; to?: [number, number]; label?: string }>;
}

/** The person's answer to one step, as far as it goes. */
export interface SheetAnswer {
  /** In the step's unit. */
  values?: number[];
  /** Each reading as the person typed it, with the unit they typed it in ("5/16 in"), where one was not the number kept: a fraction, or the other unit (sheet.ts readingOf). */
  typed?: string[];
  /** They measured, and doubt the number. */
  unsure?: boolean;
  /** They did not understand the step: the agent is to show it another way. */
  again?: boolean;
  note?: string;
  /** A photo came with it: the reading, or the photo a photo step asked for (kept in the blob store until Done). */
  photo?: boolean;
  /** On a done sheet, when the person corrected the reading in the Measured panel (sizes.ts withCorrection), epoch ms. */
  corrected?: number;
  at: number;
}

/** Active measuring sheet held on a document until Done writes it to `measurements.json`. */
export interface Sheet {
  /** Its number in the document's measurements.json: 1 for the first. */
  n: number;
  title: string;
  steps: SheetStep[];
  answers: Record<string, SheetAnswer>;
  at: number;
  /** Who reads the answers: the chat, as its next message, when a chat turn asked (the app's own agent's, or a coding agent's it runs); an MCP client, from the project. */
  door: "app" | "mcp";
  /** The model and effort of the app's turn that asked, which the next message goes to. */
  model?: string;
  effort?: string;
  /** When the person pressed Done. */
  done?: number;
  /** When the person or agent dismissed the sheet without finishing it. */
  dismissed?: number;
}

/** The measuring sheet the document holds, as the document's view says it (its key's `view`, sheet.ts sheetSummary) and its button shows it: how far the person has got. */
export interface SheetSummary {
  n: number;
  title: string;
  steps: number;
  answered: number;
  done?: number;
  dismissed?: number;
}

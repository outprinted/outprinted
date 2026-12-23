import type { Advice } from "../../engine/output/advice";
import { projectFiles } from "../../store/project";
import { readPython } from "../build123d/program";
import { isPrintParam } from "./group";

/**
 * What a drawing or a page has printed on it, which a request may name
 * without asking for a print: "Read the printed dimensions", "the values
 * printed on the drawing". Taken for one, the first held a 426 mm
 * sheet-metal bracket back as too large for the printer's plate.
 */
const ON_PAPER = /\s+(?:on\s+(?:the\s+|this\s+|that\s+|a\s+|each\s+|every\s+)?)?(?:dimensions?|measurements?|values?|numbers?|text|labels?|drawings?|pages?|paper|sheets?|scales?|figures?|views?)\b/;

/** A request that explicitly rules out 3D printing ("not for 3D printing", "don't make this printable", "won't be printed", "no 3D printing"). */
const NEGATED = /\b(?:not\s+(?:for|to\s+be|meant\s+for)\s+(?:fdm|(?:3d[- ]?)?print\w*)|(?:don'?t|do\s+not|no|never)\s+(?:make\s+\S+\s+)?(?:3d[- ]?)?print(?:able|ed|ing)?|(?:won'?t|will\s+not)\s+(?:be\s+)?(?:3d[- ]?)?print\w*|not\s+printable)\b/gi;

/** A request that asks for something printed: the words of printing, its process and the filaments only a printer takes, excluding "printed" on a drawing. */
const ASKED = new RegExp(String.raw`\b(3d[- ]?print\w*|print(?:able|ed|ing)?(?!${ON_PAPER.source})|fdm|fff|pla|petg|pctg|tpu|in\s+(?:abs|asa)|filaments?|multi[- ]?(?:colou?r|material|filament)|ams|slicer|bambu|prusa|orca)\b`, "i");

/** The same in the languages people write to the app in besides English, whose words `\b` does not bound; "3D" alone asks for a model, not a print. */
const ASKED_ELSEWHERE = /[התמ]ו?דפי?ס|3d[- ]?druck|gedruckt|imprim|impresi[oó]n\s+3d|impress[aã]o\s+3d|impression\s+3d|stampa(?:re|to|ta|bile)?\s+(?:in\s+)?3d|напечат|печат[аьи]|打印|3d\s*プリント|3d\s*프린/i;

/** The steps a part to print is handed over with (steps.ts), which no other part has. */
const STEPS = "how-to-print.md";

/**
 * Print's printing advice: what a part's diagnostics of the category
 * "printing" say (CAD's printability, the printable check's), said in a
 * build's report under `printing`, after the faults and observations, by
 * default unless the request explicitly rules printing out (the core's
 * output/advice.ts), and in every report over MCP. The printable check runs
 * under it (printable.ts): quick checks by default, full slice when asked.
 */
export const PRINTING: Advice = {
  key: "printing",
  title: "printing advice",
  category: "printing",
  byDefault: true,
  asked: (request) => {
    const left = request.replace(NEGATED, "");
    return ASKED.test(left) || ASKED_ELSEWHERE.test(left) || (left === request ? undefined : false);
  },
  // What the guide has a part to print say of it, and no other: print settings, how it lies on the bed, its steps.
  made: async ({ code, filesId }) =>
    /^def printed\s*\(/m.test(code) || (await readPython(code)).params.some(isPrintParam) || (await projectFiles(filesId, (path) => path === STEPS)).size > 0,
};

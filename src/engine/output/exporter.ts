import { STEP_EXPORTER, SVG_EXPORTER } from "../../cad/build123d/rerun";
import { GLB_EXPORTER, MJCF_EXPORTER, STL_EXPORTER, THREEMF_EXPORTER } from "../../cad/exports/files";
import { BAMBU } from "../../cad/print/file";
import { PRINT_SHEET_EXPORTER } from "../../cad/print/sheet";
import type { BuildState } from "../build/state";
import { PROJECT_EXPORTER } from "./project";

/**
 * Document exporters (`exporters()`): each produces file bytes (`Made`);
 * `export.ts` wraps them with snapshot/setting handling and file naming
 * (`src/shared/exports.ts`).
 */

/** A file as an exporter makes it: its bytes, streamed from the store where it is kept there, else as the box made it, held for the request alone; and its media type. */
export interface Made {
  body: Uint8Array | string | ReadableStream<Uint8Array>;
  contentType: string;
}

export interface Exporter {
  /** Its id: export_model's format and the export link's. A word: lower-case letters, digits and dashes. */
  readonly id: string;
  /** A file of the document's build, made of what its kind says such a file is made of (a part laid out to print) and, at a setting, of the document built there; else of the program and its files as they stand, which take no setting. */
  readonly ofBuild: boolean;
  /** A file of the build as it is built, not as its kind lays it out (a part assembled, as a STEP or a GLB to look at has it), or one whose maker lays the document out itself, with what else the document says of it (print's project); at a setting, of the program built there as it stands. */
  readonly asBuilt?: true;
  /** Its file's extension where it is not its id, and the word its name has after the version ("3mf", "bambu"). */
  readonly file?: { readonly extension?: string; readonly tag?: string };
  /** Named in a clean build's next line, after the command that hands a file over, as the file to hand a part over in (src/cad/report.ts): print's Bambu project. */
  readonly suggested?: true;
  /** When true, the export route records `printed` on the document (Bambu project). */
  readonly markPrinted?: true;
  /** The file of the document the frame hands it: none with nothing to export, or why it cannot be made, in one sentence. */
  make(doc: BuildState): Promise<Made | { refused: string } | null>;
}

/** Every exporter, in the order export_model lists them; the first is the export route's default. */
export const exporters = (): readonly Exporter[] => [STEP_EXPORTER, THREEMF_EXPORTER, BAMBU, STL_EXPORTER, GLB_EXPORTER, SVG_EXPORTER, MJCF_EXPORTER, PRINT_SHEET_EXPORTER, PROJECT_EXPORTER];

/** The exporter of a format, by its id. */
export const exporterOf = (id: string): Exporter | undefined => exporters().find((e) => e.id === id);

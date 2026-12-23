/**
 * The Bambu Studio / OrcaSlicer project, print's export, by the id and file
 * name both its halves give it (file.ts, ui/workbench/exports.ts): a 3MF, and its name says
 * which, since two exports write one ("Case v12 bambu.3mf").
 */
export const BAMBU_EXPORT = { id: "3mf-bambu", file: { extension: "3mf", tag: "bambu" } } as const;

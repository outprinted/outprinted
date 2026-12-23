import { boxJobs } from "../../../engine/build/box";
import { type AddedParam, writtenNumber } from "../../../engine/params/params";
import { BUILD123D } from "../../build123d/names";

/** What a Bambu Studio project says besides its shape: the printer and process it was set up for, and its layer height. */
export type Project = { printer: string; process: string; height: number };

const bambuJobs = boxJobs<{ project(bytes: Uint8Array): Project | null }>("bambu");

const adds = (project: Project, path: string): { group: string; params: AddedParam[] } => ({
  group: "Print",
  params: [
    { name: "slicer_settings", value: { kind: "string", value: path } },
    { name: "layer_height", value: { kind: "number", value: project.height }, range: { min: 0.08, step: 0.04, max: 0.28 } },
  ],
});

export const BAMBU_PROJECT = {
  extensions: [".3mf"],
  read: (bytes: Uint8Array) => bambuJobs.inBox("project", bytes),
  words(project: Project, { path, painted }: { path: string; painted: readonly string[] }) {
    return [
      `A slicer's project, for the ${project.printer} on ${project.process}: to print the part with its settings — its layer height, supports, seam and the rest its maker set — put these in ${BUILD123D.main}'s # [Print] group: \`slicer_settings = ${JSON.stringify(path)}\` \`layer_height = ${writtenNumber(project.height)}  # [0.08:0.04:0.28]\`${painted.length ? `. The supports, seam or colors painted on ${painted.join(", ")} are not kept: a mesh made into a part keeps no paint` : ""}`,
    ];
  },
  adds,
};

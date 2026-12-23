import type { Brand } from "@platform/shared/brand.ts";

const HANDOVER = `is a few plain sentences, no headings or lists, of what the person cannot see on screen: what you built, with the numbers they would check; where a size you looked up came from; and what they would otherwise get wrong — how to print it, a fault left as it is, anything a check could not confirm.`

// Said in the server's instructions and again in the guide's section on the document (commands/guide.ts documentSection), in one wording.
const NATIVE = (where: string) => `Read, write, edit, search, and run commands directly in ${where} with your own native tools`;
const INSPECT = "Use inspect_file for PDF pages, zoomed PDF/photo regions, font family names (.ttf/.otf), or CAD file metadata";
const BUILD = "Call build_project to compile and render the workspace as a new version";
const TITLE = "The first build of an untitled part passes build_project a title, a short 2–5 word name";

export const CAD_WORDS = {
  instructions: {
    intro: (brand: Brand, base: string) => `${brand.name}: a parametric CAD system whose document is a build123d project — main.py and the files beside it — rendered with colors, sliders, measurements and exports at ${base}. It calls no model: you are the modeling agent.`,
    files: `The project's files — main.py, any library you add, assets/, SOURCES.md — live in the workspace folder returned by open_document. ${NATIVE("that folder")}. ${INSPECT}; add_file brings in a file from a URL, and import_model imports a STEP or an STL. ${BUILD}; look shows it closer, or at a moment or a setting, without a version. ${TITLE}.`,
    first: "Before writing a part, call read_guide.",
  },
  tools: {
    build_project: `Build workspace files as the next version. Returns errors/warnings, volume/bbox/body/wall report with deltas, and a sheet of views: all 8 on a first build or when size, volume or bodies change, else isometric, top, front and section (views picks; [] for text-only tweaks). Use look for closer views without a version.`,
    label: "short history label, e.g. 'add hinge pins'",
    read_guide: "Read the modeling guide: its core by default (build123d idioms, parameters, checks, handover), then a topic at a time as the request needs.",
    set_title: 'Rename the part: a 2–5 word title (e.g. "Phone stand") for header, list, and export names. A first build names an untitled part with build_project\'s title instead.',
    read_document: `Read another document's main.py, file list, or a specific file by path.`,
    add_file: "Add a file to the project from a URL (photo for measuring, PDF datasheet, model to import, font); replaces existing path. Local files: POST multipart to /api/session/<id>/files.",
  },
  guidePrompt: "The core of the modeling guide the app's own agent works from, for a part that is more than a box with holes; read_guide gives its other topics.",
  // Uses "prints", never "printed" or "printing", so a review does not turn on printing advice.
  review: (version: number, focus: string) => [
    `Review version #${version} of the part adversarially: assume it is wrong somewhere, and find where before the person does.${focus ? ` Look first at: ${focus}` : ""}`,
    `Hold it against everything it has to be: what was asked across this conversation; the photos, drawings and measurements given; the sizes it must fit and the hardware it takes; walls, clearances, threads and fits; every setting of its panel; how it prints, if it is for a printer — overhangs, supports, how it lies on the plate, the pieces made apart, pauses for hardware; and any motion or assembly.`,
    "Check each suspicion before you report it — read the program, run check_params, check_print or check_motion where they apply, compare_model against a reference, look at the views — and report only what a check confirms. Change nothing in the project during the review.",
    "Then write the report, as text the person reads — they never see your thinking: the confirmed problems worst first, each with where it is, what is wrong, the evidence and the fix you would make, then one line on what you checked and found sound. This turn the reply is that report, as long as the findings need, not the short handover.",
  ],
  pointing: {
    tool: 'Read faces selected and 3D ink drawn by the user (text + image). Call when they say "this", "here", or "what I drew".',
    nothing: "Nothing is selected or drawn in the app now.",
    changed: (said: string) => `The person is pointing at the part in the app: ${said}. pointed shows what and where.`,
    opened: (said: string) => `${said} in the app: pointed shows what and where`,
  },
  guide: {
    native: NATIVE,
    inspect: INSPECT,
    build: BUILD,
    title: TITLE,
    made: "geometry",
    report: "then the volume, bounding box, center of mass, triangle count, how many separate bodies came out with the volume of each, and faults measured on the mesh",
    pictures: 'A build that succeeds comes with one sheet of pictures: isometric, top, front, left, a section, bottom, back and right, so a face the first three views hide is seen too; after a change that leaves the part\'s size, volume and bodies nearly as they were, isometric, top, front and the section alone, and views asks for the rest. An assembly is shown put together, as the program stands. The section is cut on the plane named with it ("section: Y = 12.5 mm" keeps the half beyond y = 12.5, seen face-on) and shows wall and floor thickness. ',
    look: "look shows the part closer — a box around a small feature, the section on another plane (with optional keep: 'above' | 'below'), arbitrary camera eye, printed() bed pose, isolated pieces, a bought-hardware fit_map, other views, the isometric from another corner, an assembly's pieces pulled apart — or at a setting or a moment of its motion, without making a version.",
    lookups: "a component someone has built before (a gear, thread, jar neck, hinge, knurling), a product the part must fit, a standard or system of parts the request names",
    lastGood: "the last good geometry",
    handover: HANDOVER,
  },
};

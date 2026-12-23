import { announce, documentExists, ready, type Session, setPrintChoices, setTestPrint, setTicked as saveTicked } from "../../document/session";
import { exportName } from "../../shared/exports";
import { json } from "@platform/shared/response.ts";
import { withFields } from "../mesh/meshbin";
import { assemblyGuideOf } from "./assembly/guide";
import { billOf, slicesSaid } from "./bill";
import { gcodeOf, inspectSliced3mf } from "./bambu/preflight";
import { listPrintRuns } from "./bambu/runs";
import { stepPicture } from "./cards";
import { changeChoices } from "./choices";
import { isOwn, printerNow } from "./chosen";
import { planHere, presetNow, presetsNow, printPlan, printPlates, tipsOf } from "./file";
import { PRESET_KINDS } from "./jobs";
import { BAMBU_LAB } from "./printers";
import { PLATES } from "./settings";
import { slicedBefore, slicedFile, slicedHere, sliceOf, toolpathsOf } from "./slice";
import { refusalsOf, slicesIn, type Slicing } from "./sliced";
import { confirmPrintJob, dismissPrintJob, getPrintJob, listPrintJobs, stagePrintJob } from "./sendJob";
import { testPrintFile, testPrintOf } from "./testprint";

/** Tick steps of the Print tab as done, or untick them — every step, with `steps` null, to start over — as one write, and tell every open page. */
async function setTicked(s: Session, steps: readonly string[] | null, done: boolean): Promise<void> {
  const rest = (s.ticked ?? []).filter((t) => steps !== null && !steps.includes(t));
  const ticked = steps !== null && done ? [...rest, ...new Set(steps)] : rest;
  await saveTicked(s, ticked.length ? ticked : undefined);
}

/** Per-document route handler context (`/api/session/$id/*`). */
type Call = { request: Request; params: { id: string }; open(): Promise<Session> };

/** The plate a request names, from 1, the first where it names none; null where it names no plate's number. */
function plateIn(request: Request): number | null {
  const plate = Number(new URL(request.url).searchParams.get("plate") ?? PLATES.least);
  return Number.isInteger(plate) && plate >= PLATES.least ? plate : null;
}

const NO_PLATE = "plate is a plate's number, 1 for the first";

/** `GET /print` returns plate/pause plan; `POST /print` ticks or unticks Print tab steps. */
export const PRINT = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: true, plan: null });
    const s = await ready(await open());
    // A plan this process had not, with a piece that may tip over: the status bar lists it, and the page is told.
    const had = planHere(s) !== undefined;
    const plan = await printPlan(s);
    if (!had && tipsOf(plan).length) announce(s);
    return json({ ok: true, plan });
  },

  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const body = (await request.json().catch(() => null)) as { step?: unknown; done?: unknown } | null;
    const named = (n: unknown): n is string => typeof n === "string" && !!n.trim() && n.length <= 300;
    const steps = body?.step === null ? null : named(body?.step) ? [body.step] : Array.isArray(body?.step) && body.step.length && body.step.length <= 500 && body.step.every(named) ? body.step : undefined;
    if (steps === undefined) return json({ error: "step is a step's name, a list of them, or null for every step" }, 400);
    if (typeof body!.done !== "boolean") return json({ error: "done is true or false" }, 400);
    const s = await open();
    await setTicked(s, steps, body!.done);
    return json({ ok: true, rev: s.rev });
  },
};

/** `POST /print/choices` — change what the person set of the print (choices.ts ChoicesChange), which builds nothing and makes no version. */
export const CHOICES = {
  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const s = await open();
    const changed = changeChoices(s.printChoices, await request.json().catch(() => null));
    if ("error" in changed) return json({ error: changed.error }, 400);
    await setPrintChoices(s, changed.choices);
    return json({ ok: true, rev: s.rev });
  },
};

/** `GET /print/plates` — the plates side by side as the viewport shows them: a mesh of their pieces where they print, with where each plate stands and which piece is which in its header (jobs.ts PlatesMesh). */
export const PLATES_MESH = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const made = await printPlates(await ready(await open()));
    if (!made) return json({ error: "there is nothing to print" }, 404);
    if ("refused" in made) return json({ error: made.refused }, 400);
    const { mesh, ...fields } = made;
    return new Response(withFields(new Blob([mesh as BlobPart]).stream(), fields), { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
  },
};

/** A print's slices as the Print tab shows them, with every open page told where they gave the status bar something to list that this process had not (printable.ts `items`). */
async function saidSlices(s: Session, read: () => Promise<Slicing>): Promise<Response> {
  const had = JSON.stringify(slicedHere(s));
  const said = await slicesSaid(s, await read());
  const slices = slicesIn(said.slicing);
  if ((said.short.length || said.hurried.length || (slices && refusalsOf(slices).length)) && JSON.stringify(slicedHere(s)) !== had) announce(s);
  return json({ ok: true, ...said });
}

/** `GET /print/slices` — what came of slicing each plate so far (sliced.ts), with nothing started. */
export const SLICES = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const s = await ready(await open());
    return saidSlices(s, () => slicedBefore(s));
  },
};

/** `POST /print/slice` — slice the `plate` named, or every one; one whoever asked lets go of is sliced no further. */
export const SLICE = {
  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const { plate } = ((await request.json().catch(() => null)) ?? {}) as { plate?: unknown };
    if (plate !== undefined && !(typeof plate === "number" && Number.isInteger(plate) && plate >= PLATES.least)) return json({ error: NO_PLATE }, 400);
    const s = await ready(await open());
    return saidSlices(s, () => sliceOf(s, { plate, again: true, signal: request.signal }));
  },
};

/** `GET /print/gcode?plate=1` — a plate sliced for the printer, as it takes one: "Case v12 plate 2.gcode.3mf" for a Bambu printer, its G-code alone for another. */
export const GCODE = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const plate = plateIn(request);
    if (!plate) return json({ error: NO_PLATE }, 400);
    const s = await ready(await open());
    const made = await slicedFile(s, plate, request.signal);
    if (!("bytes" in made)) return new Response("refused" in made ? made.refused : made.unavailable, { status: 400 });
    const { printer } = printerNow();
    const bambu = !isOwn(printer) && printer.make === BAMBU_LAB;
    const body = bambu ? made.bytes : gcodeOf(made.bytes);
    if (!body) return new Response("the slicer's file holds no G-code", { status: 500 });
    const name = exportName({ id: s.id, title: s.title, versions: s.history.length }, { id: "gcode", file: { extension: bambu ? "gcode.3mf" : "gcode", ...(made.slices.plates.length > 1 ? { tag: `plate ${plate}` } : {}) } });
    return new Response(body as BodyInit, { headers: { "content-type": bambu ? "model/3mf" : "text/x.gcode", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } });
  },
};

/** `GET /api/printer/presets` — the process and filament presets the person picks from for the printer now. */
export const PRESETS = {
  GET: async () => json({ ok: true, presets: await presetsNow() }),
};

/** `GET /api/printer/preset?kind=process&name=…` — what a preset of the printer now sets. */
export const PRESET = {
  GET: async ({ request }: { request: Request }) => {
    const q = new URL(request.url).searchParams;
    const kind = PRESET_KINDS.find((k) => k === q.get("kind"));
    const name = q.get("name");
    if (!kind || !name) return json({ error: `kind is one of ${PRESET_KINDS.join(", ")}, and name a preset's` }, 400);
    return json({ ok: true, values: await presetNow(kind, name) });
  },
};

/** `GET /print/test` — the test print the document keeps, planned and sliced (testprint.ts), or null; `DELETE` clears it. */
export const TEST = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: true, test: null });
    return json({ ok: true, test: await testPrintOf(await ready(await open())) });
  },

  DELETE: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const s = await open();
    await setTestPrint(s, undefined);
    return json({ ok: true, rev: s.rev });
  },
};

/** `GET /print/test/file` — the test print's Bambu 3MF, "Case v12 test.3mf". */
export const TEST_FILE = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const s = await ready(await open());
    const file = await testPrintFile(s);
    if (!file) return new Response("no test print is named, or its box holds none of the part", { status: 404 });
    if ("refused" in file) return new Response(file.refused, { status: 400 });
    const name = exportName({ id: s.id, title: s.title, versions: s.history.length }, { id: "3mf", file: { tag: "test" } });
    return new Response(file as BodyInit, { headers: { "content-type": "model/3mf", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } });
  },
};

/** `GET /print/picture?of=...` — PNG picture for a step in `how-to-print.md`. */
export const PICTURE = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const q = new URL(request.url).searchParams;
    const picture = await stepPicture(await ready(await open()), q.get("of") ?? "");
    if ("refused" in picture) return json({ error: picture.refused }, 404);
    return new Response(picture as BodyInit, { headers: { "content-type": "image/png", "cache-control": q.has("build") ? "private, max-age=86400" : "no-store" } });
  },
};

/** `GET /print/guide` — IKEA-style progressive HLR assembly guide (kit items, tools, 1:1 screw SVGs, and step SVGs). */
export const ASSEMBLY_GUIDE = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const guide = await assemblyGuideOf(await ready(await open()));
    if (!guide) return json({ ok: true, guide: null });
    if ("refused" in guide) return json({ ok: false, error: guide.refused }, 400);
    return json({ ok: true, guide });
  },
};

/** `GET /print/layers?slice=<key>` — a plate's sliced toolpaths, by what names its slice (sliced.ts SlicedPlate), for the Print tab's layer preview; slices nothing. */
export const LAYERS = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const paths = await toolpathsOf(await ready(await open()), new URL(request.url).searchParams.get("slice") ?? "");
    if ("unavailable" in paths) return json({ error: paths.unavailable }, 404);
    return new Response(paths, { headers: { "content-type": "application/octet-stream", "cache-control": "private, max-age=86400" } });
  },
};

/** `GET /bom` — the printed parts' bill. */
export const BOM = {
  GET: async ({ params, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: true, bill: null });
    return json({ ok: true, bill: await billOf(await ready(await open())) });
  },
};

/** `GET /print/send` reads one staged print draft (`?id=...`) or lists active drafts; `POST` without `draftId` only stages, while `POST` with `draftId` + `x-print-confirm: 1` confirms and starts; `DELETE` dismisses. */
export const SEND = {
  GET: async ({ params, request }: Call) => {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) return json({ ok: true, jobs: listPrintJobs(params.id), runs: listPrintRuns(params.id) });
    const job = getPrintJob(params.id, id);
    if (!job) return json({ error: "no such staged print job" }, 404);
    return json({ ok: true, job });
  },

  POST: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ error: "no such document" }, 404);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "body is not JSON" }, 400);
    const s = await ready(await open());

    const mode = body.mode === "connect" || body.mode === "lan" || body.mode === "bridge" ? body.mode : undefined;
    const printer = typeof body.printer === "string" && body.printer.trim() ? body.printer.trim() : undefined;

    if (typeof body.draftId === "string" && body.draftId.trim()) {
      if (request.headers.get("x-print-confirm") !== "1") {
        return json({ error: "explicit print confirmation header (x-print-confirm: 1) is required" }, 400);
      }
      const out = await confirmPrintJob(s, body.draftId.trim(), { plateCleared: body.plateCleared === true, mode });
      if ("error" in out) return json({ ok: false, error: out.error }, out.status);
      const ok = out.job.status === "sent" || out.job.status === "opened";
      return json({ ok, job: out.job, ...(out.job.error ? { error: out.job.error } : {}) }, ok ? 200 : 502);
    }

    // Staging never starts the physical printer: confirmation always requires a staged draftId.
    const staged = await stagePrintJob(s, {
      plate: typeof body.plate === "number" ? body.plate : undefined,
      spool: typeof body.spool === "string" ? body.spool : undefined,
      spools: Array.isArray(body.spools) && body.spools.every((x) => typeof x === "string") ? (body.spools as string[]) : undefined,
      bedLeveling: typeof body.bedLeveling === "boolean" ? body.bedLeveling : undefined,
      timelapse: typeof body.timelapse === "boolean" ? body.timelapse : undefined,
      mode,
      printer,
    });
    if ("error" in staged) return json({ ok: false, error: staged.error }, 400);
    return json({ ok: true, job: staged.job });
  },

  DELETE: async ({ params, request }: Call) => {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) return json({ error: "id names the staged print job" }, 400);
    const out = dismissPrintJob(params.id, id);
    if ("error" in out) return json({ error: out.error }, out.status);
    return json({ ok: true, job: out.job });
  },
};

/** `GET /print/objects?plate=1` — return object `identify_id` entries from the sliced plate for `skip_objects`. */
export const PRINT_OBJECTS = {
  GET: async ({ params, request, open }: Call) => {
    if (!(await documentExists(params.id))) return json({ ok: true, objects: [] });
    const plate = plateIn(request);
    if (!plate) return json({ ok: false, error: NO_PLATE }, 400);
    const s = await ready(await open());
    // Prefer objects already inspected on a sent/staged draft for this plate to avoid re-slicing.
    const matchingDraft = listPrintJobs(s.id).find((j) => j.plate === plate && j.preflight?.objects?.length);
    if (matchingDraft?.preflight?.objects) {
      return json({ ok: true, objects: matchingDraft.preflight.objects });
    }
    const exported = await slicedFile(s, plate);
    if ("refused" in exported) return json({ ok: false, error: exported.refused }, 400);
    if ("unavailable" in exported) return json({ ok: false, error: exported.unavailable }, 404);
    const info = inspectSliced3mf(exported.bytes);
    return json({ ok: true, objects: info.objects ?? [] });
  },
};

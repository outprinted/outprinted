import { desktopApp } from "../account/desktop";
import { BUILD123D } from "../cad/build123d/names";
import { partsOf } from "../cad/build123d/parts";
import { madeOf } from "../cad/build123d/poses";
import { hardwareMesh, hardwareView, treeMoments, treePrintedPose, treeViewFields } from "../cad/build123d/tree";
import { explodeView, partOf } from "../cad/explode";
import { inBox } from "../cad/jobs";
import { objects } from "../cad/mesh/names";
import { pieceNames } from "../cad/ops";
import { isMeshBinary, type PublishedScene, readPublishedScene, SCENE_LIMITS } from "../cad/publishedScene";
import { buildMesh } from "../cad/read";
import type { CadReport } from "../cad/shared";
import { driver } from "../document/driver";
import { rehydrate, type Session, settled } from "../document/session";
import { streamMade } from "../engine/build/outputs";
import { isStale } from "../engine/build/state";
import { exportFile } from "../engine/output/export";
import { panelOf } from "../engine/params/panel";
import { appCommit } from "../shared/env";
import { formatNumber } from "@platform/shared/fmt.ts";
import { perProcess } from "@platform/shared/process.ts";
import {
  CATEGORIES,
  type Category,
  DEFAULT_LICENSE,
  isStepFile,
  type License,
  LICENSES,
  PROGRAM_MOST,
  PUBLISHED_FILES,
  PUBLISHED_ID,
  PUBLISHED_MOST,
  PUBLISHED_NAME_MOST,
  PYTHON,
  type PublishedFile,
  type PublishedPart,
  type PublishedProgram,
  type PublishedSlider,
  publishedPage,
  REQUEST_MOST,
  safeProjectPath,
  UNSHARED,
} from "../shared/published";
import type { PanelParam } from "../shared/types";
import { filesOf } from "../store/project";
import { renderOgCard } from "./ogCard";
import { pictureCorner } from "./pictureCorner";
import { hostOf, siteOrigin, toSite, type Unasked, withSiteDb } from "./site";

/**
 * Publish: a part on a page of the site anyone with its link opens
 * (src/shared/published.ts says what one is; the site's Worker keeps it).
 * It is the person's own act, from the document's menu or /publish
 * (src/ui/workbench/Publish.tsx), signed in to the site, and no agent's
 * tool: a part leaves the computer only when its person clicks. What goes
 * is the part as it is built now, the version on screen: its name, size,
 * pieces and colors, its GLB to turn around, its 3MF, STL and STEP as the
 * Export menu makes them, and two pictures of it; its program only where they
 * ticked Share its program, the request it started from only where they
 * ticked Show the request, as they edited it. Its conversation, history and
 * measurements stay here. Which page each document went to is kept in
 * site.db (site.ts), with what was chosen for it. Publishing again replaces
 * the page at its link; Unpublish takes it down; deleting the document
 * takes it down too (`takeDownWith`), and where the site cannot be reached
 * then, it is marked and taken down at the server's next start
 * (`takeDownLeft`, src/server.ts).
 */

/** What the person chose in Publish: listed in Parts, the program shared, the request shown (as edited), what others may do, and what it is for. */
export interface Chosen {
  listed: boolean;
  program: boolean;
  request?: string;
  license: License;
  /** Absent from a page published before there were categories, until it is published again. */
  category?: Category;
}

/** A document's page, as the app tells the person of it. */
export interface Published {
  url: string;
  /** The version of the document it shows. */
  version: number;
  /** When it was published, or published again, epoch ms. */
  at: number;
  chose: Chosen;
}

interface Row {
  document: string;
  id: string;
  site: string;
  version: number;
  at: number;
  chose: string;
  gone: number | null;
}

const rowOf = (document: string): Row | undefined => withSiteDb((d) => d.prepare("SELECT * FROM published WHERE document = ?").get(document) as Row | undefined);
const forget = (document: string) => withSiteDb((d) => d.prepare("DELETE FROM published WHERE document = ?").run(document));
const shown = (r: Row): Published => ({ url: publishedPage(r.site, r.id), version: r.version, at: r.at, chose: chosen(JSON.parse(r.chose)) });

/** What Publish was sent, held to what it may say: anything else is the default, unticked. */
export function chosen(x: unknown): Chosen {
  const c = (x && typeof x === "object" ? x : {}) as Partial<Record<keyof Chosen, unknown>>;
  const request = typeof c.request === "string" ? c.request.trim().slice(0, REQUEST_MOST) : "";
  return {
    listed: c.listed === true,
    program: c.program === true,
    ...(request ? { request } : {}),
    license: typeof c.license === "string" && Object.hasOwn(LICENSES, c.license) ? (c.license as License) : DEFAULT_LICENSE,
    ...(typeof c.category === "string" && Object.hasOwn(CATEGORIES, c.category) ? { category: c.category as Category } : {}),
  };
}

/** The document's page, where it has one standing. */
export function publishedOf(document: string): Published | undefined {
  const r = rowOf(document);
  return r && !r.gone ? shown(r) : undefined;
}

/** The request the part started from: the first the app's agent was asked that made a version of it, as its driver keeps it; none for a part made otherwise. */
export function firstRequest(s: Session): string | undefined {
  for (const h of s.history) {
    const asked = h.turn ? driver().work(s, h.turn)?.asked : undefined;
    if (asked) return asked;
  }
  return undefined;
}

/** What Publish offers before anything is chosen: the request to show, prefilled, and how many sliders sharing the program would take along. */
export async function offerOf(s: Session): Promise<{ request: string; sliders: number }> {
  await settled(s);
  return { request: firstRequest(s) ?? "", sliders: (await slidersOf(s.code)).length };
}

const underway = perProcess("publishing", () => new Set<string>());

/** `work` alone for its `key` (a document's part, or its kit): a second click while the first still sends is refused, not sent twice. */
export async function once<T>(key: string, work: () => Promise<T | Unasked>): Promise<T | Unasked> {
  if (underway.has(key)) return { refused: "it is being published already: wait for that to finish" };
  underway.add(key);
  try {
    return await work();
  } finally {
    underway.delete(key);
  }
}

/** The version of the part built now, as publishing reads it; a change meanwhile makes it another. */
export const builtNow = (s: Session) => ({ version: s.history.length, code: s.code, filesId: s.filesId, shown: s.shown });

/** Whether the part is still the version `was` read. */
export const stillBuilt = (s: Session, was: ReturnType<typeof builtNow>) => {
  const now = builtNow(s);
  return now.version === was.version && now.code === was.code && now.filesId === was.filesId && now.shown === was.shown;
};

/** Publish the part as it is built now, as chosen: at its own link again where it has one, else at a new one. */
export function publish(s: Session, chose: Chosen): Promise<Published | Unasked> {
  return once(`part ${s.id}`, () => publishNow(s, chose));
}

async function publishNow(s: Session, chose: Chosen): Promise<Published | Unasked> {
  const kept = rowOf(s.id);
  const again = kept && !kept.gone ? kept : undefined;
  const site = again?.site ?? siteOrigin();
  if (!site) return { refused: "this app names no site to publish to" };
  const page = await pageFiles(s, chose);
  if ("refused" in page) return page;
  const body = new FormData();
  for (const [name, bytes] of Object.entries(page.files)) body.append(name, new Blob([bytes as BlobPart], { type: PUBLISHED_FILES[name as PublishedFile] }), name);
  const answer = await toSite(again ? `/api/parts/${again.id}` : "/api/parts", { site, signed: true, method: again ? "PUT" : "POST", body, signal: AbortSignal.timeout(120_000) });
  if ("refused" in answer) return answer;
  if (again && (answer.status === 404 || answer.status === 410)) {
    // Gone from the site, by its owner on the site or without this app: a page of its own again, at a new link, where the site takes one.
    forget(s.id);
    if (answer.status === 410) return { refused: `${hostOf(site)} took this part's page down, so it is not published again there` };
    return publishNow(s, chose);
  }
  if (again && answer.status === 403) return { refused: `${hostOf(site)} says this page is another account's: sign in with the one that published it` };
  if (!answer.ok) return { refused: `${hostOf(site)} did not take it: ${answer.error}` };
  // Kept, and later put in the page's address: an answer that is no page's id is kept as nothing.
  const id = again ? again.id : answer.said.id;
  if (typeof id !== "string" || !PUBLISHED_ID.test(id)) return { refused: `${hostOf(site)} answered with no page to keep` };
  const row: Row = { document: s.id, id, site, version: page.version, at: Date.now(), chose: JSON.stringify(chose), gone: null };
  withSiteDb((d) => d.prepare("INSERT OR REPLACE INTO published (document, id, site, version, at, chose, gone) VALUES (?, ?, ?, ?, ?, ?, NULL)").run(row.document, row.id, row.site, row.version, row.at, row.chose));
  return shown(row);
}

/** Take the document's page down: whether it had one, or why it still stands. */
export async function unpublish(document: string): Promise<boolean | Unasked> {
  const r = rowOf(document);
  if (!r) return false;
  const answer = await toSite(`/api/parts/${r.id}`, { site: r.site, signed: true, method: "DELETE" });
  if ("refused" in answer) return answer;
  if (answer.status === 403) return { refused: `${hostOf(r.site)} says this page is another account's: take it down there, signed in as that account` };
  if (!answer.ok && answer.status !== 404 && answer.status !== 410) return { refused: `${hostOf(r.site)} did not take it down: ${answer.error}` };
  forget(document);
  return true;
}

/** The page of a document just deleted, taken down; where the site cannot be reached now, at the server's next start. */
export async function takeDownWith(document: string): Promise<void> {
  if (!rowOf(document)) return;
  withSiteDb((d) => d.prepare("UPDATE published SET gone = ? WHERE document = ?").run(Date.now(), document));
  await unpublish(document);
}

/** The pages of documents deleted while their site could not be reached, taken down now. */
export async function takeDownLeft(): Promise<void> {
  const left = withSiteDb((d) => d.prepare("SELECT document FROM published WHERE gone IS NOT NULL").all() as Array<{ document: string }>);
  for (const { document } of left) await unpublish(document);
}

/** A setting as the part's page lists it: its value written out with its unit, and the range the program declares for it. */
function sliderOf(p: PanelParam): PublishedSlider {
  const unit = p.unit ? ` ${p.unit}` : "";
  const v = p.value;
  const value =
    v.kind === "number"
      ? `${formatNumber(v.value)}${unit}`
      : v.kind === "bool"
        ? v.value ? "yes" : "no"
        : v.kind === "vector"
          ? `${v.values.map(formatNumber).join(", ")}${unit}`
          : (p.options?.find((o) => o.value === v.value)?.label ?? v.value) || "none";
  const range = p.slider && p.declared ? `${formatNumber(p.slider.min)} to ${formatNumber(p.slider.max)}${unit}` : undefined;
  return { name: p.name.slice(0, 120), heading: (p.heading || p.name).slice(0, 200), value: value.slice(0, 200), ...(range ? { range } : {}) };
}

const slidersOf = async (code: string) => (await panelOf(code)).params.map(sliderOf);

/** A file's text, where it is text: UTF-8 without a NUL. */
const textOf = (body: Uint8Array): string | undefined => {
  if (body.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return undefined;
  }
};

/** The project's files as program.json carries them, main.py first; hidden files, compiled ones, and Python that is not text stay here. */
async function programOf(s: Session): Promise<PublishedProgram> {
  const files: PublishedProgram["files"] = [{ path: BUILD123D.main, text: s.code }];
  for (const [path, body] of [...(await filesOf(s.filesId))].sort(([a], [b]) => a.localeCompare(b))) {
    if (!safeProjectPath(path) || UNSHARED.test(path)) continue;
    const text = textOf(body);
    if (text === undefined && PYTHON.test(path)) continue;
    files.push(text === undefined ? { path, base64: Buffer.from(body).toString("base64") } : { path, text });
  }
  return { format: 1, files };
}

const MB = (n: number) => `${Math.ceil(n / 1024 / 1024)} MB`;

/** The files of the page: of the part as it is built now, as chosen, with the version they are of, or why there is none to publish. */
async function pageFiles(s: Session, chose: Chosen): Promise<{ files: Partial<Record<PublishedFile, Uint8Array>>; version: number } | Unasked> {
  await settled(s);
  await rehydrate(s);
  if (!s.shown) return { refused: "nothing is built yet: there is no part to publish" };
  if (s.report?.ok === false || isStale(s)) return { refused: "the program does not build now: fix it or undo, then publish" };
  const was = builtNow(s);
  const made: Partial<Record<PublishedFile, Uint8Array>> = {};
  for (const [file, format] of [["part.glb", "glb"], ["part.stl", "stl"], ["part.3mf", "3mf"]] as const) {
    const exported = await exportFile(s, format);
    if (!exported) return { refused: "nothing is built yet: there is no part to publish" };
    if ("refused" in exported) return { refused: exported.refused };
    made[file] = new Uint8Array(await new Response(exported.body as BodyInit).arrayBuffer());
  }
  const mesh = partOf(hardwareView(s) ?? s)!;
  const [picture] = await inBox("pictures", mesh, { views: ["isometric"], corner: pictureCorner(made["part.glb"]!), width: 1200, height: 900 });
  if (!picture) return { refused: "the part's picture could not be made" };
  made["part.png"] = Buffer.from(picture.dataUrl.slice(picture.dataUrl.indexOf(",") + 1), "base64");
  const report = s.shown.report as CadReport;
  const program = chose.program ? await programOf(s) : undefined;
  const part: PublishedPart = {
    format: 2,
    name: (s.title?.trim() || "Untitled part").slice(0, PUBLISHED_NAME_MOST),
    size: (report.bbox?.size ?? [0, 0, 0]).map((n) => Math.round(n * 100) / 100) as PublishedPart["size"],
    pieces: Math.max(1, Math.min(10_000, report.pieces ?? report.bodyVolumes?.length ?? 1)),
    filaments: (report.colors ?? []).filter((c) => /^#[0-9a-f]{6}$/i.test(c)).slice(0, 32),
    ...(chose.request ? { request: chose.request } : {}),
    listed: chose.listed,
    license: chose.license,
    ...(chose.category ? { category: chose.category } : {}),
    sliders: program ? (await slidersOf(s.code)).slice(0, 200) : [],
    app: ((await desktopApp())?.app ?? appCommit()?.slice(0, 12) ?? "source").slice(0, 40),
  };
  made["og.png"] = renderOgCard(made["part.png"], part, { hasProgram: Boolean(program) });
  made["part.json"] = new TextEncoder().encode(JSON.stringify(part));
  if (program) {
    const json = new TextEncoder().encode(JSON.stringify(program));
    if (json.length > PROGRAM_MOST) return { refused: `its program's files are ${MB(json.length)}, over the ${MB(PROGRAM_MOST)} a shared program may be: share it without its larger files, or publish it without its program` };
    made["program.json"] = json;
  }
  const baseBytes = Object.values(made).reduce((sum, f) => sum + f.length, 0);
  if (baseBytes > PUBLISHED_MOST) return { refused: `its files are ${MB(baseBytes)}, over the ${MB(PUBLISHED_MOST)} a published part may be: make it simpler, or publish it in pieces` };
  // Native viewer meshes and scene metadata are optional: build best-effort and include only while within the remaining upload budget.
  await attachViewerScene(s, report, made, PUBLISHED_MOST - baseBytes);
  // Exact B-Rep STEP is optional: attach best-effort within the remaining upload budget.
  const usedBytes = Object.values(made).reduce((sum, f) => sum + f.length, 0);
  await attachStep(s, made, PUBLISHED_MOST - usedBytes);
  // Exporting takes a while, and the part may change meanwhile: a page is of one version, whole.
  if (!stillBuilt(s, was)) return { refused: "the part changed while its files were made: publish it again" };
  return { files: made, version: was.version };
}

/** Attach an optional STEP solid (`part.step`) on a best-effort basis within `budget` bytes. */
async function attachStep(s: Session, made: Partial<Record<PublishedFile, Uint8Array>>, budget: number): Promise<void> {
  if (budget <= 0) return;
  try {
    const exported = await exportFile(s, "step");
    if (!exported || "refused" in exported) return;
    const bytes = new Uint8Array(await new Response(exported.body as BodyInit).arrayBuffer());
    if (bytes.length <= budget && isStepFile(bytes)) made["part.step"] = bytes;
  } catch {
    // Best-effort only: older and over-budget parts publish without STEP.
  }
}

/** Attach optional native viewport files (`part.mesh`, `hardware.mesh`, `scene.json`) on a best-effort basis within `budget` bytes. */
async function attachViewerScene(s: Session, report: CadReport, made: Partial<Record<PublishedFile, Uint8Array>>, budget: number): Promise<void> {
  if (!s.shown || budget <= 0) return;
  try {
    const readStoredMesh = async (key: string): Promise<Uint8Array | undefined> => {
      const stream = await streamMade(key);
      if (!stream) return undefined;
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      return isMeshBinary(bytes) ? bytes : undefined;
    };
    const nativeMesh = await readStoredMesh(await buildMesh(s.shown));
    if (!nativeMesh || nativeMesh.length > budget) return;

    const hw = hardwareView(s);
    const hwMesh = hw?.shown ? await readStoredMesh((await hardwareMesh(hw)) ?? (await buildMesh(hw.shown))).catch(() => undefined) : undefined;
    const madeInfo = madeOf(s.shown);
    const fallbackNames = madeInfo && !madeInfo.names ? await pieceNames(objects(s.shown.output, !!madeInfo.bought)).catch(() => undefined) : undefined;
    const parts = partsOf(madeInfo, fallbackNames);
    const viewFields = treeViewFields(s, report);
    const [printedExplode, hardwareExplode] = await Promise.all([
      explodeView(s).catch(() => null),
      hw ? explodeView(hw).catch(() => null) : null,
    ]);
    const printedExplodeMap = printedExplode && printedExplode.pieces.length > 1 ? printedExplode.map : undefined;
    const hardwareExplodeMap = hardwareExplode && hardwareExplode.pieces.length > 1 ? hardwareExplode.map : undefined;
    const printedMotions = treeMoments(s);
    const printedBed = treePrintedPose(s);
    const hardwareMotions = hw ? treeMoments(hw) : null;

    const encodeScene = (withHardware: boolean): Uint8Array | undefined => {
      const explodeSlider = viewFields.explode ?? (withHardware && hardwareExplodeMap ? { min: 0, max: 100, step: 1, value: 0 } : undefined);
      const scene: PublishedScene = {
        format: 1,
        ...(parts.length ? { parts } : {}),
        ...(explodeSlider ? { explodeSlider } : {}),
        ...(printedExplodeMap || (withHardware && hardwareExplodeMap)
          ? {
              explode: {
                ...(printedExplodeMap ? { printed: printedExplodeMap } : {}),
                ...(withHardware && hardwareExplodeMap ? { hardware: hardwareExplodeMap } : {}),
              },
            }
          : {}),
        ...(viewFields.motions?.length ? { motions: viewFields.motions } : {}),
        ...(printedMotions?.length || printedBed?.length || (withHardware && hardwareMotions?.length)
          ? {
              poses: {
                ...(printedMotions?.length || printedBed?.length
                  ? { printed: { motions: printedMotions ?? [], ...(printedBed?.length ? { printed: printedBed } : {}) } }
                  : {}),
                ...(withHardware && hardwareMotions?.length ? { hardware: { motions: hardwareMotions } } : {}),
              },
            }
          : {}),
        ...(withHardware ? { hasHardware: true } : {}),
        ...(printedBed?.length ? { hasPrintedPose: true } : {}),
      };
      const json = JSON.stringify(scene);
      const bytes = new TextEncoder().encode(json);
      return bytes.length <= SCENE_LIMITS.bytes && readPublishedScene(json) ? bytes : undefined;
    };

    // Prefer including hardware.mesh when it fits in budget; otherwise fall back to part.mesh + scene.json alone.
    if (hwMesh) {
      const withHw = encodeScene(true);
      if (withHw && nativeMesh.length + hwMesh.length + withHw.length <= budget) {
        made["part.mesh"] = nativeMesh;
        made["hardware.mesh"] = hwMesh;
        made["scene.json"] = withHw;
        return;
      }
    }
    const withoutHw = encodeScene(false);
    if (withoutHw && nativeMesh.length + withoutHw.length <= budget) {
      made["part.mesh"] = nativeMesh;
      made["scene.json"] = withoutHw;
    } else if (!withoutHw && nativeMesh.length <= budget) {
      made["part.mesh"] = nativeMesh;
    }
  } catch {
    // Best-effort only: part.glb remains the guaranteed fallback on the site.
  }
}

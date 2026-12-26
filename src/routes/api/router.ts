import { ABOUT } from "../../account/about";
import { AGENT_BUSY, AGENT_CHAT, AGENT_CODING_AGENTS, AGENT_DOC_ROUTES, AGENT_SETUP, AGENT_SPEECH, AGENT_SPEECH_READY } from "../../agent/server";
import { MOTION_ROUTE } from "../../cad/checks/motion";
import { useInPart } from "../../cad/import/command";
import { done as SHEET_DONE, fit as FIT, photo as SHEET_PHOTO, picture as SHEET_PICTURE, sheet as SHEET, size as SIZE } from "../../cad/measure/routes";
import { BOM as BOM_POST, ON_HAND, SHOPPING } from "../../cad/print/bom/routes";
import { PRINTER_CAMERA_ROUTE, PRINTER_CONFIG, PRINTER_CONTROL_ROUTE } from "../../cad/print/bambu/routes";
import { LOADED, PRINTER_CHOSEN } from "../../cad/print/chosen";
import { INVENTORY_ROUTE } from "../../cad/print/inventory/inventory";
import { ASSEMBLY_GUIDE, BOM as PRINT_BOM, CHOICES, GCODE, LAYERS, PICTURE as PRINT_PICTURE, PLATES_MESH, PRESET, PRESETS, PRINT, PRINT_OBJECTS, SEND as PRINT_SEND, SLICE, SLICES, TEST as PRINT_TEST, TEST_FILE as PRINT_TEST_FILE } from "../../cad/print/routes";
import { BUILD_MESH, DRAWINGS, HANDLES, MESH, PICTURE, POINTING, SOURCE } from "../../cad/routes";
import { MAKING_MESH_ROUTE, MAKING_ROUTE } from "../../cad/making/routes";
import { PHYSICS_ROUTE } from "../../cad/physics/routes";
import { STUDIES_ROUTE } from "../../cad/study/routes";
import { SIM_ROUTE } from "../../cad/sim/routes";
import { PARTS_ROUTE } from "../../commands/project";
import { json } from "@platform/shared/response.ts";
import { type Call, handled, type Handlers, type Method, onDocument, type OnDocument } from "./-guard";
import { HANDLERS as DESKTOP_HOME } from "./desktop/home";
import { HANDLERS as EXAMPLES } from "./examples";
import { HANDLERS as HEALTH } from "./health";
import { HANDLERS as KIT_BY_SLUG } from "./kits/$slug";
import { HANDLERS as KITS_INDEX } from "./kits/index";
import { HANDLERS as MCP } from "./mcp";
import { HANDLERS as MCP_DOOR } from "./mcp-door";
import { HANDLERS as QUIET } from "./quiet";
import { HANDLERS as REPORT_BY_ID } from "./reports/$id";
import { HANDLERS as REPORTS_INDEX } from "./reports/index";
import { HANDLERS as SESSION_CHANGES } from "./session/$id/changes";
import { HANDLERS as SESSION_DOCUMENT } from "./session/$id/document";
import { HANDLERS as SESSION_EVENTS } from "./session/$id/events";
import { HANDLERS as SESSION_EXPORT } from "./session/$id/export";
import { HANDLERS as SESSION_FILE } from "./session/$id/file";
import { HANDLERS as SESSION_FILES } from "./session/$id/files/index";
import { HANDLERS as SESSION_INTENDED } from "./session/$id/intended";
import { HANDLERS as SESSION_KITS } from "./session/$id/kits";
import { HANDLERS as SESSION_PANEL } from "./session/$id/panel";
import { HANDLERS as SESSION_PARAMS } from "./session/$id/params";
import { HANDLERS as SESSION_PUBLISHED } from "./session/$id/published";
import { HANDLERS as SESSION_REQUEST } from "./session/$id/request";
import { HANDLERS as SESSIONS } from "./sessions";
import { HANDLERS as SHARED_BY_ID } from "./shared/$id";
import { HANDLERS as SITE_ACCOUNT } from "./site/account";

/**
 * Unified `/api/*` HTTP request router for every server endpoint (documents,
 * CAD, print, measure, import, inventory, MCP, desktop, site, reports, kits,
 * and agent).
 */

type ReadyHandlers<P = Record<string, string>> = Partial<Record<Method, (call: Call<P>) => Response | Promise<Response>>>;
type DocHandlers = Handlers<OnDocument>;

const normalize = (path: string) => (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);
const notAnswered = (method: string, handlers: object) => json({ ok: false, error: `${method} is not answered here` }, 405, { allow: Object.keys(handlers).join(", ") });
const notFound = () => json({ ok: false, error: "nothing is at this address" }, 404);
const badPath = () => json({ ok: false, error: "malformed percent-encoding in path" }, 400);

const STATIC_ROUTES: Record<string, ReadyHandlers> = {
  "/api/busy": { GET: AGENT_BUSY },
  "/api/health": HEALTH,
  "/api/mcp": MCP,
  "/api/desktop/home": DESKTOP_HOME,
  "/api/examples": EXAMPLES,
  "/api/kits": KITS_INDEX,
  "/api/mcp-door": MCP_DOOR,
  "/api/quiet": QUIET,
  "/api/reports": REPORTS_INDEX,
  "/api/sessions": SESSIONS,
  "/api/site/account": SITE_ACCOUNT,
  "/api/about": handled(ABOUT),
  "/api/on-hand": handled(ON_HAND),
  "/api/shopping": handled(SHOPPING),
  "/api/printer": handled(LOADED),
  "/api/printer/chosen": handled(PRINTER_CHOSEN),
  "/api/printer/preset": handled(PRESET),
  "/api/printer/presets": handled(PRESETS),
  "/api/printer/config": handled(PRINTER_CONFIG),
  "/api/printer/camera": handled(PRINTER_CAMERA_ROUTE),
  "/api/printer/control": handled(PRINTER_CONTROL_ROUTE),
  "/api/inventory": handled(INVENTORY_ROUTE),
  "/api/chat": handled({ POST: AGENT_CHAT }),
  "/api/agent/coding-agents": handled(AGENT_CODING_AGENTS),
  "/api/agent/setup": handled(AGENT_SETUP),
  "/api/speech": handled(AGENT_SPEECH),
  "/api/speech/ready": handled(AGENT_SPEECH_READY),
};

const DYNAMIC_ROUTES: ReadonlyArray<{ words: readonly string[]; handlers: ReadyHandlers }> = [
  { words: ["kits", "$slug"], handlers: KIT_BY_SLUG },
  { words: ["reports", "$id"], handlers: REPORT_BY_ID },
  { words: ["shared", "$id"], handlers: SHARED_BY_ID },
];

const doc = (handlers: DocHandlers): ReadyHandlers<{ id: string } & Record<string, string>> => onDocument(handlers);

const DOC_ROUTES: ReadonlyArray<{ words: readonly string[]; handlers: ReadyHandlers<{ id: string } & Record<string, string>> }> = [
  { words: ["changes"], handlers: SESSION_CHANGES },
  { words: ["document"], handlers: SESSION_DOCUMENT },
  { words: ["events"], handlers: SESSION_EVENTS },
  { words: ["export"], handlers: SESSION_EXPORT },
  { words: ["file"], handlers: SESSION_FILE },
  { words: ["files"], handlers: SESSION_FILES },
  { words: ["intended"], handlers: SESSION_INTENDED },
  { words: ["kits"], handlers: SESSION_KITS },
  { words: ["panel"], handlers: SESSION_PANEL },
  { words: ["params"], handlers: SESSION_PARAMS },
  { words: ["published"], handlers: SESSION_PUBLISHED },
  { words: ["request"], handlers: SESSION_REQUEST },
  { words: ["mesh"], handlers: doc(MESH) },
  { words: ["mesh", "$name"], handlers: doc(BUILD_MESH) },
  { words: ["pointing"], handlers: doc(POINTING) },
  { words: ["source"], handlers: doc(SOURCE) },
  { words: ["source", "handles"], handlers: doc(HANDLES) },
  { words: ["picture"], handlers: doc(PICTURE) },
  { words: ["drawings"], handlers: doc(DRAWINGS) },
  { words: ["motion"], handlers: doc(MOTION_ROUTE) },
  { words: ["physics"], handlers: doc(PHYSICS_ROUTE) },
  { words: ["making"], handlers: doc(MAKING_ROUTE) },
  { words: ["making", "mesh", "$build"], handlers: doc(MAKING_MESH_ROUTE) },
  { words: ["studies"], handlers: doc(STUDIES_ROUTE) },
  { words: ["sim"], handlers: doc(SIM_ROUTE) },
  { words: ["files", "import"], handlers: doc({ POST: useInPart }) },
  { words: ["sheet"], handlers: doc(SHEET) },
  { words: ["sheet", "done"], handlers: doc(SHEET_DONE) },
  { words: ["sheet", "photo"], handlers: doc(SHEET_PHOTO) },
  { words: ["sheet", "picture"], handlers: doc(SHEET_PICTURE) },
  { words: ["fit"], handlers: doc(FIT) },
  { words: ["size"], handlers: doc(SIZE) },
  { words: ["parts"], handlers: doc(PARTS_ROUTE) },
  { words: ["print"], handlers: doc(PRINT) },
  { words: ["print", "choices"], handlers: doc(CHOICES) },
  { words: ["print", "plates"], handlers: doc(PLATES_MESH) },
  { words: ["print", "slices"], handlers: doc(SLICES) },
  { words: ["print", "slice"], handlers: doc(SLICE) },
  { words: ["print", "gcode"], handlers: doc(GCODE) },
  { words: ["print", "send"], handlers: doc(PRINT_SEND) },
  { words: ["print", "objects"], handlers: doc(PRINT_OBJECTS) },
  { words: ["print", "picture"], handlers: doc(PRINT_PICTURE) },
  { words: ["print", "guide"], handlers: doc(ASSEMBLY_GUIDE) },
  { words: ["print", "layers"], handlers: doc(LAYERS) },
  { words: ["print", "test"], handlers: doc(PRINT_TEST) },
  { words: ["print", "test", "file"], handlers: doc(PRINT_TEST_FILE) },
  { words: ["bom"], handlers: doc({ GET: PRINT_BOM.GET, POST: BOM_POST.POST }) },
  { words: ["conversation"], handlers: doc(AGENT_DOC_ROUTES.conversation) },
  { words: ["queue"], handlers: doc(AGENT_DOC_ROUTES.queue) },
  { words: ["stream"], handlers: doc(AGENT_DOC_ROUTES.stream) },
  { words: ["stop"], handlers: doc(AGENT_DOC_ROUTES.stop) },
  { words: ["permission"], handlers: doc(AGENT_DOC_ROUTES.permission) },
  { words: ["question"], handlers: doc(AGENT_DOC_ROUTES.question) },
  { words: ["messages"], handlers: doc(AGENT_DOC_ROUTES.messages) },
  { words: ["media", "$hash"], handlers: doc(AGENT_DOC_ROUTES.media) },
  { words: ["turns"], handlers: doc(AGENT_DOC_ROUTES.turns) },
  { words: ["conversations"], handlers: doc(AGENT_DOC_ROUTES.conversations) },
  { words: ["voice", "start"], handlers: doc(AGENT_DOC_ROUTES.voiceStart) },
  { words: ["voice", "stream"], handlers: doc(AGENT_DOC_ROUTES.voiceStream) },
  { words: ["voice", "stop"], handlers: doc(AGENT_DOC_ROUTES.voiceStop) },
];

function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function matchWords(pattern: readonly string[], segments: readonly string[], seed: Record<string, string>): Record<string, string> | "bad" | undefined {
  if (pattern.length !== segments.length) return undefined;
  if (pattern.some((word, i) => !word.startsWith("$") && word !== segments[i])) return undefined;
  const params = { ...seed };
  for (let i = 0; i < pattern.length; i++) {
    const word = pattern[i]!;
    if (!word.startsWith("$")) continue;
    const value = decodeSegment(segments[i]!);
    if (value === undefined) return "bad";
    params[word.slice(1)] = value;
  }
  return params;
}

function invoke<P extends Record<string, string>>(handlers: ReadyHandlers<P>, request: Request, params: P): Promise<Response> {
  const handler = handlers[request.method as Method];
  return Promise.resolve(handler ? handler({ request, params }) : notAnswered(request.method, handlers));
}

/** Dispatch an HTTP request under `/api/*` to its route handler. */
export async function handleApi(request: Request): Promise<Response> {
  const path = normalize(new URL(request.url).pathname);
  const direct = STATIC_ROUTES[path];
  if (direct) return invoke(direct, request, {});

  const [, api, ...rest] = path.split("/");
  if (api !== "api") return notFound();

  if (rest[0] === "session" && rest[1]) {
    const id = decodeSegment(rest[1]);
    if (id === undefined) return badPath();
    const sub = rest.slice(2);
    for (const route of DOC_ROUTES) {
      const matched = matchWords(route.words, sub, { id });
      if (matched === "bad") return badPath();
      if (matched) return invoke(route.handlers, request, matched as { id: string } & Record<string, string>);
    }
    return notFound();
  }

  for (const route of DYNAMIC_ROUTES) {
    const matched = matchWords(route.words, rest, {});
    if (matched === "bad") return badPath();
    if (matched) return invoke(route.handlers, request, matched);
  }

  return notFound();
}

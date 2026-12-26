import { Button } from "@platform/ui/button.tsx";
import { DropdownMenuItem } from "@platform/ui/dropdown-menu.tsx";
import { BoxIcon, DownloadIcon, type LucideIcon, PackageIcon, PencilIcon, PrinterIcon, SparklesIcon } from "lucide-react";
import type { ComponentType, ReactNode } from "react";
import { modelFormat, nativeCad } from "../../cad/import/formats";
import { isOpen } from "../../cad/measure/sheet";
import type { SheetSummary } from "../../cad/measure/types";
import { partsToShop } from "../../cad/print/bom/lists";
import type { BomView } from "../../cad/print/bom/types";
import { printsInColors } from "../../cad/print/shared";
import type { CheckItem, DocumentView } from "../../shared/types";
import { useLabs } from "../account/door";
import type { TabProps } from "../workbench/rail";
import { SheetButton, SheetCard, SheetWaiting } from "./measure/SheetCard";
import { useOnHand } from "./print/BoughtParts";
import { PrintTab } from "./print/PrintTab";
import { type PrintView, showPrintView } from "./print/shown";
import { sendJson } from "@platform/ui/fetch.ts";

/** One motion of a mechanism, as Play is told it once it has played. */
export interface Loop {
  ok: boolean;
  frames: number;
  faults: Array<{ frame: number; kind: string; message: string }>;
  collided: number;
}

/** Parameter-sweep and motion-loop check UI copy and matchers. */
export const CAD_CHECKS = {
  panel: {
    ask: "Check ranges",
    title: "Set every parameter to the ends of its range, one at a time, and render the part at each value: it finds controls wired to nothing, and range ends that do not build. The panel does this by itself when a new version of a part that renders quickly enough comes in while it is open.",
    running: "Checking…",
    done: "Ranges sampled",
  },
  section: {
    title: "Parameters",
    mine: (item: CheckItem) => !!item.param || item.id.startsWith("sweep"),
    running: "Sampling the ranges…",
    none: "Not sampled yet.",
    pending: "ranges not checked",
  },
  loop: {
    path: "motion",
    label(m: Loop): string {
      const broke = m.faults.filter((f) => f.kind === "broke").length;
      if (m.collided && m.collided === m.frames) return `overlaps at all ${m.frames}`;
      if (m.collided) return `collides at ${m.collided} of ${m.frames}`;
      if (broke) return `breaks at ${broke} of ${m.frames}`;
      return `only ${m.frames} positions checked`;
    },
    about: "A mechanism that works has the same volume wherever it is; where it drops, parts are in the same place at once. A position that does not build fails too.",
  },
} as const;

/**
 * A request a button of the page asks the rail's agent with, by the name
 * the server words it under (src/commands/requests.ts), as the page offers
 * it: its command in the message box, what the conversation shows of the
 * turn it starts, whether the document as the page holds it has anything to
 * ask it of, and whether a button with no words of its own puts the command
 * in the message box for words after it (`fills`: the BOM's /shop, for a
 * shop's name) rather than asking at once (print's /ams). Fix is the workbench's own, the status
 * bar's button.
 */
interface PageRequest {
  name: string;
  command: { description: string; takesText?: boolean };
  display(text: string): string;
  /**
   * Whether the document has anything to ask it of: a hook, so it can read
   * what the page reads besides the view (the BOM's, what is on hand). The
   * page's requests are its for its life, so the rail calls every one's
   * each time it draws, in the same order.
   */
  useOffered(view: DocumentView | null): boolean;
  fills?: true;
}

/** Workbench button and slash-command requests offered on CAD documents. */
export const CAD_REQUESTS: readonly PageRequest[] = [
  {
    name: "shop",
    command: { description: "The agent finds a shop's page for each part to buy that has no link; a shop's name after it searches that shop", takesText: true },
    display: (shop) => `Find shop links for the parts to buy${shop ? `, at ${shop}` : ""}`,
    useOffered: (view: (DocumentView & BomView) | null) => {
      const hasBought = (view?.bought?.length ?? 0) > 0;
      const stock = useOnHand(hasBought)?.items;
      return !!view && hasBought && partsToShop(view.bought ?? [], view.purchases, stock).length > 0;
    },
    fills: true,
  },
  {
    name: "ams",
    command: { description: "The agent reworks the part so an AMS wastes less filament changing colors, as Optimize for AMS on the Print tab does" },
    display: () => "Optimize for AMS printing",
    useOffered: (view) => !!view && printsInColors(view.report),
  },
  {
    name: "try",
    command: { description: "The agent sets the part up to be tried in use, on its Try it tab; words after it say doing what", takesText: true },
    display: (doing) => `Set it up to be tried in use${doing ? `: ${doing}` : ""}`,
    useOffered: (view) => {
      const labs = useLabs();
      return !!view && !!labs;
    },
  },
  {
    name: "steps",
    command: { description: "The agent writes how the part is made and put together, for its Build it tab", takesText: true },
    display: (about) => `Show how it goes together${about ? `: ${about}` : ""}`,
    useOffered: (view) => !!view,
  },
  {
    name: "study",
    command: { description: "The agent adds a study: a tab that shows what the part does as one thing changes; words after it say what", takesText: true },
    display: (of) => `Study ${of || "what matters most to it"}`,
    useOffered: (view) => !!view,
    fills: true,
  },
  {
    name: "safety",
    command: { description: "The agent looks the part over for what could hurt someone: advice, not a certification", takesText: true },
    display: (focus) => `Check its safety${focus ? `: ${focus}` : ""}`,
    useOffered: (view) => !!view,
  },
];

interface FileList {
  files: ReadonlyArray<{ path: string; size: number }>;
  main: string;
  sources: readonly string[];
  placed: ReadonlySet<string>;
}

interface FileCall {
  path: string;
  name: string;
  busy: boolean;
  disabled: boolean;
  base: string;
  act(what: string, request: () => Promise<Response>): void;
  ask(words: string): void;
}

interface FileParts {
  icon?: ComponentType<{ className?: string }>;
  note?: string;
  action?: ReactNode;
  menu?: ReactNode;
}

/** Files tab row helpers and actions for imported 3D model and native CAD files. */
export const CAD_FILE_HELPER = {
  of({ files, main, sources, placed }: FileList) {
    const made = new Set(files.flatMap((f) => sources.filter((ext) => f.path.endsWith(ext)).map((ext) => f.path.slice(0, -ext.length))));
    return ({ path, name, busy, disabled, base, act, ask }: FileCall): FileParts | undefined => {
      const format = modelFormat(path);
      const native = nativeCad(path);
      if (!format && !native) return undefined;
      const model = !!format && !made.has(path.slice(0, path.lastIndexOf("/")));
      const use = () => act(`Placing ${path} in the part…`, () => sendJson(`${base}/files/import`, { path }));
      return {
        icon: BoxIcon,
        ...(native ? { note: `${name} is ${native}.` } : {}),
        ...(model
          ? {
              action: placed.has(path) ? (
                <span className="shrink-0 text-dim text-meta" title={`${main} places it already. Undo or History takes that back.`}>
                  In part
                </span>
              ) : (
                <Button size="xs" variant="outline" disabled={disabled} onClick={use} title="Place it in the part as it is: a mesh to cut, drill and add to. No model runs.">
                  Use in part
                </Button>
              ),
              menu: (
                <DropdownMenuItem
                  disabled={busy}
                  onSelect={() =>
                    ask(
                      format === "kicad"
                        ? `Design a 3D-printable enclosure for ${path} using its board outline, mounting holes, and component placements.`
                        : `Rebuild ${path} as a parametric part, with its main sizes as parameters, and check it against the file until they match.`,
                    )
                  }
                >
                  <SparklesIcon className="mr-2 size-4" /> {format === "kicad" ? "Design an enclosure…" : "Rebuild as parameters…"}
                </DropdownMenuItem>
              ),
            }
          : {}),
      };
    };
  },
  takes: "a STEP, an STL or a KiCad PCB",
  empty: "use a model in the part as it is or have it rebuilt as parameters",
};

/** App-bar button and conversation notice shown while a measuring sheet awaits answers. */
export function CAD_WAIT(view: DocumentView, id: string): { button: ReactNode; notice: ReactNode } | undefined {
  const sheet = (view as DocumentView & { sheet?: SheetSummary }).sheet;
  if (!isOpen(sheet)) return undefined;
  const href = `/measure/${encodeURIComponent(id)}`;
  return { button: <SheetButton sheet={{ ...sheet, href }} />, notice: <SheetWaiting id={id} sheet={{ ...sheet, href }} /> };
}

/** Conversation tool-card icons and status copy for CAD, print, measure, and inventory tools. */
export const CAD_TOOL_CARDS: Readonly<Record<string, { icon?: LucideIcon; words: [running: string, done: string, failed?: string] }>> = {
  library_docs: { words: ["Looking up a library", "Looked up a library"] },
  offer_kit: { icon: PackageIcon, words: ["Putting a kit in", "Put a kit in", "Did not put the kit in"] },
  read_drawings: { icon: PencilIcon, words: ["Reading your drawings", "Read your drawings"] },
  draw_on_part: { icon: PencilIcon, words: ["Drawing on the part", "Drew on the part"] },
  check_params: { words: ["Checking the parameter ranges", "Checked the parameter ranges"] },
  check_motion: { words: ["Checking the motion", "Checked the motion"] },
  check_physics: { words: ["Running physics trials", "Ran physics trials"] },
  check_load: { words: ["Running structural FEA", "Ran structural FEA"] },
  export_model: { icon: DownloadIcon, words: ["Exporting", "Exported"] },
  inventory: { icon: PackageIcon, words: ["Reading your inventory", "Read your inventory"] },
  measure: { words: ["Making a measuring sheet", "Made a measuring sheet"] },
  check_print: { words: ["Checking the print", "Checked the print"] },
  test_print: { words: ["Making a test print", "Made a test print"] },
  send_print: { icon: PrinterIcon, words: ["Preparing print job", "Prepared print job", "Could not prepare print job"] },
};

/** Renders the measuring-sheet card in the conversation when a `measure` call awaits user input. */
export function measureCard({ input, text, waits }: { input: unknown; text: string; waits: boolean }): ReactNode | undefined {
  return waits ? <SheetCard input={input} text={text} /> : undefined;
}

interface CadTab {
  id: string;
  label: string;
  title?: string;
  component: ComponentType<TabProps>;
  bar?: LucideIcon;
}

/** Inspector tabs added for CAD documents (between Files and History). */
export const CAD_TABS: readonly CadTab[] = [
  {
    id: "print",
    label: "Print",
    title: "Set and slice the print plate by plate, what it takes, and the steps to print, assemble and test it",
    component: PrintTab,
    bar: PrinterIcon,
  },
];

interface WorkbenchHandle {
  sessionId: string | null;
  showTab(id: string): void;
}

interface CadCommand {
  name: string;
  description: string;
  run(bench: WorkbenchHandle): (() => void) | undefined;
}

/** The Print tab opened on one of its views, where a document is. */
const showing = (bench: WorkbenchHandle, view: PrintView) =>
  bench.sessionId
    ? () => {
        showPrintView(view);
        bench.showTab("print");
      }
    : undefined;

/** Slash commands that act on the workbench tabs. */
export const CAD_COMMANDS: readonly CadCommand[] = [
  {
    name: "print",
    description: "Show the Print tab's plates, to set, slice and print them",
    run: (bench) => showing(bench, "slice"),
  },
  {
    name: "bom",
    description: "Show the bill of materials (BOM), the Print tab's parts",
    run: (bench) => showing(bench, "parts"),
  },
];

interface CadLink {
  label: string;
  href: string;
  about: string;
  icon: ComponentType<{ className?: string }>;
  command: { name: string; description: string };
}

/** Standalone page links shown in the app bar menu and message-box slash commands. */
export const CAD_LINKS: readonly CadLink[] = [
  {
    label: "Inventory",
    href: "/inventory",
    about: "What you have on hand, for every part",
    icon: PackageIcon,
    command: { name: "inventory", description: "Open the inventory: what you have on hand" },
  },
];

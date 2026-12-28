import { BUILD123D } from "../cad/build123d/names";
import { CAD_GUIDE, LIBRARIES, writing } from "../cad/guide";
import { INVENTORY_SECTION } from "../cad/print/inventory/inventory";
import { CAD_WORDS } from "../cad/words";
import { type ChecksSaid, checks, checksSaid } from "../engine/checks/check";
import { brand } from "../shared/built";
import { PROJECT_SECTION } from "./project";
import { commandNames } from "./table";

function librarySection(): string {
  const what = `Anything that exists outside this conversation — ${CAD_WORDS.guide.lookups} — is looked up, not taken from your training knowledge; an ordinary shape or a routine edit needs none. Take working code and published sizes in this order:`;
  const rungs = [LIBRARIES.docs, LIBRARIES.web, "Your own code and sizes from your training knowledge, last."];
  return [
    "## Libraries: reuse before you write",
    what,
    ...rungs.map((rung, i) => `${i + 1}. ${rung}`),
    "Assume the part is for personal, non-commercial use unless the user says otherwise, so open-source and non-commercial libraries, fonts, and models (such as GPL, AGPL, or CC BY-NC) are fine to use without asking. Record each source and its license in SOURCES.md.",
  ].join("\n");
}

function documentSection({ said, door }: SectionInputs): string {
  const words = CAD_WORDS.guide;
  const main = BUILD123D.main;
  const app = door === "app";
  const folder = `the project's workspace folder (${app ? "your working directory" : "the `workspace` path returned by open_document"})`;
  // The app's own turn ends at its completion gate (agent/turn/gate.ts), which runs every check itself; a client outside has no gate, so its checks are its own to run.
  const handover = app
    ? "- When you end your turn, the app builds what is left unbuilt and checks the finished part. What it finds unmet comes back to you: repair it and build again, or say in your reply why it stays."
    : said.tools.size
      ? "- Run the checks below that apply before you hand the work over."
      : "";
  // The app's agent runs its commands on the person's own computer with the app's own Python first (src/agent/python.ts); a client outside keeps its own ways.
  const python = app
    ? "\n- `python` and `python3` in your commands are the app's own Python, which build_project runs main.py with: its build123d, OCP and numpy, at the build's versions, with its fonts and fixes; another copy is set aside. Other packages run through uv: `uv run -q --with pillow python script.py`, a project's script naming them in a `# /// script` header; with no uv, `python3 -m pip install` puts one in your own environment."
    : "";
  return `## How the document works
The document is a project living in the workspace folder: ${main}, the program the panel edits, and the supporting files beside it — assets/ (the photos and documents the person added, and files a program reads), SOURCES.md for where things came from. ${words.native(folder)}. ${words.inspect}. ${words.build} and get the build's report: errors and warnings with the line and file they are on, ${words.report}. ${words.pictures}${words.look}${app ? "" : " These tools work on the document each call names: pass document, the id open_document returned, with every call. Call show_document once a build is ready for the person to inspect inline in the chat, not on every intermediate build."}

- ${words.title}.
- A report's faults are what to repair. Its observations are information: act on them when the request is about them, and otherwise leave them: a remaining note is not a reason for another build, and goes in your reply only when it changes the result. A report is never empty.
- A build that fails keeps the files for you to repair; ${words.lastGood} stays on screen.
- To change something, edit the program's parameters. Do not append a correction on top of a mistake.
- Keep user-facing parameters in ${main}, where the panel reads them.
- To show a setting — one option of a choice, the part at another size — turn it with set_param, as the panel's control does: the panel's Reset still goes back to the values you wrote. Change a value in ${main} only when the default itself should change.${python}
${handover}`;
}

const HANDING_OVER = `## Handing over\nThe reply ${CAD_WORDS.guide.handover}`;

const REPORTED: Record<Door, string> = {
  app: "The user sees the draft as a card in the conversation and decides whether to send or dismiss it: mention it in a sentence at most.",
  mcp: "Tell the user in a sentence that you drafted it and give them the review link report_issue returned; nothing is sent until they click Send report there.",
};

export type Door = "app" | "mcp";

export interface SectionInputs {
  said: ChecksSaid;
  commands: ReadonlySet<string>;
  door: Door;
}

/** A section of the modeling guide: its id, a topic read_guide offers, and its text for a door, none where it has nothing to say there. */
export interface PlacedSection {
  readonly id: string;
  text(inputs: SectionInputs): string | undefined;
}

/** How a part comes to be at all: the guide's first section, and the server's instructions (mcp/instructions.ts). */
export const BUILDING = `You build parts by writing ${BUILD123D.name} programs in main.py and calling build_project — never by running ${BUILD123D.name} directly as the final build. There is no other way to create ${CAD_WORDS.guide.made}: describing a part in prose builds nothing. You are encouraged to run quick Python/uv scratch scripts for math, geometry solvers, SVG/photo tracing, or mesh analysis whenever code is faster or more accurate than guessing.`;

const CORE = {
  building: () => `## How a part is made\n${BUILDING}`,
  document: documentSection,
  libraries: librarySection,
  talking: () => HANDING_OVER,
  reporting: ({ door }: SectionInputs) => `## Reporting a problem with ${brand().name}
report_issue drafts a report locally for the user to review and optionally send to the people who build ${brand().name} — nothing is sent until they click Send report. Draft one when the fault is ${brand().name}'s rather than this part's, so the next document would meet it too: a fix you had to make in this part for something ${brand().name} should do itself — in a tool, a check, library_docs, the renders, this guide, or a library gap; a tool or check that fails the same way each time; the user frustrated with the app; or something the request needs that ${brand().name} lacks. Never for this part's own design mistakes. One draft per issue in a conversation, created when you meet it, and the work carries on. ${REPORTED[door]}`,
} satisfies Record<string, PlacedSection["text"]>;

export type Guide = Readonly<Record<string, string>>;

export const NOTHING_TO_REVIEW = "There is nothing built to review: the document has no version yet, or its latest does not build.";

export function reviewRequest(version: number, focus: string): string {
  return [
    ...CAD_WORDS.review(version, focus),
    "End the reply, after the report, with one question to the person: what to do about them, with these choices: Fix them — fix every confirmed problem and build; Save as a note — write the findings as reported to a new Markdown note in notes/, changing nothing else; Talk it over — answer questions about them, changing nothing until asked; Dismiss — leave everything as it is. With no problem found, say so with what you checked, and ask nothing.",
  ].join("\n\n");
}

/** The guide's sections by id, in the order it reads: the core's, the library's, CAD's (cad/guide.ts) and each tool's own. */
const ORDER = ["building", "document", "work", "units", BUILD123D.id, "parameters", "assembly", "projects", "motion", "tabs", "physics", "checks", "libraries", "photo", "drawings", "models", "fitting", "measuring", "defaults", "bought", "print", "inventory", "talking", "reporting"];

function buildGuide(door: Door, off?: Iterable<string>): Guide {
  const sections: PlacedSection[] = [...Object.entries(CORE).map(([id, text]) => ({ id, text })), { id: BUILD123D.id, text: writing }, ...CAD_GUIDE, INVENTORY_SECTION, PROJECT_SECTION];
  const byId = new Map(sections.map((s) => [s.id, s]));
  const inputs = { said: checksSaid(checks()), commands: commandNames(off), door };
  return Object.fromEntries(
    ORDER.flatMap((id) => {
      const text = byId.get(id)!.text(inputs);
      return text ? [[id, text]] : [];
    }),
  );
}

export const guide = (off?: Iterable<string>): Guide => buildGuide("app", off);

export const external = (off?: Iterable<string>): Guide => buildGuide("mcp", off);

const guideText = (g: Guide): string => Object.values(g).join("\n\n");

const CORE_GUIDE_TOPICS = new Set(["building", "document", "work", "units", "parameters", "checks", "libraries", "talking", BUILD123D.id]);

/** The heading every section opens with (guide.test.ts holds them to it), as the list of topics names it. */
const headingOf = (text: string): string => /^## (.+)$/m.exec(text)?.[1] ?? "";

const TOPIC_HINTS: Readonly<Record<string, string>> = {
  assembly: "multi-piece assemblies, joints, one_piece, exploded()",
  projects: 'multi-part projects and part("name") links',
  motion: "moving mechanisms, animations, snap fits",
  tabs: "what to declare to fill the tabs beside the model",
  physics: "MuJoCo physics, joints, coupling, check_physics",
  photo: "modeling accurately from reference photos",
  drawings: "3D user ink and annotations",
  models: "importing/rebuilding STEP, STL, 3MF, KiCad PCBs",
  fitting: "fitting parts to real objects",
  measuring: "mobile caliper measuring sheets and measured()",
  defaults: "engineering clearances, hardware, printed() layout",
  bought: "declaring screws, magnets, bearings for the BOM",
  print: "printability, supports, pauses, AMS, test/send print, how-to-print.md",
  inventory: "on-hand stock and loaded printer spools",
  reporting: "drafting app bug/gap reports",
};

export function guideTopic(g: Guide, topic?: string): { text: string } | { error: string } {
  const key = topic?.trim().toLowerCase();
  if (key === "all") return { text: guideText(g) };
  const entries = Object.entries(g);
  if (key === "topics") {
    const coreChars = entries.filter(([id]) => CORE_GUIDE_TOPICS.has(id)).reduce((n, [, v]) => n + v.length, 0);
    const allChars = guideText(g).length;
    const lines = [
      "Guide topics (pass topic to read_guide to load only what you need):",
      `- core (~${Math.round(coreChars / 1000)}k chars): essential workflow, ${BUILD123D.name} idioms, parameters, checks, libraries`,
      `- all (~${Math.round(allChars / 1000)}k chars): complete guide`,
      ...entries.map(([id, text]) => `- ${id} (${text.length} chars): ${headingOf(text)}`),
    ];
    return { text: lines.join("\n") };
  }
  if (!key || key === "core") {
    const core = entries.filter(([id]) => CORE_GUIDE_TOPICS.has(id));
    const extra = entries.filter(([id]) => !CORE_GUIDE_TOPICS.has(id));
    return {
      text: [
        ...core.map(([, v]) => v),
        ...(extra.length
          ? [
              [
                "More topics on demand via read_guide({ topic }) — read any that apply to this request:",
                ...extra.map(([id]) => `- ${id}: ${TOPIC_HINTS[id] ?? headingOf(g[id] ?? "")}`),
              ].join("\n"),
            ]
          : []),
      ].join("\n\n"),
    };
  }
  const hit = entries.find(([id]) => id.toLowerCase() === key);
  if (hit) return { text: hit[1] };
  return { error: `unknown guide topic "${topic}"; valid topics: core, topics, all, ${entries.map(([id]) => id).join(", ")}` };
}

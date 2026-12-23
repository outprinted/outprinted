import { z } from "zod";
import { type Briefed, briefOn } from "../document/driver";
import { linkedNames } from "../document/links";
import { addPart, changePart, homeOf, isProject, makeProject, memberNamed, memberOf, projectOf, setLeadPaused } from "../document/projects";
import { documentExists, getSession, type Session, stateOf } from "../document/session";
import { json } from "@platform/shared/response.ts";
import { type Member, settingSaid, TITLE_MAX } from "../shared/types";
import { type Command, type Doc, OK, refused, type Result, STATE_SAID } from "./commands";
import { renamePart } from "./rename";

/**
 * A project's commands, for its lead (the app's agent in the project's chat,
 * or the person's own over MCP): make a part, brief its agent, rename the
 * name it is linked by, and see where every part stands
 * (src/document/projects.ts, links.ts, rename.ts).
 */

const ROLE = z.enum(["reference", "printed"]).describe("reference: a thing the person has, never printed; printed: to print");

const CREATE_PART = z
  .object({
    title: z.string().min(1).describe("e.g. Logic board tray"),
    name: z.string().optional().describe('part("name") links it: a-z, 0-9, dashes; from the title by default'),
    role: ROLE,
    from: z.string().optional().describe("id of a document to copy as this part"),
    brief: z.string().optional().describe("starts its agent on this now (brief_part)"),
  })
  .strict();

/** A project's parts working at once: with its lead, what the app runs (@platform/agent/turn/admit.ts MAX_TURNS); the rest wait their turn (agent/lead.ts). */
export const AT_ONCE = 3;

/** The project a command works in: the document named where it is one, else the one it is a part of. */
async function projectHere(p: Doc): Promise<Session | Result> {
  const s = await p.current();
  return (await homeOf(s)) ?? refused("this document is no project and no part of one", "create_part makes it a project with its first part");
}

const said = (b: Briefed): string => ("started" in b ? "Its agent is working on the brief now." : "queued" in b ? `Its brief waits: ${b.queued}.` : `The brief was not given: ${b.refused}.`);

async function createPart(p: Doc, a: z.infer<typeof CREATE_PART>): Promise<Result> {
  const s = await p.current();
  const project = (await homeOf(s)) ?? s;
  if (a.from !== undefined && !(await documentExists(a.from))) return refused(`no document has the id ${a.from}`, "list_documents shows them");
  const from = a.from !== undefined ? await getSession(a.from) : undefined;
  if (from && isProject(from)) return refused("that document is a project: a part is copied from a part");
  await makeProject(project);
  const made = await addPart(project, { title: a.title, ...(a.name ? { name: a.name } : {}), role: a.role, ...(from ? { from } : {}) });
  if ("refused" in made) return refused(made.refused);
  const { part, member, unbuilt } = made;
  const lines = [`Made ${a.title}, the ${member.role} part ${member.name} of ${project.title ? `"${project.title}"` : "this project"}: document ${part.id}${from ? `, a copy of ${from.title ? `"${from.title}"` : from.id}` : ""}.`];
  if (unbuilt) lines.push(`Its copied program does not build in this project yet: ${unbuilt}. Its part() calls name this project's parts by their names here; mend them in the part's program.`);
  if (a.brief) lines.push(said(await briefOn({ part, project, text: a.brief })));
  return { lines, exit: OK, next: a.brief ? `project_status shows where it stands; part("${member.name}") links it once it has a build` : `brief_part starts its agent; part("${member.name}") links it once it has a build` };
}

const BRIEF_PART = z
  .object({
    part: z.string().min(1).describe("its name or document id"),
    brief: z.string().min(1).describe("what to build and what it must fit, in full: its agent knows nothing else"),
  })
  .strict();

async function briefPart(p: Doc, a: z.infer<typeof BRIEF_PART>): Promise<Result> {
  const project = await projectHere(p);
  if (!("id" in project)) return project;
  const member = memberNamed(project, a.part);
  if (!member) return refused(`the project has no part ${a.part}; its parts are ${project.members?.map((m) => m.name).join(", ") || "none yet"}`, "create_part makes one");
  if (!(await documentExists(member.id))) return refused(`${member.name}'s document ${member.id} is gone`, "create_part makes the part again");
  const part = await getSession(member.id);
  const b = await briefOn({ part, project, text: a.brief });
  if ("refused" in b) return refused(`${part.title ?? member.name}: ${said(b)}`);
  return { lines: [`${part.title ?? member.name}: ${said(b)}`], exit: OK, next: "its report comes back as a message when its turn ends; project_status shows where it stands meanwhile" };
}

const RENAME_PART = z
  .object({
    part: z.string().min(1).describe("its name or document id"),
    name: z.string().min(1).describe('the name part("name") links it by from now: a-z, 0-9, dashes'),
  })
  .strict();

async function renamePartOn(p: Doc, a: z.infer<typeof RENAME_PART>): Promise<Result> {
  const project = await projectHere(p);
  if (!("id" in project)) return project;
  const member = memberNamed(project, a.part);
  if (!member) return refused(`the project has no part ${a.part}; its parts are ${project.members?.map((m) => m.name).join(", ") || "none yet"}`);
  const r = await renamePart(project, member.id, a.name);
  if ("refused" in r) return refused(r.refused);
  if (r.member.name === member.name) return { lines: [`${member.name} is its name already.`], exit: OK };
  const rewrote = r.rewrote.length ? `Rewrote part("${member.name}") in ${r.rewrote.join(", ")}, each a new version.` : `No program linked it.`;
  return { lines: [`${member.name} is now ${r.member.name}: part("${r.member.name}") links it. ${rewrote}`], exit: OK, next: `write part("${r.member.name}") from now; read_document reads a rewritten program` };
}

const PROJECT_STATUS = z.object({}).strict();

/** A part's lines, or the assembly's: what it is (`head`), its version and state, the parts it links and which of their versions it was built against, at which values where not their own, and why its build failed. */
function standingLines(s: Session, head: string, numbers: Map<string, number>): string[] {
  const state = stateOf(s.id);
  const uses = linkedNames(s.code);
  const against = (s.shown?.linked?.links ?? []).map((l) => `${l.name}${l.params ? ` at ${settingSaid(l.params)}` : ""} v${l.number}${(numbers.get(l.name) ?? l.number) > l.number ? ` (v${numbers.get(l.name)} now)` : ""}`);
  const printed = s.printed && s.history.length && s.printed >= s.history.at(-1)!.at ? `printed ${new Date(s.printed).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : undefined;
  return [
    `${head}: ${s.history.length ? `v${s.history.length}` : "no version yet"}${state ? `, ${STATE_SAID[state]}` : ""}${printed ? `, ${printed}` : ""}`,
    ...(uses.length ? [`  links ${uses.join(", ")}${against.length ? `; built against ${against.join(", ")}` : ""}`] : []),
    ...(s.report && !s.report.ok ? [`  build failed: ${(s.report.error ?? "").split("\n")[0]}`] : []),
  ];
}

async function projectStatus(p: Doc): Promise<Result> {
  const project = await projectHere(p);
  if (!("id" in project)) return project;
  const members = project.members ?? [];
  const read = async (m: Member) => ((await documentExists(m.id)) ? await getSession(m.id).catch(() => undefined) : undefined);
  const sessions = await Promise.all(members.map(read));
  const numbers = new Map(members.map((m, i) => [m.name, sessions[i]?.history.length ?? 0] as const).filter(([, n]) => n > 0));
  const here = (await p.current()).id;
  const parts = members.map((m, i) => {
    const s = sessions[i];
    return s ? standingLines(s, `- ${m.name} — ${s.title ? `"${s.title}"` : "untitled"} (${m.role}), document ${s.id}${s.id === here ? " (this document)" : ""}`, numbers) : [`- ${m.name}: its document ${m.id} is gone`];
  });
  const lines = [
    `Project ${project.title ? `"${project.title}"` : "untitled"}, document ${project.id}${here === project.id ? " (this document)" : ""}: ${members.length} part${members.length === 1 ? "" : "s"}; its lead is ${project.leadPaused ? "paused: parts' reports wait for the person" : "woken by its parts' reports"}.`,
    ...parts.flat(),
    ...standingLines(project, "- the assembly, the project's own main.py", numbers),
  ];
  return { lines, exit: OK, next: members.length ? "brief_part gives a part's agent work; read_document reads a part's program" : "create_part makes the first part" };
}

export const PROJECT_COMMANDS: Record<"create_part" | "brief_part" | "rename_part" | "project_status", Command> = {
  create_part: {
    schema: CREATE_PART,
    description:
      'Make a part of this project: its own document, program and chat, which the project\'s programs link by part("name"). Makes a plain document a project, its program the assembly.',
    readOnly: false,
    run: createPart,
  },
  brief_part: {
    schema: BRIEF_PART,
    description: `Start a part's agent on a brief (up to ${AT_ONCE} at once); its reply reports back here.`,
    readOnly: false,
    run: briefPart,
  },
  rename_part: {
    schema: RENAME_PART,
    description: 'Rename a linked part and update every part("old") call across the project.',
    readOnly: false,
    run: renamePartOn,
  },
  project_status: {
    schema: PROJECT_STATUS,
    description: "List each project part's version, state, build, and linked versions.",
    readOnly: true,
    run: projectStatus,
  },
};

/** Where a document stands in its project, told its agent with each message: a lead that it leads, a part what it is and what it can link. */
export async function projectNote(s: Session): Promise<string | undefined> {
  const named = (m: Member) => `${m.name} (${m.role})`;
  if (isProject(s)) {
    return `This document is the project ${s.title ? `"${s.title}"` : "being started"}, and you are its lead: plan its parts, make each with create_part and brief its agent with brief_part, then fit them together in this document's main.py, the assembly, with part("name"). Its parts: ${s.members!.map(named).join(", ") || "none yet"}. project_status says where each stands; the guide's Projects section says how a lead works.`;
  }
  const project = await projectOf(s.id);
  const m = project && memberOf(project, s.id);
  if (!project || !m) return undefined;
  const others = project.members!.filter((o) => o.id !== s.id);
  return `This document is the ${m.role} part ${m.name} of the project ${project.title ? `"${project.title}"` : "untitled"} (document ${project.id}). Model it in the project's coordinates. part("name") reads another part of it as its latest good build: ${others.map(named).join(", ") || "none yet"}. measured() reads the sizes measured on the project too, and read_document reads its plan, PROJECT.md, where it has one.`;
}

/** The guide's section on projects (commands/guide.ts): leading one, and building a part of one. */
export const PROJECT_SECTION = {
  id: "projects",
  text: ({ door }: { door: "app" | "mcp" }) => `## Projects
A project is a document whose parts are documents: an object of several parts, each modeled, built and printed on its own (a keyboard's case, the board inside it, the tray that holds it). The project's main.py is the assembly, its chat is the lead, and its files (PROJECT.md, measurements.json) are every part's.

Leading one: write the plan in PROJECT.md — the parts, what each fits, the coordinates every part is modeled in (the part the others fit, as a case's), what is decided and what is open. Make each part with create_part: reference for a thing the person has (modeled as it is, measured or imported, never printed), printed for one to print. Brief each with brief_part as soon as what it fits has a build: references first, then the printed parts that fit them; ${AT_ONCE} parts' agents work at once, the rest waiting their turn. ${door === "app" ? "A part's report comes back as your next message: read it, check with project_status, and brief again what does not fit." : "brief_part starts the app's own agent on a part; or open the part with open_document and build it yourself."} Where several parts need sizes, ask for them on one measuring sheet of the project's (measure here): every part reads them with measured(). The assembly shows the parts that have a build, \`show(part("bottom-case"), part("tray"))\`; until one has, leave main.py empty, with no stand-in. Its build flags pieces inside each other: decide which part gives way — the one you have never does.

In a part: model it in the project's coordinates. part("name") is another part's latest good build, exact: fit to it — cut it away, measure against it — and leave it out of what this part shows. Each build follows the latest version of what it links; when a linked part changes, the parts linking it rebuild on their own, and a printed part keeps what it was printed against.`,
};

const PARTS_BODY = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), title: z.string().trim().min(1).max(TITLE_MAX), role: ROLE }),
  z.object({ op: z.literal("role"), part: z.string().min(1), role: ROLE }),
  z.object({ op: z.literal("rename"), part: z.string().min(1), name: z.string().min(1) }),
  z.object({ op: z.literal("lead"), paused: z.boolean() }),
]);

/** `/api/session/<id>/parts`: the Project tab's buttons — add a part, change a part's role or the name it is linked by, pause or wake the lead — on the document's project, the document made one by its first part. */
export const PARTS_ROUTE = {
  POST: async ({ request, open }: { request: Request; open(): Promise<Session> }) => {
    const parsed = PARTS_BODY.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ ok: false, error: `not a change of parts: ${parsed.error.issues[0]?.message ?? "unknown op"}` }, 400);
    const body = parsed.data;
    const s = await open();
    const project = (await homeOf(s)) ?? s;
    if (body.op === "add") {
      await makeProject(project);
      const made = await addPart(project, { title: body.title, role: body.role, unique: true });
      return "refused" in made ? json({ ok: false, error: made.refused }, 409) : json({ ok: true, id: made.part.id, name: made.member.name });
    }
    if (!isProject(project)) return json({ ok: false, error: "this document is no project" }, 409);
    if (body.op === "lead") {
      await setLeadPaused(project, body.paused);
      return json({ ok: true });
    }
    if (body.op === "rename") {
      const r = await renamePart(project, body.part, body.name);
      return "refused" in r ? json({ ok: false, error: r.refused }, 409) : json({ ok: true, member: r.member, rewrote: r.rewrote });
    }
    const changed = await changePart(project, body.part, { role: body.role });
    return "refused" in changed ? json({ ok: false, error: changed.refused }, 409) : json({ ok: true, member: changed });
  },
};

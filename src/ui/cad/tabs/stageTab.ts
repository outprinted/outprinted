import { ActivityIcon, BoxIcon, ChartSplineIcon, type LucideIcon, PointerIcon, WrenchIcon } from "lucide-react";
import { createElement, lazy, type ReactNode } from "react";
import type { CadView } from "../../../cad/shared";
import type { StageTabProps } from "./TabPanel";
import { markOf, type Statement, statements } from "./written";

// Loaded as one opens: the editor needs none of it.
const MakingStage = lazy(() => import("../making/MakingStage").then((m) => ({ default: m.MakingStage })));
const StudyStage = lazy(() => import("../study/StudyStage").then((m) => ({ default: m.StudyStage })));

/**
 * What the stage is given over to: the part as it is edited, the part in use
 * (Try it), under load (Stress test), how it is made (Build it), or a study of it. A tab is its kind's
 * id, or that, a colon and which one it is ("study:pressure"). The address
 * keeps it (`?tab=`), so a link opens on what it was copied from.
 */
export type StageTab = string;

/** A tab over the stage, as the bar draws it. */
export interface StageTabItem {
  id: StageTab;
  label: string;
  icon?: LucideIcon;
  /** What the program says of it, as a mark (written.ts): another than when it was last open, and it has something new. None where the program says nothing of it. */
  mark?: string;
}

/**
 * A kind of tab. `KINDS` is all there is to add one: the bar, the address,
 * the dot on what is new, the tab an agent is writing and the stage read
 * everything of it from there.
 */
interface TabKind {
  id: string;
  icon?: LucideIcon;
  /** Beta: there only with Labs on in Settings (account/Labs.tsx). */
  labs?: true;
  /** Its tabs on a part that is built. */
  tabs(view: CadView): Array<{ id: StageTab; label: string }>;
  /** The Python helpers a program fills it with, where one does. */
  helpers?: readonly string[];
  /** It has a tab for each call of its helper, by the name the call gives it; unset, every call is of the kind's one tab. */
  named?: true;
  /** What the bar's + offers for it: the request asked of the agent (cad/requests.ts), in the person's words. */
  add?: Adding;
  /** What it puts beside the stage and on it; unset, the stage draws it itself (stage.tsx). `which` is what the tab's id says after its colon. */
  draw?(props: StageTabProps & { which: string }): ReactNode;
}

/** A row of the bar's + menu. */
export interface Adding {
  request: string;
  label: string;
  about: string;
  icon: LucideIcon;
}

export const EDITOR: StageTabItem = { id: "editor", label: "Editor", icon: BoxIcon };

/** Every kind but the editor, in the bar's order. */
const KINDS: readonly TabKind[] = [
  {
    id: "try",
    labs: true,
    icon: PointerIcon,
    tabs: () => [{ id: "try", label: "Try it" }],
    helpers: ["physics_scene", "trial", "readout", "rigid_body", "joint", "couple", "contact_pair", "prop", "spawn_pose"],
    add: { request: "try", label: "Try it in use", icon: PointerIcon, about: "What moves, what it meets, and what to watch as it does its job" },
  },
  {
    id: "stress",
    labs: true,
    icon: ActivityIcon,
    tabs: () => [{ id: "stress", label: "Stress test" }],
    helpers: ["clamp", "load"],
  },
  {
    id: "build",
    icon: WrenchIcon,
    tabs: () => [{ id: "build", label: "Build it" }],
    helpers: ["build_step", "before_start"],
    add: { request: "steps", label: "How it goes together", icon: WrenchIcon, about: "What to have at hand, then each step in order" },
    draw: ({ which: _, ...props }) => createElement(MakingStage, props),
  },
  {
    id: "study",
    tabs: (view) => (view.studies ?? []).map((s) => ({ id: `study:${s.id}`, label: s.name })),
    helpers: ["study"],
    add: { request: "study", label: "A study…", icon: ChartSplineIcon, about: "What it does as one thing about it changes: you say what" },
    named: true,
    draw: ({ which, ...props }) => createElement(StudyStage, { ...props, study: which }),
  },
];

const kindsWith = (labs: boolean) => KINDS.filter((k) => labs || !k.labs);

/** What the bar's + offers, in the kinds' order. */
export const addsWith = (labs: boolean): readonly Adding[] => kindsWith(labs).flatMap((k) => (k.add ? [k.add] : []));

const kindOf = (tab: StageTab) => KINDS.find((k) => k.id === tab.split(":")[0]);

/** Whether that call of a kind's helper is of its tab `label`. */
const fills = (kind: TabKind, said: Statement, label: string) => !kind.named || said.names === label;

/** The tabs a document's part has: a part that is not built has its editor alone. */
export function stageTabsOf(view: CadView | null, built: boolean, labs: boolean): StageTabItem[] {
  if (!view || !built) return [EDITOR];
  return [
    EDITOR,
    ...kindsWith(labs).flatMap((kind) => {
      const said = kind.helpers ? statements(view.code, kind.helpers) : [];
      return kind.tabs(view).map((tab): StageTabItem => {
        const mark = markOf(said.filter((s) => fills(kind, s, tab.label)));
        return { ...tab, ...(kind.icon ? { icon: kind.icon } : {}), ...(mark ? { mark } : {}) };
      });
    }),
  ];
}

/** The tabs that `text`, an agent's edits not built yet, says something new of beside the program as it is (`code`): those there are, and those it will add. */
export function tabsWritten(text: string, tabs: readonly StageTabItem[], code: string): StageTabItem[] {
  const found = new Map<StageTab, StageTabItem>();
  for (const kind of KINDS) {
    if (!kind.helpers || !text) continue;
    const there = statements(code, kind.helpers).map((s) => s.text);
    for (const said of statements(text, kind.helpers)) {
      // A file written whole says again what it said before.
      if (there.some((t) => t.includes(said.text))) continue;
      const label = said.names;
      const tab = tabs.find((t) => kindOf(t.id) === kind && fills(kind, said, t.label)) ?? (kind.named && label ? { id: `${kind.id}:${label}`, label } : undefined);
      if (tab) found.set(tab.id, tab);
    }
  }
  return [...found.values()];
}

/** The tabs whose content `now` has otherwise than `was` did: what a build changed, the new ones among them. By their names: a study's id is its place in the program, which another put before it takes. */
export const tabsChanged = (was: readonly StageTabItem[], now: readonly StageTabItem[]): StageTabItem[] => now.filter((t) => t.mark && was.find((w) => w.label === t.label)?.mark !== t.mark);

/** The tab the address names, after a build too: a study's id is its place in the program, so one that another was put before is found again by its name. `was` is the tab as it was last drawn. */
export function stillOpen(asked: StageTab | null, was: StageTabItem | null, tabs: readonly StageTabItem[]): StageTabItem | undefined {
  const there = tabs.find((t) => t.id === asked);
  if (!there || was?.id !== there.id || was.label === there.label) return there;
  return tabs.find((t) => t.label === was.label && kindOf(t.id) === kindOf(was.id)) ?? there;
}

/** What the tab open draws, beside and over the stage. */
export const drawTab = (tab: StageTab, props: StageTabProps): ReactNode => kindOf(tab)?.draw?.({ ...props, which: tab.slice(tab.indexOf(":") + 1) });

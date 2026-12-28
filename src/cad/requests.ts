import type { Worded } from "../commands/requests";
import type { Session } from "../document/session";

/**
 * What the tabs over the stage ask for when they have nothing yet: the part
 * set up to be tried, its steps told, a study of it; and the look over what
 * could hurt someone. Asked from the bar's + (src/ui/cad/tabs/StageTabs.tsx)
 * and the message box, in the same words over MCP (src/commands/requests.ts).
 * Each names the helpers that fill the tab, for the agent to look up.
 */

const NOTHING_BUILT = "There is no part to do it with yet: nothing is built, or the latest version does not build.";

const onBuilt = (words: (text: string) => string[]) => async (s: Session, text: string) => (!s.shown || s.report?.ok === false ? { refused: NOTHING_BUILT } : { text: words(text.trim()).join("\n\n") });

/** Said of each tab's request: the part stays the part. */
const SAME_PART = "Leave the part's shape and sizes as they are, and use its program's own variables for every size, so what you add follows the sliders.";

export const TRY: Worded = {
  name: "try",
  needs: "check_physics",
  prompt: { description: "Set a document's part up to be tried in use on its Try it tab: its moving pieces, what it is used with, and trials of what it has to do.", text: { name: "doing", describe: "what to try it doing; what the part is for when left out" } },
  words: onBuilt((doing) => [
    `Set this part up to be tried in use, on the Try it tab over the stage${doing ? `: ${doing}` : ", doing what it is for"}.`,
    "Look up physics_scene, trial and readout with library_docs first. Then declare what the program needs for it: a rigid_body for each piece that moves on its own, a joint where one turns or slides on another, a prop for what it is used with, physics_scene for where it stands, a trial for each thing it has to do, named as a person would say it, with what passes, and a readout for each number worth watching as it runs.",
    `${SAME_PART} Weights, speeds and forces are the real ones.`,
    "Build it and run check_physics. A trial the real part would fail stays failed: say so, and what would change it, rather than easing the trial until it passes.",
    "Then reply with what can be tried now and what each trial showed.",
  ]),
};

export const STEPS: Worded = {
  name: "steps",
  prompt: { description: "Write how a document's part is made and put together, as the steps its Build it tab plays.", text: { name: "about", describe: "what to go into; the whole of it when left out" } },
  words: onBuilt((about) => [
    `Write how this part is made and put together, for the Build it tab over the stage${about ? `: ${about}` : ""}.`,
    "Look up build_step and before_start with library_docs first. Say with before_start what a person has to know or have at hand before they begin, and with a build_step each thing they do, in the order they do it: the pieces that go in, the tool where one is used, and a note where it goes wrong if nobody says so. Turn the view (look, up) where the piece goes in out of sight.",
    `${SAME_PART} Check the order works: nothing goes in where an earlier piece is in its way.`,
    "Build it, then reply with the steps in a line each.",
  ]),
};

export const STUDY: Worded = {
  name: "study",
  prompt: { description: "Add a study to a document's part: a tab that shows what it does as one thing about it changes.", text: { name: "of", describe: "what to study; what matters most to the part when left out" } },
  words: onBuilt((of) => [
    `Add a study of this part, a tab over the stage that shows what it does as one thing about it changes${of ? `: ${of}` : ". Choose what matters most to whether it does its job"}.`,
    "Look up study with library_docs first. Write it with @study: one input the person can picture turning, over the range the part would meet; the value they care about first; a limit on each value that has one; the section plane through where it happens; and fill or push where the input fills a piece or presses on one, so the picture moves with the slider.",
    `${SAME_PART} Take each formula from a source you can name in sources, say in assumes what it leaves out, and work one point by hand to check the function gives it.`,
    "Build it, then reply with what the study shows at the part's own size, and where it passes its limit, if it does.",
  ]),
};

export const SAFETY: Worded = {
  name: "safety",
  prompt: { description: "Look a document's part over for what could hurt someone who makes or uses it, reported worst first with nothing changed. Advice, not a certification.", text: { name: "focus", describe: "what to look at first; all of it when left out" } },
  words: onBuilt((focus) => [
    `Look this part over for what could hurt someone who makes it, uses it or stands near it.${focus ? ` Look first at: ${focus}` : ""}`,
    "Take each of these in turn, for this part as it is built and as it would really be used, and wrongly used: heat, and what the plastic does at it; mains voltage, and whether anyone can touch it; a load over a person, or one that falls when something gives; pressure, springs and anything else that lets go at once; edges, points and places that pinch; small pieces a child could swallow; food, drink or skin against the material.",
    "Read the program and its sizes, look at the part, and run the checks that settle a doubt. Report what this part has, not what parts like it might. Change nothing in the project.",
    "Then write the report, as text the person reads: the worst first, each with what could happen, what in the part makes it so and the change you would make; then, in one line, which of them do not apply. Where something needs an electrician, a standard or a test on the real thing, say which.",
    "End by saying plainly that this is advice from reading the design, not a test and not a certification.",
  ]),
};

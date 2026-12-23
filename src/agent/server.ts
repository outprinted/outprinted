import { perProcess } from "@platform/shared/process.ts";
import { registerAnswersSender, registerBriefer, registerDriver } from "../document/driver";
import { registerStopSignal } from "../engine/build/stop";
import { registerFromAppAgent } from "../mcp/http";
import { agentDriver } from "./document";
import { brief, listenAsLead } from "./lead";
import { busy, chat, codingAgents, fromCodingAgent, onDocument, sendAnswers, setup, speech, speechReady } from "./routes";
import { outsideRun, runSignal } from "./turns";

/** Wires the agent's hooks into core once per process without eagerly loading ACP sessions. */
const wired = perProcess("agentWired", () => ({ done: false }));

export function wireAgent(): void {
  if (wired.done) return;
  wired.done = true;
  registerDriver(agentDriver);
  registerAnswersSender(sendAnswers);
  registerBriefer(brief);
  listenAsLead();
  registerStopSignal(runSignal, outsideRun);
  registerFromAppAgent(fromCodingAgent);
}

export {
  busy as AGENT_BUSY,
  chat as AGENT_CHAT,
  codingAgents as AGENT_CODING_AGENTS,
  onDocument as AGENT_DOC_ROUTES,
  setup as AGENT_SETUP,
  speech as AGENT_SPEECH,
  speechReady as AGENT_SPEECH_READY,
};

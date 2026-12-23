import type { AgentDoc } from "../document";
import type { VoiceEvent, VoiceStartResponse } from "@platform/agent/protocol.ts";
import { AGENTS } from "@platform/agent/acp/agents.ts";
import {
  openCodexVoiceStream,
  startCodexVoice,
  type StartVoiceOptions,
  stopCodexVoice,
  VoiceError,
} from "./codexRealtime";
import { acpModelId } from "@platform/agent/acp/session.ts";

/**
 * Agent-agnostic facade over realtime voice integrations (`codexRealtime.ts`),
 * keeping conversation routes and harness wiring decoupled from specific agent names.
 */

/** Resolve whether `model` (or `doc.model`) names a coding agent that offers realtime voice. */
function voiceAgentOf(doc: AgentDoc, model?: string): string {
  const picked = model ?? doc.model;
  const parsed = acpModelId(picked);
  if (!parsed) throw new VoiceError("Select a voice-capable coding agent model before starting voice mode.", 400);
  const agent = AGENTS.find((a) => a.id === parsed.agent);
  if (!agent?.realtimeVoice) throw new VoiceError(`${agent?.name ?? parsed.agent} does not support realtime voice mode.`, 400);
  return agent.id;
}

export function startVoice(doc: AgentDoc, opts: StartVoiceOptions): Promise<VoiceStartResponse> {
  voiceAgentOf(doc, opts.model);
  return startCodexVoice(doc, opts);
}

export function openVoiceStream(docId: string, sessionId?: string, signal?: AbortSignal): ReadableStream<VoiceEvent> | null {
  return openCodexVoiceStream(docId, sessionId, signal);
}

export function stopVoice(docId: string, reason?: string, sessionId?: string): Promise<boolean> {
  return stopCodexVoice(docId, reason, sessionId);
}

import { MicIcon, MicOffIcon, PhoneOffIcon, Volume2Icon, XIcon } from "lucide-react";
import { type Ref, useEffect, useRef } from "react";
import type { VoiceTranscriptLine } from "@platform/agent/protocol.ts";
import { Button } from "@platform/ui/button.tsx";
import { Spinner } from "@platform/ui/spinner.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { VoicePhase } from "./useVoice";

/**
 * Live voice status bar and streaming transcript panel rendered above the chat
 * composer while a realtime voice session is active or showing its last error.
 */

const PHASE_LABEL: Record<VoicePhase, string> = {
  idle: "Voice ended",
  connecting: "Connecting voice…",
  listening: "Listening",
  thinking: "Thinking…",
  speaking: "Speaking",
  stopping: "Ending voice…",
};

export function VoiceBar({
  agentName = "The agent",
  phase,
  muted,
  level,
  transcripts,
  work,
  error,
  audio,
  onToggleMute,
  onStop,
  onDismiss,
}: {
  agentName?: string;
  phase: VoicePhase;
  muted: boolean;
  level: number;
  transcripts: readonly VoiceTranscriptLine[];
  work: { active: boolean; error?: string };
  error: string | null;
  audio: Ref<HTMLAudioElement>;
  onToggleMute: () => void;
  onStop: () => void;
  onDismiss: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const active = phase !== "idle";

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [transcripts]);

  if (!active && !error && transcripts.length === 0) return null;

  return (
    <section
      aria-label="Voice mode"
      className={cn(
        "space-y-2 rounded-lg border px-3 py-2 text-meta",
        active ? "border-primary/40 bg-primary/5 text-foreground" : error ? "border-destructive/40 bg-destructive/10 text-foreground" : "border-border bg-surface-2 text-foreground",
      )}
      data-voice-phase={phase}
    >
      <audio ref={audio} autoPlay hidden />
      <div className="flex items-center gap-2">
        {phase === "connecting" || phase === "stopping" || work.active ? (
          <Spinner className="size-3.5 shrink-0 text-primary" />
        ) : phase === "speaking" ? (
          <Volume2Icon className="size-3.5 shrink-0 animate-pulse text-primary" />
        ) : active ? (
          <span
            aria-hidden="true"
            className={cn("size-2 shrink-0 rounded-full", muted ? "bg-muted-foreground" : phase === "thinking" ? "animate-pulse bg-warning" : "animate-pulse bg-emerald-500")}
          />
        ) : null}
        <span className="font-medium" role="status">
          {work.active ? `${agentName} is working on the part…` : active && muted ? "Muted" : PHASE_LABEL[phase]}
        </span>
        {active && (
          <div aria-hidden="true" className="h-1.5 w-14 overflow-hidden rounded-full bg-surface-3">
            <div
              className={cn("h-full rounded-full transition-[width] duration-75", muted ? "bg-muted-foreground/40" : "bg-primary")}
              style={{ width: `${muted ? 0 : Math.max(8, Math.round(level * 100))}%` }}
            />
          </div>
        )}
        <span className="flex-1" />
        {active ? (
          <div className="flex items-center gap-1">
            <Button
              aria-label={muted ? "Unmute microphone" : "Mute microphone"}
              aria-pressed={muted}
              disabled={phase === "connecting" || phase === "stopping"}
              onClick={onToggleMute}
              size="icon-sm"
              title={muted ? "Unmute microphone" : "Mute microphone"}
              type="button"
              variant="ghost"
            >
              {muted ? <MicOffIcon className="size-3.5 text-warning" /> : <MicIcon className="size-3.5" />}
            </Button>
            <Button
              aria-label="End voice mode"
              disabled={phase === "stopping"}
              onClick={onStop}
              size="xs"
              title={work.active ? `End voice and stop ${agentName} (Esc)` : "End voice conversation (Esc)"}
              type="button"
              variant="destructive"
            >
              <PhoneOffIcon className="size-3.5" />
              {work.active ? "End & stop" : "End"}
            </Button>
          </div>
        ) : (
          <Button aria-label="Dismiss voice panel" onClick={onDismiss} size="icon-sm" title="Dismiss" type="button" variant="ghost">
            <XIcon className="size-3.5" />
          </Button>
        )}
      </div>

      {(error || work.error) && (
        <p className="text-meta text-destructive" role="alert">
          {error ?? work.error}
        </p>
      )}

      {transcripts.length > 0 && (
        <div
          aria-label="Live voice transcript"
          className="thin-scrollbar max-h-36 space-y-1.5 overflow-y-auto border-border/60 border-t pt-2 text-body"
          ref={scrollRef}
          role="region"
        >
          {transcripts.map((line) => (
            <div className={cn("flex gap-2", line.role === "user" ? "text-foreground" : "text-muted-foreground")} key={line.id}>
              <span className="w-16 shrink-0 font-medium text-meta text-dim">{line.role === "user" ? "You" : "Assistant"}</span>
              <p className={cn("min-w-0 flex-1 whitespace-pre-wrap break-words", !line.final && "opacity-85")}>{line.text}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

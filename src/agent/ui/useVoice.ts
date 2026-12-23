import { useCallback, useEffect, useRef, useState } from "react";
import { applyVoiceTranscript, type PermissionMode, readVoiceEvents, voicePath, type VoiceStartResponse, type VoiceStatus, type VoiceTranscriptLine } from "@platform/agent/protocol.ts";
import { sendJson } from "@platform/ui/fetch.ts";

export type VoicePhase = "idle" | Exclude<VoiceStatus, "closed"> | "stopping";

interface ActiveVoice {
  docId: string;
  peer: RTCPeerConnection;
  abort: AbortController;
  microphone?: MediaStream;
  sessionId?: string;
  meter?: ReturnType<typeof setInterval>;
  stopping?: Promise<void>;
}

async function gatherOffer(peer: RTCPeerConnection, signal: AbortSignal): Promise<string> {
  await peer.setLocalDescription(await peer.createOffer());
  if (peer.iceGatheringState !== "complete") {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", changed);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const changed = () => {
        if (peer.iceGatheringState === "complete") finish();
      };
      // The app-server accepts one SDP exchange. Keep the offer's gathered candidates with it.
      const timer = setTimeout(finish, 2500);
      peer.addEventListener("icegatheringstatechange", changed);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted || peer.iceGatheringState === "complete") finish();
    });
  }
  signal.throwIfAborted();
  if (!peer.localDescription?.sdp) throw new Error("Could not create a WebRTC audio offer.");
  return peer.localDescription.sdp;
}

export function useVoice({
  sessionId,
  enabled,
  model,
  effort,
  permissionMode,
  busy,
  conversationId,
  onMessagesChanged,
}: {
  sessionId: string | null;
  enabled: boolean;
  model: string;
  effort?: string;
  permissionMode: PermissionMode;
  busy: boolean;
  conversationId: string;
  onMessagesChanged?: () => void;
}) {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [work, setWork] = useState<{ active: boolean; error?: string }>({ active: false });
  const [transcripts, setTranscripts] = useState<VoiceTranscriptLine[]>([]);
  const [error, setError] = useState<string | null>(null);

  const active = useRef<ActiveVoice | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const onMessagesRef = useRef(onMessagesChanged);
  onMessagesRef.current = onMessagesChanged;

  const stop = useCallback((silent = false): Promise<void> | undefined => {
    const call = active.current;
    if (!call || call.stopping) return call?.stopping;
    call.abort.abort();
    clearInterval(call.meter);
    call.microphone?.getTracks().forEach((track) => track.stop());
    call.peer.close();
    if (audio.current) audio.current.srcObject = null;
    setLevel(0);
    setMuted(false);
    setSpeaking(false);
    setWork({ active: false });
    if (!silent) setPhase("stopping");

    call.stopping = (async () => {
      if (call.sessionId) {
        // The disconnected stream also reaps the session if this request cannot reach the server.
        await sendJson(voicePath(call.docId, "stop"), { sessionId: call.sessionId }, { keepalive: true, signal: AbortSignal.timeout(8000) }).catch(() => undefined);
      }
      if (active.current !== call) return;
      active.current = null;
      setPhase("idle");
      if (!silent && call.sessionId) onMessagesRef.current?.();
    })();
    return call.stopping;
  }, []);

  const start = useCallback(async () => {
    if (!sessionId || !enabled || busy || active.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
      setError("Live voice needs microphone access and WebRTC in this browser. Open the app on localhost, over HTTPS, or in the desktop app.");
      return;
    }

    setError(null);
    setTranscripts([]);
    setPhase("connecting");
    const call: ActiveVoice = { docId: sessionId, peer: new RTCPeerConnection(), abort: new AbortController() };
    const { peer, abort: { signal } } = call;
    active.current = call;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener("abort", () => clearTimeout(connectTimer), { once: true });

    const failed = (message: string) => {
      if (signal.aborted) return;
      setError(message);
      void stop();
    };
    peer.onconnectionstatechange = () => {
      if (signal.aborted) return;
      if (peer.connectionState === "connected") {
        clearTimeout(connectTimer);
        connectTimer = undefined;
        setPhase((current) => current === "connecting" ? "listening" : current);
      } else if (peer.connectionState === "disconnected" && !connectTimer) {
        connectTimer = setTimeout(() => failed("The live voice connection dropped. Start voice again to reconnect."), 8000);
      } else if (peer.connectionState === "failed") {
        failed("The live voice connection dropped. Start voice again to reconnect.");
      }
    };
    peer.ontrack = ({ track }) => {
      const output = audio.current;
      if (!output || signal.aborted || track.kind !== "audio") return;
      output.srcObject = new MediaStream([track]);
      void output.play().catch(() => failed("The browser blocked voice playback. Allow sound and start voice again."));
    };

    try {
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (signal.aborted) {
        microphone.getTracks().forEach((track) => track.stop());
        return;
      }
      call.microphone = microphone;
      for (const track of microphone.getAudioTracks()) peer.addTrack(track, microphone);
      peer.createDataChannel("oai-events");
      const sdp = await gatherOffer(peer, signal);

      // Let an in-flight start return its ID so a cancelled call can release that exact session.
      const res = await sendJson(voicePath(sessionId, "start"), { sdp, model, effort, permissionMode, conversation: conversationId });
      const body = await res.json().catch(() => null) as VoiceStartResponse | { ok?: false; error?: string } | null;
      if (!res.ok || !body?.ok) {
        throw new Error(body && "error" in body && body.error || `Could not start live voice (HTTP ${res.status}).`);
      }
      if (signal.aborted) {
        await sendJson(voicePath(sessionId, "stop"), { sessionId: body.sessionId }, { keepalive: true }).catch(() => undefined);
        return;
      }

      call.sessionId = body.sessionId;
      connectTimer = setTimeout(() => failed("The live voice connection timed out. Start voice again to retry."), 12_000);
      await peer.setRemoteDescription({ type: "answer", sdp: body.sdp });
      if (signal.aborted) return;
      call.meter = setInterval(() => {
        if (peer.connectionState !== "connected") return;
        void peer.getStats().then((stats) => {
          if (signal.aborted) return;
          let input = 0;
          let output = 0;
          stats.forEach((report) => {
            if (report.type === "media-source" && report.kind === "audio") input = report.audioLevel ?? 0;
            if (report.type === "inbound-rtp" && report.kind === "audio") output = report.audioLevel ?? 0;
          });
          setLevel(input);
          setSpeaking(output > 0.015);
        }).catch(() => undefined);
      }, 150);

      const stream = await fetch(`${voicePath(sessionId, "stream")}?voice=${encodeURIComponent(body.sessionId)}`, { signal });
      if (!stream.ok || !stream.body) throw new Error("The live voice event stream could not connect.");
      await readVoiceEvents(stream.body, signal, (event) => {
        if (signal.aborted) return;
        switch (event.type) {
          case "work":
            setWork(event);
            break;
          case "status":
            if (event.status === "closed") void stop();
            else if (peer.connectionState === "connected") setPhase(event.status);
            break;
          case "transcript-delta":
          case "transcript-done":
            setTranscripts((previous) => applyVoiceTranscript(previous, event));
            break;
          case "barge-in":
            setSpeaking(false);
            setPhase("listening");
            break;
          case "error":
            failed(event.message);
            break;
          case "closed":
            void stop();
            break;
        }
      });
      if (!signal.aborted) void stop();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof DOMException && cause.name === "NotAllowedError") {
        failed("Microphone access was denied. Allow microphone access and start voice again.");
      } else {
        failed(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }, [sessionId, enabled, busy, model, effort, permissionMode, conversationId, stop]);

  const toggleMute = useCallback(() => {
    const track = active.current?.microphone?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setMuted(!track.enabled);
  }, []);

  const dismiss = useCallback(() => {
    setError(null);
    if (!active.current) setTranscripts([]);
  }, []);

  useEffect(() => {
    if (phase === "idle") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      void stop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, stop]);

  const previous = useRef({ sessionId, conversationId, model });
  useEffect(() => {
    const old = previous.current;
    previous.current = { sessionId, conversationId, model };
    if (old.sessionId !== sessionId || old.conversationId !== conversationId) {
      void stop(true);
      setTranscripts([]);
      setError(null);
    } else if (old.model !== model || !enabled) {
      void stop();
    }
  }, [sessionId, conversationId, model, enabled, stop]);

  useEffect(() => {
    const hide = () => void stop(true);
    window.addEventListener("pagehide", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      hide();
    };
  }, [stop]);

  return {
    active: phase !== "idle",
    phase: speaking && phase === "listening" ? "speaking" as const : phase,
    muted,
    work,
    level,
    transcripts,
    error,
    audio,
    start,
    stop: () => stop(),
    toggleMute,
    dismiss,
  };
}

import { MicIcon, SquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Spinner } from "@platform/ui/spinner.tsx";
import { MOST_SPEECH_SECONDS, type SpeechState } from "@platform/agent/protocol.ts";

/**
 * The composer's mic: pressed, it records until pressed again (Esc drops the recording), and the words heard go to
 * `onText`. The page only records; the server hears, on the machine it runs on (@platform/agent/speech.ts), so a phone dictates
 * through the computer it is connected to. What the person should know meanwhile, the first use's download or why
 * nothing was heard, goes to `onSay`, for the composer to show above the box.
 */
export function Dictate({ onText, onSay }: { onText: (text: string) => void; onSay: (said: { text: string; warn?: boolean } | null) => void }) {
  // Only a page in a secure context may record; known after hydration, so the server's render and the page's agree.
  const [can, setCan] = useState(false);
  useEffect(() => setCan(!!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined"), []);
  const [phase, setPhase] = useState<"idle" | "recording" | "hearing">("idle");
  const [seconds, setSeconds] = useState(0);
  const recording = useRef<{ recorder: MediaRecorder; dropped: boolean; end: () => void } | null>(null);
  const ring = useRef<HTMLSpanElement>(null);
  // The latest callbacks: the words arrive after the render that started the recording, and go into the box as it is then.
  const said = useRef({ onText, onSay });
  said.current = { onText, onSay };

  const stop = (drop: boolean) => {
    const r = recording.current;
    if (!r) return;
    r.dropped = drop;
    r.recorder.stop();
  };

  useEffect(() => {
    if (phase !== "recording") return;
    const drop = (e: KeyboardEvent) => e.key === "Escape" && stop(true);
    window.addEventListener("keydown", drop);
    return () => window.removeEventListener("keydown", drop);
  }, [phase]);
  useEffect(() => () => stop(true), []);

  // Asking for the microphone, which can wait on the person: a second press meanwhile opens no second recording.
  const opening = useRef(false);
  const start = async () => {
    if (opening.current || recording.current) return;
    said.current.onSay(null);
    let stream: MediaStream;
    try {
      opening.current = true;
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      said.current.onSay({
        warn: true,
        text:
          name === "NotAllowedError"
            ? "The microphone is blocked for this page: allow it in the browser's site settings (in the desktop app on macOS: System Settings › Privacy & Security › Microphone)."
            : name === "NotFoundError"
              ? "No microphone was found."
              : `The microphone did not start: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    } finally {
      opening.current = false;
    }
    // Fetched or warmed while the person speaks, so the words come back as soon as they stop.
    void fetch("/api/speech/ready", { method: "POST" })
      .then((res) => res.json() as Promise<SpeechState>)
      .then((s) => {
        if (s.state !== "unsupported") return;
        stop(true);
        said.current.onSay({ text: `Voice input can't run here: ${s.why}.`, warn: true });
      })
      .catch(() => {});
    const level = listen(stream, ring);
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const began = Date.now();
    const tick = setInterval(() => setSeconds(Math.floor((Date.now() - began) / 1000)), 250);
    const longest = setTimeout(() => stop(false), MOST_SPEECH_SECONDS * 1000);
    const end = () => {
      clearInterval(tick);
      clearTimeout(longest);
      level();
      for (const track of stream.getTracks()) track.stop();
      recording.current = null;
    };
    recording.current = { recorder, dropped: false, end };
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    recorder.onstop = () => {
      const dropped = recording.current?.dropped ?? true;
      end();
      if (dropped) {
        setPhase("idle");
        return;
      }
      setPhase("hearing");
      void hear(new Blob(chunks, { type: recorder.mimeType }), (s) => said.current.onSay(s))
        .then((text) => text && said.current.onText(text))
        .catch((error: unknown) => said.current.onSay({ text: error instanceof Error ? error.message : String(error), warn: true }))
        .finally(() => setPhase("idle"));
    };
    recorder.start();
    setSeconds(0);
    setPhase("recording");
  };

  if (!can) return null;
  return (
    <>
      {phase === "recording" && (
        <span className="text-destructive text-meta tabular-nums" role="timer">
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
        </span>
      )}
      <Button
        aria-label={phase === "recording" ? "Stop dictating" : "Dictate"}
        className="relative isolate size-8 rounded-full"
        disabled={phase === "hearing"}
        onClick={() => (phase === "recording" ? stop(false) : void start())}
        size="icon"
        title={phase === "recording" ? "Stop, and put what you said in the box (Esc drops it)" : "Dictate: press, speak, press again. Heard on the computer the app runs on, and sent nowhere else."}
        variant={phase === "recording" ? "destructive" : "ghost"}
      >
        {/* How loud the microphone hears the person, so they can see it hears them at all. */}
        {phase === "recording" && <span className="-z-10 pointer-events-none absolute inset-0 rounded-full bg-destructive/25 transition-transform duration-75" ref={ring} />}
        {phase === "hearing" ? <Spinner /> : phase === "recording" ? <SquareIcon className="fill-current" /> : <MicIcon />}
      </Button>
    </>
  );
}

/** Scale `ring` with how loud `stream` is until the returned stop is called; drawn straight onto it, so the composer does not render sixty times a second. */
function listen(stream: MediaStream, ring: { current: HTMLElement | null }): () => void {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let frame = 0;
  const draw = () => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const s of samples) sum += s * s;
    if (ring.current) ring.current.style.transform = `scale(${1 + Math.min(0.6, Math.sqrt(sum / samples.length) * 4)})`;
    frame = requestAnimationFrame(draw);
  };
  draw();
  return () => {
    cancelAnimationFrame(frame);
    void context.close();
  };
}

/** The words in `recording`: decoded and resampled here to what the model takes, 16 kHz mono, then heard by the server once it is ready. */
async function hear(recording: Blob, say: (said: { text: string; warn?: boolean } | null) => void): Promise<string> {
  // Decoding resamples to the context's rate.
  const audio = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await recording.arrayBuffer());
  // A press and release with nothing said between.
  if (audio.duration < 0.3) return "";
  const pcm = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < pcm.length; i++) pcm[i]! += channel[i]! / audio.numberOfChannels;
  }
  for (;;) {
    const s = (await (await fetch("/api/speech")).json()) as SpeechState;
    if (s.state === "ready") break;
    if (s.state === "unsupported") throw new Error(`Voice input can't run here: ${s.why}.`);
    if (s.state === "failed") throw new Error(`Voice input could not be set up: ${s.error}. Press the mic to try again.`);
    if (s.state === "absent") await fetch("/api/speech/ready", { method: "POST" });
    else say({ text: `Getting voice input ready, once: ${Math.round((100 * s.got) / s.of)}% of ${Math.round(s.of / 1e6)} MB. It hears you with ${s.model}, on the computer the app runs on.` });
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  say(null);
  const res = await fetch("/api/speech", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: pcm });
  const answer = (await res.json()) as { text?: string; error?: string };
  if (!res.ok) throw new Error(`Nothing was heard: ${answer.error ?? `the server answered ${res.status}`}.`);
  return answer.text ?? "";
}

import { keptSwitch } from "@platform/ui/keptSwitch.ts";

/** The stage's sounds, made by the page (Web Audio): no file to fetch, and quiet. One switch for them all (`SoundButton`). */
export const SOUND = "stage.sound";

/** What a sound is of: a part set down, one clicked home, a screw turning, a machine at work for a moment, a step done. */
export type StageSound = "tap" | "click" | "screw" | "whirr" | "done";

let audio: AudioContext | undefined;

/** Plays `what`, `gain` times as loud as it is by itself; nothing where the sound is off or the browser has not let the page make one yet. */
export function sound(what: StageSound, gain = 1): void {
  if (!keptSwitch(SOUND, true) || typeof AudioContext === "undefined" || navigator.userActivation?.hasBeenActive === false) return;
  audio ??= new AudioContext();
  if (audio.state === "suspended") void audio.resume();
  const notes: Record<StageSound, Array<[at: number, hz: number, lasts: number, level: number, shape: OscillatorType]>> = {
    tap: [[0, 180, 0.09, 0.16, "sine"]],
    click: [[0, 1400, 0.03, 0.08, "square"], [0.03, 700, 0.05, 0.07, "triangle"]],
    screw: [0, 0.07, 0.14, 0.21].map((at) => [at, 320, 0.05, 0.035, "sawtooth"]),
    whirr: [[0, 92, 0.5, 0.03, "sawtooth"], [0, 184, 0.5, 0.015, "triangle"]],
    done: [[0, 660, 0.3, 0.08, "sine"], [0.12, 990, 0.35, 0.08, "sine"]],
  };
  for (const [at, hz, lasts, level, shape] of notes[what]) {
    const [tone, loud, from] = [audio.createOscillator(), audio.createGain(), audio.currentTime + at];
    tone.type = shape;
    tone.frequency.value = hz;
    loud.gain.setValueAtTime(0.0001, from);
    loud.gain.exponentialRampToValueAtTime(Math.max(0.0002, level * gain), from + 0.008);
    loud.gain.exponentialRampToValueAtTime(0.0001, from + lasts);
    tone.connect(loud).connect(audio.destination);
    tone.start(from);
    tone.stop(from + lasts + 0.02);
  }
}

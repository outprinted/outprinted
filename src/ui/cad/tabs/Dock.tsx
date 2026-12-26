import { SparklesIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { useKeptSwitch } from "@platform/ui/keptSwitch.ts";
import { Popover } from "@platform/ui/popover.tsx";
import { cn } from "@platform/ui/utils.ts";
import { SOUND } from "./sound";

/** What a tab over the stage is run by, in the middle of the stage's foot: its play and its steps, its sound, its Change. */
export function Dock({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-3">
      <div data-testid="stage-dock" className={cn("pointer-events-auto flex max-w-full flex-col gap-2 rounded-xl border border-border-strong bg-surface/95 p-2 shadow-black/40 shadow-xl backdrop-blur", className)}>{children}</div>
    </div>
  );
}

/** Turns the stage's sounds off and on, for every tab and for next time. */
export function SoundButton() {
  const [on, setOn] = useKeptSwitch(SOUND, true);
  return (
    <Button size="icon-sm" variant="ghost" aria-pressed={on} aria-label={on ? "Turn the sound off" : "Turn the sound on"} title={on ? "Sound on" : "Sound off"} onClick={() => setOn(!on)}>
      {on ? <Volume2Icon /> : <VolumeXIcon />}
    </Button>
  );
}

/** Asks the agent for a change to what the tab shows, in the person's words, sent as they are; `about` is said ahead of them, so the agent knows what they were looking at. */
export function ChangeButton({ about, ask, placeholder = "What should change?" }: { about: string; ask: (words: string) => void; placeholder?: string }) {
  const [words, setWords] = useState("");
  return (
    <Popover
      label={
        <span className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 font-medium text-meta text-primary transition-colors hover:bg-primary/15 pointer-coarse:h-control">
          <SparklesIcon className="size-3.5" />
          Change
        </span>
      }
      title="Ask the agent to change this"
      className="rounded-md"
      side="top"
      align="end"
      panelClassName="w-80"
    >
      {(close) => (
        <form
          className="flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!words.trim()) return;
            ask(`${about} ${words}`.trim());
            setWords("");
            close();
          }}
        >
          <input value={words} onChange={(e) => setWords(e.target.value)} placeholder={placeholder} aria-label={placeholder} className="h-control min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-body outline-none focus:border-primary" />
          <Button type="submit" disabled={!words.trim()}>
            Ask
          </Button>
        </form>
      )}
    </Popover>
  );
}

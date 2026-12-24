import { StarIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { brand } from "@platform/shared/built.ts";
import { Button } from "@platform/ui/button.tsx";
import { useDoor, useDoorChange } from "../../account/door";

/**
 * A star on GitHub asked for once, at the first plate that is ready to
 * print: by then the app has done what the person came for. The app keeps
 * that it asked (src/shared/door.ts `starAsked`), as the command's install
 * may have before, so it never comes back, answered or not; a server that
 * keeps no such thing asks nobody, as it would at every plate.
 */
export function StarAsk({ ready }: { ready: boolean }) {
  const { name, repo } = brand();
  const door = useDoor().data;
  const change = useDoorChange();
  const [asking, setAsking] = useState(false);
  const due = ready && !!repo?.startsWith("https://github.com/") && !!door?.door && !door.setup?.starAsked;
  useEffect(() => {
    if (due) void change({ do: "setup", starAsked: true }).then((now) => now.setup?.starAsked && setAsking(true));
  }, [due]);
  if (!asking || !ready) return null;
  return (
    <div className="flex items-center gap-2 border-border border-t px-3 py-1.5 text-meta text-muted-foreground" data-testid="star-ask">
      <span className="min-w-0 flex-1">Is {name} useful to you? A star helps others find it.</span>
      <a href={repo} target="_blank" rel="noreferrer" onClick={() => setAsking(false)} className="inline-flex shrink-0 items-center gap-1 text-primary hover:underline">
        <StarIcon className="size-3.5" />
        Star on GitHub
      </a>
      <Button size="icon-sm" variant="ghost" aria-label="No thanks" onClick={() => setAsking(false)}>
        <XIcon />
      </Button>
    </div>
  );
}

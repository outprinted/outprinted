import { StarIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { brand } from "@platform/shared/built.ts";
import { Button } from "@platform/ui/button.tsx";
import { keepSwitch, keptSwitch } from "@platform/ui/keptSwitch.ts";

/**
 * A star on GitHub asked for once in this browser, at the first plate that
 * is ready to print: by then the app has done what the person came for.
 * It counts as asked once it is drawn, answered or not, so it never comes
 * back, and a browser that keeps nothing is not asked at all, as it would be
 * at every plate.
 */
export function StarAsk({ ready }: { ready: boolean }) {
  const { name, id, repo } = brand();
  const [asking, setAsking] = useState(false);
  const on = repo?.startsWith("https://github.com/");
  useEffect(() => {
    const key = `${id}.starAsked`;
    if (on && ready && !keptSwitch(key, false) && keepSwitch(key, true)) setAsking(true);
  }, [on, ready, id]);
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

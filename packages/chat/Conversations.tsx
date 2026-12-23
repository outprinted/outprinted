import { CheckIcon, ChevronDownIcon, PlusIcon } from "lucide-react";
import type { ConversationEntry } from "@platform/agent/protocol.ts";
import { Button } from "@platform/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";

/** When a conversation started, as its line in the menu says it: the time today, the day this year, else the date. */
function startedWhen(at: number): string {
  const d = new Date(at);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}

/**
 * The conversation's header and its menu: the document's conversations, in
 * the word for its kind (`noun`), each by its first words and when it
 * started, the one going on checked, to go back to an earlier one; and New
 * conversation, which starts one with nothing said, the one going on kept in
 * the list, listed again as the menu opens. The document and its versions
 * are every conversation's. Nothing is changed while the model works on it,
 * and a new one is none while nothing was said in this one yet.
 */
export function ConversationsMenu({ conversations, disabled, noun, onNew, onOpen, onShow }: { conversations: ConversationEntry[]; disabled: boolean; noun: string; onNew: () => void; onOpen: (id: string) => void; onShow: () => void }) {
  const whose = `This ${noun}'s conversations`;
  const current = conversations.find((c) => c.current);
  return (
    // Listed again as it opens: what this page did not hear of since is in it.
    <DropdownMenu onOpenChange={(open) => open && onShow()}>
      <h2>
        <DropdownMenuTrigger asChild>
          <Button className="-ml-2 gap-1 px-2 font-medium text-body text-foreground" size="sm" variant="ghost" title={`${whose}: start a new one, or go back to an earlier one`}>
            Conversation
            <ChevronDownIcon className="size-3.5 text-dim" />
          </Button>
        </DropdownMenuTrigger>
      </h2>
      <DropdownMenuContent align="start" className="w-72 border-border-strong bg-surface-2">
        <DropdownMenuItem disabled={disabled || !(current?.turns || current?.builder)} onSelect={onNew}>
          <PlusIcon className="mr-2 size-4" /> New conversation
        </DropdownMenuItem>
        {conversations.length > 1 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="font-normal text-dim text-meta">{whose}</DropdownMenuLabel>
            {conversations.map((c) => (
              <DropdownMenuItem key={c.id} disabled={disabled && !c.current} onSelect={() => !c.current && onOpen(c.id)} aria-current={c.current || undefined}>
                <CheckIcon className={c.current ? "mr-2 size-4" : "invisible mr-2 size-4"} />
                <span className="min-w-0 flex-1 truncate">{c.asked ?? "Nothing said yet"}</span>
                <span className="ml-2 shrink-0 text-dim text-meta">{startedWhen(c.startedAt)}</span>
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

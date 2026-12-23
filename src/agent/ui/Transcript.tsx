import { BrainIcon, ChevronDownIcon, Undo2Icon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStickToBottom } from "use-stick-to-bottom";
import { type ChatMessage, type ChatStatus, getToolName, isLabel, isToolUIPart, labelOf, type MediaLink, messageText, type NoticeLevel, type PermissionDecision, type PermissionRequest, type PermissionResolution, type QuestionAnswers, type QuestionRequest, type QuestionSettled, type Received } from "@platform/agent/protocol.ts";
import { cn } from "@platform/ui/utils.ts";
import { Conversation, ConversationContent, ConversationScrollButton } from "@platform/chat/ai/conversation.tsx";
import { Notice } from "@platform/chat/ai/event.tsx";
import { Message, MessageActions, MessageContent } from "@platform/chat/ai/message.tsx";
import { Response } from "@platform/ui/Response.tsx";
import { PermissionCard } from "@platform/chat/PermissionCard.tsx";
import { QuestionCard } from "@platform/chat/QuestionCard.tsx";
import { ReceivedCard } from "@platform/chat/Received.tsx";
import { isQuietToolPart, ToolCard, ToolGroup } from "./ToolCard";
import { clock } from "@platform/chat/Usage.tsx";
import { Button } from "@platform/ui/button.tsx";
import { CopyButton } from "@platform/ui/copy.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/ui/collapsible.tsx";
import { Spinner } from "@platform/ui/spinner.tsx";

/** An answer handed to the app's actions under it (Markdown text, speaker, timestamp). */
export interface Picked {
  text: string;
  from: "assistant";
  at?: number;
}

/** A message with whatever events an app adds to a turn: the transcript shows the harness's own and hands the rest to `part`. */
type Message = ChatMessage<Record<string, unknown>>;
type MessagePart = Message["parts"][number];

/**
 * The conversation, rendered part by part in the order the parts arrived, on
 * AI Elements' conversation and message.
 *
 * A message is a list of parts, not a string, which is the whole reason this
 * reads as a story: the model says a sentence, thinks, calls a tool, looks at
 * what it made, says another sentence — and that is exactly the order it appears
 * in. Each kind of part has its own component; anything unknown is skipped
 * rather than shown as JSON.
 *
 * Conversation is use-stick-to-bottom, which keeps the newest text in view while a turn streams, and
 * lets go the moment the reader scrolls up — which is the behavior a
 * hand-written `scrollTop = scrollHeight` never quite gets right once images
 * and collapsing blocks change the height mid-stream. It follows growth
 * instantly rather than with its spring: a fast turn adds height quicker than
 * the spring travels, and the transcript then trails the stream by a screenful
 * and never catches up — the bottom stays out of reach however you scroll.
 *
 * The user's words sit in a bubble on the right; the model's answer runs the
 * full width with no bubble at all, because it is the thing being read — prose,
 * thoughts, tool cards and pictures — and a box around several hundred words of
 * it only makes the panel feel narrower. What the user queued while it worked
 * is a bubble too, inside the answer, after the step the model read it after.
 * A message another document of the project sent — a part's report, the
 * lead's brief — is no bubble of the user's but a card of that document's,
 * with a link that opens it (@platform/chat/Received.tsx).
 *
 * What only the app knows how to show — its own events in a turn, a tool of
 * its own that is more than a card — it draws itself (`part`), and so the
 * conversation before anything is said (`empty`) and what it offers for a
 * whole answer (`actions`), beside the answer's Copy, handed the Markdown the
 * agent wrote rather than the words on the screen.
 */
export function Transcript<M extends Message>({
  messages,
  status,
  error,
  turnState,
  onRevertTurn,
  onResume,
  empty,
  part: own,
  intro,
  usage,
  interruptedTurn,
  draft,
  waiting,
  actions,
  media,
  onPermission,
  onQuestion,
  words,
  openDocument,
  here,
}: {
  messages: M[];
  status: ChatStatus;
  error?: Error;
  /** Where the document would go back to if this turn were reverted, or null if it cannot be. */
  turnState: (turn?: string) => { first: number; reverted: boolean } | null;
  onRevertTurn: (turn: string) => void;
  onResume?: () => void;
  /** What an empty conversation shows. */
  empty: ReactNode;
  /** The app's own rendering of a part, or undefined to leave it to the transcript: its events, and a tool of its own that is more than a card. */
  part: (part: M["parts"][number]) => ReactNode | undefined;
  /** Shown above the conversation: what an example document is and what to try with it. */
  intro?: ReactNode;
  /** The usage line under an answer, by its turn id; while the turn runs, it moves. */
  usage?: (turn?: string) => ReactNode;
  /** The document's last turn did not finish, by its record: true after a reload too, and of a turn the server went away under, which has no notice. */
  interruptedTurn?: boolean;
  /** An agent turn left unbuilt work in the workspace, said in the app's words; Continue picks it up. */
  draft?: ReactNode;
  /**
   * What the agent asked of the person outside the conversation and goes on
   * from — a measuring sheet — said in the app's words. It stands in for
   * Continue and Resume, and the draft's notice, which would carry on without it.
   */
  waiting?: ReactNode;
  /** The app's controls for a whole answer, once it has finished, beside its Copy. */
  actions?: (picked: Picked) => ReactNode;
  /** Where a picture a tool returned is shown from, by its hash (ToolCard.tsx). */
  media?: MediaLink;
  /** Answer an inline ACP permission prompt. */
  onPermission?: (id: string, decision: PermissionDecision) => Promise<boolean>;
  /** Answer, or skip, an agent's inline question; why it was refused, or null. */
  onQuestion?: (id: string, answer: { answers: QuestionAnswers } | { skip: true }) => Promise<string | null>;
  /** What the app calls carrying on after a turn that ended unfinished with nothing left unbuilt (`onResume`); after unbuilt work it is Continue. */
  words: { resume: string };
  /** Open another document: where a message another document sent (a part's report, the lead's brief) links it. */
  openDocument?: (id: string) => void;
  /** The document this conversation is on, which such a link does not open again. */
  here?: string | null;
}) {
  const busy = status === "submitted" || status === "streaming";
  const interrupted = offersResume({ messages, status, interruptedTurn, draft, waiting });

  // Nothing to follow yet: the welcome reads from the top, not scrolled to its end. Its foot fades where a short column cuts
  // it off, so a sentence cut there reads as more below; scrolled to its end, the fade is over the padding alone.
  if (messages.length === 0) {
    return (
      <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto [mask-image:linear-gradient(to_bottom,black_calc(100%-2rem),transparent)]" role="log" aria-label="Conversation">
        <div className="flex min-w-0 flex-col gap-5 p-4 pb-8">{intro ?? empty}</div>
      </div>
    );
  }

  /** The message at `index`: the last is live while a turn streams. */
  const show = (message: M, index: number) => {
    const live = busy && index === messages.length - 1;
    const revert = message.role === "assistant" ? turnState(message.metadata?.turn) : null;
    // The answer as the agent wrote it: what it said after its last tool, not the progress it reported on the way.
    const said =
      message.role === "assistant" && !live
        ? message.parts
            .slice(message.parts.map((p) => isToolUIPart(p)).lastIndexOf(true) + 1)
            .flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text.trim()] : []))
            .join("\n\n")
        : "";
    const at = message.metadata?.createdAt === undefined ? undefined : new Date(message.metadata.createdAt).getTime();
    // What other documents sent with it shows as theirs; a bubble of the person's is drawn only where they wrote or attached something.
    const received = message.role === "user" ? (message.metadata?.received ?? []) : [];
    const theirs = !received.length || message.parts.some((p) => p.type === "file") || !!(message.metadata?.display ?? messageText(message)).trim();
    return (
      <Message className={message.role === "user" ? "max-w-full items-end gap-1.5" : "max-w-full items-stretch gap-1.5"} from={message.role} key={message.id} data-role={message.role} data-at={at}>
        {received.map((r, i) => (
          <ReceivedCard key={`${message.id}-received-${i}`} received={r} onOpen={openDocument} here={here} />
        ))}
        {message.metadata?.reference && (
          <span className="max-w-full truncate rounded-md bg-select/15 px-2 py-0.5 text-meta text-select" title={message.metadata.reference}>
            ■ {message.metadata.reference}
          </span>
        )}
        {theirs && (
          <MessageContent className="overflow-visible break-words text-body group-[.is-user]:ml-0 group-[.is-user]:max-w-[92%] group-[.is-user]:rounded-lg group-[.is-user]:rounded-br-sm group-[.is-user]:border group-[.is-user]:border-border group-[.is-user]:bg-surface-3 group-[.is-user]:px-3 group-[.is-user]:py-2 group-[.is-assistant]:w-full">
            {renderParts(message, live, own, media, onPermission, onQuestion, openDocument, here)}
            {live && !message.parts.some((p) => (p.type === "text" && p.text) || (p.type === "reasoning" && p.state !== "done") || (p.type === "data-status" && Boolean((p.data as { text?: string }).text))) && <Working />}
          </MessageContent>
        )}
        {message.role === "assistant" && usage?.(message.metadata?.turn)}
        {(revert || said) && (
          // The row of small controls under a message. Always visible: hover is not the only way to find an undo. Each
          // control whole: where the rail is too narrow for all of them, the last goes to a line of its own.
          <MessageActions className="flex-wrap">
            {revert && (
              <Button
                aria-label={revert.reverted ? "turn reverted" : "revert this turn"}
                disabled={busy || revert.reverted}
                onClick={() => onRevertTurn(message.metadata!.turn!)}
                size="xs"
                title={
                  revert.reverted
                    ? "The document is already back to how it was before this turn"
                    : `Put the document back to version #${revert.first}, as it was before this turn`
                }
              >
                <Undo2Icon />
                {revert.reverted ? "turn reverted" : "revert this turn"}
              </Button>
            )}
            {said && <CopyButton text={said} title="Copy the answer as Markdown" />}
            {said && actions?.({ text: said, from: "assistant", ...(at ? { at } : {}) })}
          </MessageActions>
        )}
      </Message>
    );
  };

  return (
    <Conversation className="min-h-0" resize="instant" aria-label="Conversation">
      <ConversationContent className="min-w-0 gap-5 p-4" scrollClassName="thin-scrollbar">
        {intro}
        {messages.map(show)}

        {status === "error" && error && <Notice level="error">{readableError(error.message)}</Notice>}
        {waiting && !busy && <Notice level="info">{waiting}</Notice>}
        {draft && !busy && !waiting && <Notice level="stopped">{draft}</Notice>}
        {interrupted && onResume && (
          <Button className="self-start" onClick={onResume} size="sm" variant="outline">
            {draft ? "Continue" : words.resume}
          </Button>
        )}
      </ConversationContent>
      {/* Only on screen when the reader has scrolled away from the live edge. */}
      <ConversationScrollButton aria-label="Latest" className="bottom-3 border-border-strong text-muted-foreground shadow-lg hover:text-foreground dark:bg-surface-2 dark:hover:bg-surface-3" title="Latest" />
    </Conversation>
  );
}

/** Render a message's parts, folding consecutive runs of two or more quiet housekeeping tool calls into a single collapsible ToolGroup. */
function renderParts<M extends Message>(
  message: M,
  streaming: boolean,
  own: (part: M["parts"][number]) => ReactNode | undefined,
  media: MediaLink | undefined,
  onPermission: ((id: string, decision: PermissionDecision) => Promise<boolean>) | undefined,
  onQuestion: ((id: string, answer: { answers: QuestionAnswers } | { skip: true }) => Promise<string | null>) | undefined,
  openDocument: ((id: string) => void) | undefined,
  here: string | null | undefined,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const { parts } = message;
  for (let i = 0; i < parts.length; i++) {
    if (isLabel(parts, i)) continue;
    const part = parts[i]!;
    if (own(part) === undefined && isToolUIPart(part) && isQuietToolPart(part, streaming, !!media)) {
      const run = [part];
      while (i + 1 < parts.length) {
        const next = parts[i + 1]!;
        if (isLabel(parts, i + 1) || own(next) !== undefined || !isToolUIPart(next) || !isQuietToolPart(next, streaming, !!media)) break;
        run.push(next);
        i++;
      }
      if (run.length >= 2) {
        nodes.push(<ToolGroup items={run} key={`${message.id}-group-${run[0]!.toolCallId}`} live={streaming} media={media} />);
        continue;
      }
      nodes.push(
        <ToolCard
          compact
          errorText={part.state === "output-error" ? part.errorText : undefined}
          input={part.input}
          key={`${message.id}-${i}`}
          kind={part.kind}
          live={streaming}
          media={media}
          name={getToolName(part)}
          output={part.state === "output-available" ? part.output : undefined}
          state={part.state}
          title={part.title}
        />,
      );
      continue;
    }
    nodes.push(
      <Part
        here={here}
        key={`${message.id}-${i}`}
        label={labelOf(parts, i)}
        live={streaming && i === parts.length - 1}
        media={media}
        message={message}
        onPermission={onPermission}
        onQuestion={onQuestion}
        openDocument={openDocument}
        own={own}
        part={part}
        streaming={streaming}
      />,
    );
  }
  return nodes;
}

/** One part of a message. `live` means it is the newest part of a turn still streaming. */
function Part<M extends Message>({
  part: mine,
  label,
  live,
  streaming,
  message,
  own,
  media,
  onPermission,
  onQuestion,
  openDocument,
  here,
}: {
  part: M["parts"][number];
  label?: string;
  live: boolean;
  streaming: boolean;
  message: M;
  own: (part: M["parts"][number]) => ReactNode | undefined;
  media?: MediaLink;
  onPermission?: (id: string, decision: PermissionDecision) => Promise<boolean>;
  onQuestion?: (id: string, answer: { answers: QuestionAnswers } | { skip: true }) => Promise<string | null>;
  openDocument?: (id: string) => void;
  here?: string | null;
}) {
  const drawn = own(mine);
  if (drawn !== undefined) return drawn;
  const part: MessagePart = mine;

  if (part.type === "text") {
    // A user message the model was sent more of shows what the person wrote, once, in its first words.
    const display = message.role === "user" ? message.metadata?.display : undefined;
    if (display !== undefined && message.parts.find((p) => p.type === "text") !== mine) return null;
    const text = display ?? part.text;
    if (!text.trim()) return null;
    return message.role === "user" ? <p className="whitespace-pre-wrap">{text}</p> : <Response className="leading-relaxed" text={text} />;
  }

  if (part.type === "reasoning") {
    if (!part.text.trim()) return null;
    return <Thinking streaming={live && part.state !== "done"} text={part.text} />;
  }

  if (part.type === "file") {
    const media = part.mediaType.startsWith("video/") ? (
      <video className="max-h-40 w-fit max-w-full rounded-md border border-border" controls src={part.url} />
    ) : (
      <img alt={label ?? "reference"} className="max-h-40 w-fit max-w-full rounded-md border border-border object-cover" src={part.url} />
    );
    if (!label) return media;
    return (
      <span className="relative block w-fit max-w-full">
        {media}
        <span className="pointer-events-none absolute top-1 left-1 rounded bg-black/70 px-1 text-[10px] text-white">{label}</span>
      </span>
    );
  }

  if (isToolUIPart(part)) {
    return (
      <ToolCard
        errorText={part.state === "output-error" ? part.errorText : undefined}
        live={streaming}
        input={part.input}
        kind={part.kind}
        media={media}
        name={getToolName(part)}
        output={part.state === "output-available" ? part.output : undefined}
        state={part.state}
        title={part.title}
      />
    );
  }

  if (part.type === "data-notice") {
    const notice = part.data as { level: NoticeLevel; text: string };
    return <Notice level={notice.level}>{notice.text}</Notice>;
  }

  if (part.type === "data-status") {
    const status = part.data as { text?: string };
    if (!streaming || !status.text) return null;
    return <Working text={status.text} />;
  }

  // What was queued while the turn ran, in the answer where the model was handed it: the person's bubble, as any message of
  // theirs, or the card of the document that sent it.
  if (part.type === "data-queued") {
    const queued = part.data as { text: string; received?: Received };
    return (
      <div className="flex flex-col items-end gap-1" data-role="queued">
        <span className="text-meta text-dim">Sent while it worked · read after the step above</span>
        {queued.received ? <ReceivedCard received={queued.received} onOpen={openDocument} here={here} /> : <p className="max-w-[92%] whitespace-pre-wrap rounded-lg rounded-br-sm border border-border bg-surface-3 px-3 py-2">{queued.text}</p>}
      </div>
    );
  }

  if (part.type === "data-permission") {
    const request = part.data as PermissionRequest;
    const resolved = message.parts.find(
      (p) => p.type === "data-permission-resolved" && (p as { data?: PermissionResolution }).data?.id === request.id,
    );
    const resolution = resolved ? (resolved as { data: PermissionResolution }).data.decision : undefined;
    return <PermissionCard request={request} resolution={resolution} live={streaming} onDecide={onPermission} />;
  }

  if (part.type === "data-permission-resolved") return null;

  if (part.type === "data-question") {
    const request = part.data as QuestionRequest;
    const settled = message.parts.find(
      (p) => p.type === "data-question-settled" && (p as { data?: QuestionSettled }).data?.id === request.id,
    );
    return <QuestionCard request={request} settled={settled ? (settled as { data: QuestionSettled }).data : undefined} live={streaming} onAnswer={onQuestion} />;
  }

  if (part.type === "data-question-settled") return null;

  return null;
}

/**
 * The model's thinking, shown as it happens and folded away a second after it
 * is done, leaving one line saying how long it thought; one read back from the
 * server starts folded. Once the reader opens or closes it, it stays as they
 * left it. A long thought is capped and scrolls rather than pushing the answer
 * off the screen, and while it streams it follows the newest line the way the
 * transcript does: scrolling up to read the start lets go, scrolling back to
 * the bottom pins it again. Once done it lets go for good, so a thought opened
 * again reads from the top.
 */
function Thinking({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(streaming);
  const [touched, setTouched] = useState(false);
  const [seconds, setSeconds] = useState<number>();
  const started = useRef<number | null>(null);
  const follow = useStickToBottom({ initial: "instant", resize: "instant" });
  useEffect(() => {
    if (streaming) {
      started.current ??= Date.now();
      if (!touched) setOpen(true);
      return;
    }
    if (started.current === null) return;
    setSeconds(Math.ceil((Date.now() - started.current) / 1000));
    started.current = null;
    if (touched) return;
    const fold = setTimeout(() => setOpen(false), 1000);
    return () => clearTimeout(fold);
  }, [streaming, touched]);
  return (
    <Collapsible
      className="rounded-lg border border-border/70 bg-card/40 px-2.5 py-1.5"
      onOpenChange={(next) => {
        setTouched(true);
        setOpen(next);
      }}
      open={open}
    >
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 text-meta text-muted-foreground transition-colors hover:text-foreground">
        <BrainIcon className="size-3.5" />
        {streaming ? <span className="shimmer">Thinking…</span> : <span>{seconds ? `Thought for ${clock(seconds * 1000)}` : "Thought about it"}</span>}
        <ChevronDownIcon className={cn("ml-auto size-3.5 transition-transform", open && "rotate-180")} />
      </CollapsibleTrigger>
      <CollapsibleContent
        className="ui-fold thin-scrollbar mt-1.5 max-h-56 overflow-y-auto border-border/70 border-l pl-2.5 text-meta text-muted-foreground outline-none"
        ref={streaming ? follow.scrollRef : undefined}
      >
        <div ref={streaming ? follow.contentRef : undefined}>
          <Response text={text} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Parse a JSON error response body to its `.error` string when present. */
function readableError(message: string): string {
  try {
    const body = JSON.parse(message) as { error?: unknown };
    return typeof body.error === "string" ? body.error : message;
  } catch {
    return message;
  }
}

/**
 * Whether the conversation offers to carry on — Continue after unbuilt work,
 * Resume after a turn that ended unfinished — given the Transcript's own
 * props: never while a turn runs or something waits on the person.
 */
export function offersResume({ messages, status, interruptedTurn, draft, waiting }: { messages: Message[]; status: ChatStatus; interruptedTurn?: boolean; draft?: ReactNode; waiting?: ReactNode }): boolean {
  const last = messages.at(-1);
  const busy = status === "submitted" || status === "streaming";
  return !busy && !waiting && messages.length > 0 && (status === "error" || !!interruptedTurn || !!draft || (last?.role === "assistant" && hasStopped(last)));
}

/** Whether a turn ended by being stopped or cut short, so "resume" is worth offering. */
function hasStopped(message: Message): boolean {
  return message.parts.some((p) => p.type === "data-notice" && ["stopped", "error"].includes((p.data as { level: NoticeLevel }).level));
}

/**
 * The line shown while the model has said nothing yet. The clock that tells
 * "thinking" from "hung" is the usage line under it, which counts from the
 * turn's start and moves with every model call.
 */
function Working({ text = "Working…" }: { text?: string }) {
  return (
    <div className="flex items-center gap-2 text-meta text-muted-foreground">
      <Spinner className="size-3" />
      <span>{text}</span>
    </div>
  );
}


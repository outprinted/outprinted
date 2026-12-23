import { ArrowUpIcon, CameraIcon, ClockIcon, FileIcon, ImageIcon, ListPlusIcon, PencilIcon, PlusIcon, SquareIcon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Received } from "@platform/agent/protocol.ts";
import { insertLabels, withoutLabel, type Labeled } from "./attachments";
import { Dictate } from "./Dictate";
import { SenderLine } from "./Received";
import { Button } from "@platform/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@platform/ui/dropdown-menu.tsx";
import { Spinner } from "@platform/ui/spinner.tsx";
import { cn } from "@platform/ui/utils.ts";

/**
 * The box the request is written in.
 *
 * Everything that goes with a message lives inside the same frame as the words
 * — the pictures attached to it, and the chips for what the user pointed at —
 * because they are all part of the one thing being sent, and a row of
 * thumbnails floating above a separate text field never reads that way. The
 * model picker — the agent's mark, the model and its effort — sits in the
 * row of the send button, the action it decides; on a narrow box (the
 * composer container, under 32rem, as a rail at its default width is) it
 * takes a row of its own above the others, so the model's name reads whole,
 * and the button sits at the end of the + and Tools row. Files picked from the + menu go to
 * `onAttach` (attachments.ts): photos and videos for the model to look at,
 * anything else for the app, when the message is sent. Each attachment
 * carries its name (attachments.ts useAttachments): its number is on its
 * thumbnail, and however it arrives — pasted, dropped, picked, captured —
 * the name goes into the text at the cursor, "[Image #2]", so the words can
 * point at it; removing the attachment takes its name out of the text. A
 * name deleted from the text by hand leaves the picture attached: the
 * thumbnails are what is sent. What is still being made ready shows as a
 * tile of its own (`reading`), and the message, sent or queued, waits for
 * it. What the box says —
 * its placeholder, the button's name, what a file becomes — is the app's
 * (`words`), and so is a picture it can take of its own (`capture`).
 *
 * Words that start with / name one of the app's commands (`commands`), as
 * in Claude Code: while the box holds only "/" and the start of a name, the
 * commands it could be are listed above it, arrows move between them, Tab
 * completes the one picked and Enter runs it — as does sending its whole
 * name — in place of sending a message. A command that takes words
 * (`takesText`) runs with whatever follows its name, "/adversarial-review the
 * hinge"; after any other, the words are an ordinary message.
 *
 * While the model works the box still takes a message, as Claude Code's
 * does. Enter, or the queue button beside Stop — a phone's return key starts
 * a line — queues it (`onQueue`): the model reads it after its current step.
 * What is queued shows above the box, in order, each to take back into the
 * box to edit (its pencil, or ↑ in an empty box for the last) or to drop,
 * until it is handed over. A queued message is words alone: with
 * attachments or something pointed at, the box says to send it now instead,
 * and a command's name is run as ever, or refused while it cannot run,
 * never queued as words. Ctrl+Enter (⌘+Enter) sends now (`onSendNow`): it
 * stops the model first when it works, and otherwise sends as Enter does.
 *
 * The mic beside the button dictates (Dictate.tsx): what was said goes into
 * the text at the cursor, as an attachment's name does, to be read over
 * before it is sent.
 */
interface Chip {
  key: string;
  label: string;
  title?: string;
  /** Its colors, the app's for what the chip stands for. */
  className: string;
  onRemove: () => void;
}

/** Something the app does when its name is sent: /clear. */
export interface Command {
  name: string;
  description: string;
  /** The words after its name go to `run`, which gets "" without any. */
  takesText?: boolean;
  /** Undefined while it cannot run: not offered then, but still known, so its name is not queued as words while the model works. */
  run?: (text: string) => void;
}

interface Words {
  /** The box's placeholder. */
  placeholder: string;
  /** The send button's name. */
  send: string;
  /** What the + button adds, in a tooltip. */
  add: string;
  /** What a file attached for the app, not the model, becomes when the message is sent. */
  file: (name: string) => string;
}

export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  onQueue,
  onSendNow,
  queued,
  onEditQueued,
  onRemoveQueued,
  openDocument,
  here,
  busy,
  stopping,
  canSend,
  reading,
  attachments,
  onAttach,
  capture,
  onDraw,
  onRemoveAttachment,
  chips,
  commands,
  words,
  model,
  permission,
  voice,
  usage,
  context,
  notice,
  focusKey,
}: {
  value: string;
  onChange: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
  /** Queue the box's words for the model's next step, while it works. */
  onQueue: () => void;
  /** Ctrl+Enter: while the model works, stop it and send the box with what is queued; else send. */
  onSendNow: () => void;
  /** What is queued, oldest first, until a step hands it to the model; one another document sent with who sent it. */
  queued: ReadonlyArray<{ id: string; text: string; received?: Received }>;
  /** Take a queued message back into the box, to edit it. */
  onEditQueued: (id: string) => void;
  onRemoveQueued: (id: string) => void;
  /** Open another document: where a queued message another document sent links it. */
  openDocument?: (id: string) => void;
  /** The document this conversation is on, which such a link does not open again. */
  here?: string | null;
  busy: boolean;
  /** Stop was pressed and the turn is still ending: the button waits with it. */
  stopping?: boolean;
  canSend: boolean;
  /** Something attached is still being made ready: a tile says so, and the message waits for it, queued or sent. */
  reading?: boolean;
  attachments: Labeled[];
  onAttach: (files: File[]) => void;
  /** A picture the app can attach of what it shows now, and the menu's name for it; none where it has none to take. */
  capture?: { label: string; onCapture: () => void };
  /** Open the app's own drawing tool, to sketch or mark up what it shows. */
  onDraw?: () => void;
  onRemoveAttachment: (id: string) => void;
  chips: Chip[];
  /** What the box offers to run now; none while it cannot run any. */
  commands: Command[];
  words: Words;
  /** Which agent and model answer, and its effort: in the row of the button they apply to. */
  model: ReactNode;
  /** Compact 3-mode ACP permission selector beside the model picker. */
  permission?: ReactNode;
  voice?: ReactNode;
  /** The document's total model usage, in a row under the box beside `context`. */
  usage?: ReactNode;
  /** How full the model's window is, in a row under the box. */
  context?: ReactNode;
  /** Something to know before sending, such as no model being set up. */
  notice?: ReactNode;
  /** Incrementing token to focus the textarea and place the caret at the end. */
  focusKey?: number;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!focusKey || !box.current) return;
    const el = box.current;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [focusKey]);
  // The attachments whose names are already in the text, and where the cursor goes once new ones are put in.
  const named = useRef<Set<string> | null>(null);
  const caret = useRef<number | null>(null);
  // Put in as the attachment is drawn, before the browser takes another key: put in a moment after, the text it was put into was the text before a key typed meanwhile, which it then wrote over ("[Image #1] his one" for "this one", in a pnpm check).
  useLayoutEffect(() => {
    const ids = new Set(attachments.map((a) => a.id));
    // One the text names already, as a message given back to the box does (attachments.ts restore), is not put in again.
    const fresh = named.current ? attachments.filter((a) => !named.current!.has(a.id) && !value.includes(a.label)) : [];
    named.current = ids;
    if (!fresh.length) return;
    // Where the cursor stands, or stood when the box lost focus; the end of an untouched box.
    const put = insertLabels(value, box.current?.selectionEnd ?? value.length, fresh.map((a) => a.label));
    caret.current = put.caret;
    onChange(put.text);
    // Only a new attachment puts its name in, into the text as it stands then.
  }, [attachments]);
  useLayoutEffect(() => {
    if (caret.current === null || !box.current) return;
    box.current.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [value]);
  // The commands the box could be naming, while it holds only "/" and the start of one; Escape puts the list away until the text changes.
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const typed = /^\/(\S*)$/.exec(value)?.[1];
  const offered = typed === undefined || value === dismissed ? [] : commands.filter((c) => c.run && c.name.startsWith(typed));
  const picked = offered[Math.min(pick, offered.length - 1)];
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [picked]);
  // The whole name of a command in the box, and the words after it when it takes any: what sending runs, when it can run now.
  const spelled = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(value.trim());
  const command = spelled ? commands.find((c) => c.name === spelled[1] && (c.takesText || !spelled[2])) : undefined;
  const whole = command?.run ? command : undefined;
  const run = (c: Command, text = "") => {
    onChange("");
    setPick(0);
    c.run?.(text);
  };
  // While the model works: why the box's words cannot be queued, when they cannot. A command is run or refused, never queued as words.
  const unqueued =
    !busy || !value.trim() || whole
      ? undefined
      : command
        ? `/${command.name} can't run while the model works; it isn't sent as a message.`
        : attachments.length || chips.length
          ? "A queued message is words only. Ctrl+Enter stops the model and sends this with what is attached and pointed at."
          : undefined;
  const canQueue = busy && !!value.trim() && !command && !unqueued && !reading;
  // What dictation has to say: the first use's download, or why nothing was heard.
  const [dictated, setDictated] = useState<{ text: string; warn?: boolean } | null>(null);
  const putSpoken = (text: string) => {
    const put = insertLabels(value, box.current?.selectionEnd ?? value.length, [text]);
    caret.current = put.caret;
    onChange(put.text);
    box.current?.focus();
  };
  const submit = (form: HTMLFormElement | null) => {
    const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (button && !button.disabled) form?.requestSubmit();
  };
  // Enter sends and Shift+Enter starts a line; not while an IME is composing, and only when
  // there is a send button to press, not a disabled one. While the model works Enter queues instead.
  // On a touch screen Enter starts a line and the buttons send or queue, since a phone's keyboard has no Shift+Enter.
  // Ctrl+Enter sends now, on any screen: while the model works it stops it first.
  // While commands are offered, the arrows pick one, Tab completes it and Enter runs it.
  const sendOnEnter = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || e.nativeEvent.isComposing) return;
    if (picked && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setPick((offered.indexOf(picked) + (e.key === "ArrowDown" ? 1 : offered.length - 1)) % offered.length);
      return;
    }
    if (picked && e.key === "Tab") {
      e.preventDefault();
      onChange(`/${picked.name}${picked.takesText ? " " : ""}`);
      return;
    }
    if (picked && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      run(picked);
      return;
    }
    if (picked && e.key === "Escape") {
      setDismissed(value);
      return;
    }
    // As in Claude Code, ↑ in an empty box takes the last queued message of the person's back to edit.
    const mine = [...queued].reverse().find((q) => !q.received);
    if (e.key === "ArrowUp" && !value && mine) {
      e.preventDefault();
      onEditQueued(mine.id);
      return;
    }
    if (e.key !== "Enter" || e.shiftKey) return;
    const { form } = e.currentTarget;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (!busy) submit(form);
      else if (whole) run(whole, spelled?.[2]?.trim());
      else if (!command) onSendNow();
      return;
    }
    if (matchMedia("(pointer: coarse)").matches) return;
    e.preventDefault();
    if (!busy) submit(form);
    else if (whole) run(whole, spelled?.[2]?.trim());
    else if (canQueue) onQueue();
  };
  return (
    <div className="@container/composer space-y-2 border-border border-t bg-surface p-3">
      {notice}
      {queued.length > 0 && (
        <section aria-label="Queued messages" className="space-y-1">
          <p className="flex items-center gap-1.5 px-0.5 text-meta text-muted-foreground">
            <ClockIcon className="size-3.5 shrink-0" />
            {busy ? "Queued: the model reads these after its current step" : "Queued: they go with your next message"}
          </p>
          <ul className="space-y-1">
            {queued.map((q) => (
              <li className="flex items-start gap-1 rounded-md border border-border border-dashed bg-surface-2 py-0.5 pr-0.5 pl-2.5 text-body text-foreground" key={q.id}>
                {q.received ? (
                  // Another document's: shown as its sender's, and not the person's to edit into words of their own.
                  <div className="min-w-0 flex-1 py-1">
                    <SenderLine from={q.received.from} onOpen={openDocument} here={here} />
                    <p className="line-clamp-2 whitespace-pre-wrap break-words">{q.received.text}</p>
                  </div>
                ) : (
                  <>
                    <p className="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap break-words py-1">{q.text}</p>
                    <Button aria-label="Edit queued message" onClick={() => onEditQueued(q.id)} size="icon-sm" title="Take it back into the box to edit; ↑ in an empty box takes the last one" variant="ghost">
                      <PencilIcon />
                    </Button>
                  </>
                )}
                <Button aria-label="Remove queued message" onClick={() => onRemoveQueued(q.id)} size="icon-sm" title="Take it off the queue" variant="ghost">
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {unqueued && (
        <p className="px-0.5 text-meta text-warning" role="status">
          {unqueued}
        </p>
      )}
      {dictated && (
        <p className={cn("px-0.5 text-meta", dictated.warn ? "text-warning" : "text-muted-foreground")} role="status">
          {dictated.text}
        </p>
      )}
      <input
        aria-label="Upload files"
        name="files"
        className="hidden"
        multiple
        onChange={(e) => {
          if (e.currentTarget.files) onAttach([...e.currentTarget.files]);
          // So the same file can be picked again after it was removed.
          e.currentTarget.value = "";
        }}
        ref={picker}
        title="Upload files"
        type="file"
      />
      <form
        className="flex w-full flex-col overflow-hidden rounded-lg border border-border bg-surface-2 focus-within:border-border-strong"
        onSubmit={(e) => {
          e.preventDefault();
          if (whole) run(whole, spelled?.[2]?.trim());
          else onSend();
        }}
      >
        {(attachments.length > 0 || chips.length > 0 || reading) && (
          <div className="flex flex-wrap items-center gap-1.5 px-2 pt-2 pb-3 font-medium text-muted-foreground text-sm">
            {attachments.map((a) => (
              <span className="group relative" key={a.id}>
                {a.kind === "file" ? (
                  // A file to keep with the document: its name, which is what it will be there.
                  <span className="flex h-12 max-w-40 items-center gap-1.5 rounded-md border border-border bg-surface-3 px-2 text-meta text-foreground" title={`${a.label} ${words.file(a.name)}`}>
                    <FileIcon className="size-4 shrink-0 text-dim" />
                    <span className="shrink-0 text-dim">#{a.n}</span>
                    <span className="truncate">{a.name}</span>
                  </span>
                ) : (
                  <>
                    {a.kind === "video" && !a.poster ? (
                      <span className="flex size-12 items-center justify-center rounded-md border border-border bg-surface-3 text-lg">🎬</span>
                    ) : (
                      <img alt={a.name} className="size-12 rounded-md border border-border object-cover" src={a.poster ?? a.dataUrl} title={a.name} />
                    )}
                    {/* Its number, as the text names it: [Image #2], [Video #1]. */}
                    <span className="pointer-events-none absolute top-0.5 left-0.5 rounded bg-black/70 px-1 text-[10px] text-white">
                      {a.kind === "video" ? "▶ " : ""}
                      #{a.n}
                    </span>
                  </>
                )}
                {/* What the clip costs to send, which for a video is worth knowing before it goes. */}
                {a.kind !== "file" && (
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 rounded-b-md bg-black/60 text-center text-[10px] text-white">
                    {Math.round(a.bytes / 1024)}KB
                  </span>
                )}
                {/* On a touch screen the cross is larger and its target reaches past it, since 16 px is below a fingertip. */}
                <button
                  className="-right-1.5 -top-1.5 absolute flex size-4 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground hover:text-foreground pointer-coarse:-right-2 pointer-coarse:-top-2 pointer-coarse:size-6 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
                  onClick={() => {
                    onRemoveAttachment(a.id);
                    onChange(withoutLabel(value, a.label));
                  }}
                  title={`remove ${a.label} ${a.name}`}
                  type="button"
                >
                  <XIcon className="size-2.5" />
                </button>
              </span>
            ))}
            {reading && (
              <span aria-label="Reading what was attached" className="flex size-12 items-center justify-center rounded-md border border-border bg-surface-3" role="status" title="Reading what was attached: the message waits for it">
                <Spinner />
              </span>
            )}
            {chips.map((chip) => (
              <span
                className={cn("flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 font-normal text-meta", chip.className)}
                key={chip.key}
                title={chip.title}
              >
                <span className="truncate">{chip.label}</span>
                <button className="grid size-5 place-items-center opacity-70 hover:opacity-100" onClick={chip.onRemove} type="button" aria-label={`Remove ${chip.label}`}>
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {offered.length > 0 && (
          <div aria-label="Commands" className="thin-scrollbar max-h-60 overflow-y-auto border-border border-b p-1" ref={list} role="listbox">
            {offered.map((c) => (
              <button
                aria-selected={c === picked}
                className={cn("flex w-full min-w-0 cursor-pointer items-baseline gap-2 rounded px-2 py-1 text-left text-meta", c === picked ? "bg-surface-3" : "hover:bg-surface-3")}
                key={c.name}
                onClick={() => run(c)}
                // The box keeps the focus, so the arrows and Enter go on working.
                onMouseDown={(e) => e.preventDefault()}
                role="option"
                type="button"
              >
                <span className="shrink-0 font-mono text-foreground">/{c.name}</span>
                <span className="truncate text-muted-foreground">{c.description}</span>
              </button>
            ))}
          </div>
        )}

        <textarea
          ref={box}
          aria-label="Message to the model"
          name="message"
          className="field-sizing-content max-h-56 min-h-11 w-full resize-none bg-transparent p-3 text-body text-foreground outline-none placeholder:text-dim max-sm:min-h-10 max-sm:pb-1 max-sm:text-[16px] sm:min-h-[64px]"
          data-framed
          onChange={(e) => onChange(e.target.value)}
          onCompositionEnd={() => (composing.current = false)}
          onCompositionStart={() => (composing.current = true)}
          onKeyDown={sendOnEnter}
          placeholder={words.placeholder}
          value={value}
        />

        <div className="flex flex-wrap items-center justify-between gap-1 px-2 pt-1.5 pb-2 @max-[32rem]/composer:justify-start font-medium text-muted-foreground text-sm">
          <div className="flex min-w-0 grow basis-60 items-center gap-1 @max-[32rem]/composer:contents">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  aria-label="Add"
                  className="size-8"
                  size="icon"
                  title={words.add}
                  variant="ghost"
                >
                  <PlusIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="border-border-strong bg-surface-2">
                <DropdownMenuItem
                  onSelect={(e) => {
                    e.preventDefault();
                    picker.current?.click();
                  }}
                >
                  <ImageIcon className="mr-2 size-4" /> Add photos, videos or files
                </DropdownMenuItem>
                {onDraw && (
                  <DropdownMenuItem onSelect={onDraw}>
                    <PencilIcon className="mr-2 size-4" /> Draw a sketch
                  </DropdownMenuItem>
                )}
                {capture && (
                  <DropdownMenuItem onSelect={capture.onCapture}>
                    <CameraIcon className="mr-2 size-4" /> {capture.label}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {permission}
            <div className="min-w-0 @max-[32rem]/composer:order-first @max-[32rem]/composer:w-full">{model}</div>
          </div>
          <div className="ml-auto flex items-center gap-2 @max-[32rem]/composer:grow @max-[32rem]/composer:justify-end">
            <Dictate onSay={setDictated} onText={putSpoken} />
            {voice}
            {/* While the model works and there is something written, the button that queues it: a phone's return key only starts a line. */}
            {busy && value.trim() && (
              <Button aria-label="Queue" className="size-8 rounded-full" disabled={!canQueue} onClick={onQueue} size="icon" title="Queue it: the model reads it after its current step (Enter). Ctrl+Enter stops the model and sends it now.">
                <ListPlusIcon />
              </Button>
            )}
            {/* While the model works it is Stop, and no submit button, so Enter never sends the form then. */}
            <Button
              aria-label={busy ? (stopping ? "Stopping" : "Stop") : words.send}
              className="size-8 rounded-full"
              disabled={busy ? !!stopping : !canSend}
              onClick={(e) => {
                if (!busy) return;
                // Stopping re-renders this as the submit button before the click's default action runs, which would send the form.
                e.preventDefault();
                onStop();
              }}
              size="icon"
              title={busy ? (stopping ? "Stopping: the step in progress is being ended, and what it wrote is kept." : "Stop the model now; what it has built so far stays. Ctrl+Enter stops it and sends what you wrote.") : "Send to the model (Enter). Shift+Enter for a new line."}
              type={busy ? "button" : "submit"}
              variant={busy ? "destructive" : "default"}
            >
              {busy ? stopping ? <Spinner /> : <SquareIcon className="fill-current" /> : <ArrowUpIcon />}
            </Button>
          </div>
        </div>
      </form>
      <div className="-mt-1 flex items-center justify-between gap-2 empty:hidden">
        {usage}
        {context && <div className="ml-auto">{context}</div>}
      </div>
    </div>
  );
}

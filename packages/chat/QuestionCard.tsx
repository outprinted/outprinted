import { CheckIcon, MessageCircleQuestionMarkIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@platform/ui/button.tsx";
import { Input } from "@platform/ui/input.tsx";
import { cn } from "@platform/ui/utils.ts";
import type { QuestionAnswers, QuestionField, QuestionOutcome, QuestionRequest } from "@platform/agent/protocol.ts";

type Value = QuestionAnswers[string];

const filled = (v: Value | undefined) =>
  v !== undefined &&
  (typeof v === "string" ? v.trim() !== "" : typeof v === "number" ? Number.isFinite(v) : !Array.isArray(v) || v.length > 0);

/** An answer as the card reads it back: the options' labels, words as written, yes or no. */
function shown(field: QuestionField, v: Value): string {
  if (field.kind === "choice") return (Array.isArray(v) ? v : [v as string]).map((x) => field.options.find((o) => o.value === x)?.label ?? x).join(", ");
  if (field.kind === "yes-no") return v ? "Yes" : "No";
  return String(v);
}

function Choice({ field, value, set, disabled }: { field: Extract<QuestionField, { kind: "choice" }>; value: Value | undefined; set: (v: Value | undefined) => void; disabled: boolean }) {
  const picked = Array.isArray(value) ? value : value === undefined ? [] : [value as string];
  const pick = (option: string) => {
    if (field.multiple) set(picked.includes(option) ? picked.filter((p) => p !== option) : [...picked, option]);
    else set(picked.includes(option) ? undefined : option);
  };
  return (
    <div className="flex flex-col gap-1" role={field.multiple ? "group" : "radiogroup"} aria-label={field.title ?? field.description ?? field.key}>
      {field.options.map((o) => {
        const on = picked.includes(o.value);
        return (
          <button
            aria-checked={on}
            className={cn(
              "flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors disabled:opacity-60",
              on ? "border-primary/60 bg-primary/10" : "border-border bg-surface-2/60 hover:bg-surface-3",
            )}
            disabled={disabled}
            key={o.value}
            onClick={() => pick(o.value)}
            role={field.multiple ? "checkbox" : "radio"}
            type="button"
          >
            <span className={cn("mt-0.5 flex size-3.5 shrink-0 items-center justify-center border", field.multiple ? "rounded-sm" : "rounded-full", on ? "border-primary bg-primary text-primary-foreground" : "border-border-strong")}>
              {on && <CheckIcon className="size-2.5" aria-hidden />}
            </span>
            <span className="min-w-0">
              <span className="block text-foreground">{o.label}</span>
              {o.description && <span className="block text-meta text-dim">{o.description}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Field({ field, value, set, disabled }: { field: QuestionField; value: Value | undefined; set: (v: Value | undefined) => void; disabled: boolean }) {
  const name = field.title ?? field.key;
  // A box of words beside a pick is that question's own answer, so it reads as part of it: its words as the box's hint.
  if (field.kind === "text") {
    return (
      <label className="flex flex-col gap-1">
        <span className="text-meta text-muted-foreground">{name}</span>
        <Input aria-label={name} disabled={disabled} onChange={(e) => set(e.target.value)} placeholder={field.description} value={typeof value === "string" ? value : ""} />
      </label>
    );
  }
  const heading = field.title ?? (field.kind !== "choice" && !field.description ? field.key : undefined);
  return (
    <div className="flex flex-col gap-1.5">
      {(heading || field.description) && (
        <div>
          {heading && <span className="block text-meta font-medium uppercase tracking-wide text-muted-foreground">{heading}</span>}
          {field.description && <span className="block text-foreground">{field.description}</span>}
        </div>
      )}
      {field.kind === "choice" && <Choice disabled={disabled} field={field} set={set} value={value} />}
      {field.kind === "number" && (
        <Input
          aria-label={name}
          disabled={disabled}
          inputMode={field.integer ? "numeric" : "decimal"}
          onChange={(e) => set(e.target.value)}
          type="text"
          value={typeof value === "string" ? value : typeof value === "number" ? String(value) : ""}
        />
      )}
      {field.kind === "yes-no" && (
        <div className="flex gap-1.5" role="radiogroup" aria-label={name}>
          {[true, false].map((yes) => (
            <Button aria-checked={value === yes} disabled={disabled} key={String(yes)} onClick={() => set(value === yes ? undefined : yes)} role="radio" size="xs" variant={value === yes ? "default" : "outline"}>
              {yes ? "Yes" : "No"}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A question an ACP agent asks the person mid-turn: its options to pick and a box for words of their own, answered or skipped; read back once settled. */
export function QuestionCard({
  request,
  settled,
  live,
  onAnswer,
}: {
  request: QuestionRequest;
  settled?: QuestionOutcome;
  live: boolean;
  onAnswer?: (id: string, answer: { answers: QuestionAnswers } | { skip: true }) => Promise<string | null>;
}) {
  const [values, setValues] = useState<Record<string, Value | undefined>>({});
  const [sent, setSent] = useState<QuestionOutcome | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const outcome = settled ?? sent ?? (!live ? { cancelled: true as const } : undefined);
  const open = !outcome && !!onAnswer;
  const ready = request.fields.every((f) => !f.required || filled(values[f.key]));

  const send = async (answer: { answers: QuestionAnswers } | { skip: true }) => {
    if (!onAnswer || sending) return;
    setSending(true);
    setError(null);
    try {
      const refused = await onAnswer(request.id, answer);
      if (refused) setError(refused);
      else setSent("skip" in answer ? { skipped: true } : answer);
    } catch {
      setError("Could not send your answer. Try again.");
    } finally {
      setSending(false);
    }
  };
  const answers = (): QuestionAnswers => {
    const out: QuestionAnswers = {};
    for (const f of request.fields) {
      const v = values[f.key];
      if (!filled(v)) continue;
      if (f.kind === "number" && typeof v === "string") {
        const n = Number(v.trim());
        out[f.key] = Number.isFinite(n) ? n : v.trim();
      } else if (f.kind === "text" && typeof v === "string") {
        out[f.key] = v.trim();
      } else {
        out[f.key] = v!;
      }
    }
    return out;
  };
  const answered = outcome && "answers" in outcome ? request.fields.filter((f) => filled(outcome.answers[f.key])) : [];

  return (
    <div
      aria-label={`Question: ${request.message}`}
      className={cn("rounded-lg border px-3 py-2.5 text-body", open ? "border-primary/40 bg-primary/5" : "border-border bg-surface-2/70")}
      data-question-id={request.id}
      role="region"
    >
      <div className="flex items-center gap-2">
        {outcome && "answers" in outcome ? (
          <CheckIcon className="size-4 shrink-0 text-success" aria-hidden />
        ) : outcome ? (
          <XIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <MessageCircleQuestionMarkIcon className="size-4 shrink-0 text-primary" aria-hidden />
        )}
        <span className="min-w-0 flex-1 font-medium text-foreground">{request.message}</span>
        {outcome && !("answers" in outcome) && <span className="shrink-0 text-meta text-muted-foreground">{"skipped" in outcome ? "Skipped" : "Not answered"}</span>}
      </div>
      {outcome && "answers" in outcome ? (
        answered.length > 0 && (
          <dl className="mt-1.5 flex flex-col gap-1">
            {answered.map((f) => (
              <div className="flex gap-2" key={f.key}>
                <dt className="shrink-0 text-muted-foreground">{f.title ?? f.description ?? f.key}:</dt>
                <dd className="min-w-0 text-foreground">{shown(f, outcome.answers[f.key]!)}</dd>
              </div>
            ))}
          </dl>
        )
      ) : (
        open && (
          <div className="mt-2 flex flex-col gap-3">
            {request.fields.map((f) => (
              <Field disabled={sending} field={f} key={f.key} set={(v) => setValues((was) => ({ ...was, [f.key]: v }))} value={values[f.key]} />
            ))}
            {error && <p className="text-meta text-destructive">{error}</p>}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button disabled={sending || !ready} onClick={() => void send({ answers: answers() })} size="xs" variant="default">
                Send answer
              </Button>
              <Button disabled={sending} onClick={() => void send({ skip: true })} size="xs" variant="ghost">
                Skip
              </Button>
            </div>
          </div>
        )
      )}
    </div>
  );
}

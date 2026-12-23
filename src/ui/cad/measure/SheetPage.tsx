import { CameraIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, ImageIcon, RulerIcon, Trash2Icon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { attachmentsFrom } from "@platform/ui/attachments.ts";
import { Button } from "@platform/ui/button.tsx";
import { Input } from "@platform/ui/input.tsx";
import { Textarea } from "@platform/ui/textarea.tsx";
import { useUndo } from "@platform/ui/undo.tsx";
import { cn } from "@platform/ui/utils.ts";
import { isAnswered, isOpen, photoPath, readingOf, type ShownSheet, switchable } from "../../../cad/measure/sheet";
import type { SheetAnswer, SheetStep } from "../../../cad/measure/types";
import { CaliperDrawing } from "./caliper";
import { OnMyPhone } from "./OnMyPhone";
import { sendJson } from "@platform/ui/fetch.ts";
import { fileUrl } from "../../state/files";

/**
 * Mobile-first measuring sheet page (`/measure/<id>`, optional `?sheet=<n>`).
 * Auto-saves readings and photos per step; Done persists `measurements.json`
 * and posts the completed readings back to the agent turn when requested.
 * On the computer it offers Open on my phone; on the phone that opened it
 * (`?phone=true`, through the door apps/product/desktop/phone.ts) it leads to
 * no other page of the app, which the door does not open, and Done ends on
 * the sheet, the door closing behind it.
 */

/** Another sheet of the document's page, on the phone too where this one is. */
const sheetHref = (id: string, n: number, phone: boolean) => `/measure/${encodeURIComponent(id)}?sheet=${n}${phone ? "&phone=true" : ""}`;

/** A step as the form holds it: the readings as typed, so "136," is not lost while it is written, and the unit they are typed in. */
interface Form {
  readings: string[];
  unit: string;
  unsure: boolean;
  again: boolean;
  note: string;
  /** Where the photo shows from: the server's copy, or the one just taken. */
  photo?: string;
  dirty: boolean;
}

/** A box's reading as the step keeps it (sheet.ts readingOf): undefined for an empty box, null for one that does not read. */
const reading = (st: SheetStep, f: Form, text: string) => readingOf(text, f.unit, st.unit ?? "mm");

const photoUrl = (id: string, step: string, taken: number) => `/api/session/${encodeURIComponent(id)}/sheet/photo?step=${encodeURIComponent(step)}&at=${taken}`;

/** A unit as the sheet names it to the person. */
const UNIT_NAME: Record<string, string> = { mm: "mm", in: "inches" };

/** How long after the last key a step being typed is saved. */
const TYPED_MS = 600;

/** The readings typed that read, as an answer holds them, and what was typed for each where one was a fraction or in the other unit. */
function valuesOf(st: SheetStep, f: Form): { values: number[]; typed?: string[] } {
  const read = f.readings.map((r) => reading(st, f, r)).filter((v) => !!v);
  const unit = st.unit ?? "mm";
  return { values: read.map((r) => r.value), ...(read.some((r) => r.typed) ? { typed: read.map((r) => r.typed ?? `${r.value} ${unit}`) } : {}) };
}

/** A step's answer as it is sent: the step whole, a photo only when one was just taken (a data URL) or taken away (null). */
function answerBody(n: number, st: SheetStep, f: Form, photo?: string | null): string {
  return JSON.stringify({ sheet: n, step: st.id, ...(st.kind === "number" ? { ...valuesOf(st, f), unsure: f.unsure } : {}), again: f.again, note: f.note, ...(photo !== undefined ? { photo } : {}) });
}

/** Whether two forms say the same answer, the photo aside. */
const sameAnswer = (a: Form, b: Form) => a.readings.join("\0") === b.readings.join("\0") && a.unit === b.unit && a.unsure === b.unsure && a.again === b.again && a.note === b.note;

/** A photo the page shows, as a JPEG data URL to send back; null when it could not be read. */
async function dataUrlOf(src: string): Promise<string | null> {
  if (src.startsWith("data:")) return src;
  const blob = await fetch(src)
    .then((r) => (r.ok ? r.blob() : null))
    .catch(() => null);
  if (!blob) return null;
  return new Promise((read) => {
    const r = new FileReader();
    r.onload = () => read(typeof r.result === "string" ? r.result : null);
    r.onerror = () => read(null);
    r.readAsDataURL(blob);
  });
}

/** What was typed into one box, "5/16 in": the reading and its unit. */
const typedParts = (t: string) => ({ text: t.slice(0, t.lastIndexOf(" ")), unit: t.slice(t.lastIndexOf(" ") + 1) });

function formOf(id: string, step: SheetStep, a: SheetAnswer | undefined): Form {
  const n = step.readings ?? 1;
  // Typed in another unit or as a fraction, each box shows what was typed, in the unit the first was typed in.
  const unit = a?.typed?.length ? typedParts(a.typed[0]).unit : (step.unit ?? "mm");
  const shown = (i: number) => {
    const t = a?.typed?.[i];
    if (t === undefined) return a?.values?.[i] !== undefined ? String(a.values[i]) : "";
    return typedParts(t).unit === unit ? typedParts(t).text : t;
  };
  return {
    readings: Array.from({ length: n }, (_, i) => shown(i)),
    unit,
    unsure: !!a?.unsure,
    again: !!a?.again,
    note: a?.note ?? "",
    ...(a?.photo ? { photo: photoUrl(id, step.id, a.at) } : {}),
    dirty: false,
  };
}

/** The form as the answer the server keeps of it (sheet.ts readAnswer), so the page counts a step answered as the server does (isAnswered). */
const answerOf = (st: SheetStep, f: Form | undefined): SheetAnswer | undefined => f && { values: valuesOf(st, f).values, again: f.again, note: f.note.trim(), photo: !!f.photo, at: 0 };

/** The sheet shown, and every sheet of the document by number, for the links between them. */
type Loaded = { sheet: ShownSheet; title?: string; sheets: Array<{ n: number; title: string }> };

/** The page at /measure/$id, ?sheet=<n> naming one. */
export default function SheetPage({ id, sheet: n, phone = false }: { id: string; sheet?: number; phone?: boolean }) {
  // "unread": the server did not answer at all, which a phone on a building's Wi-Fi meets; asked again by hand.
  const [loaded, setLoaded] = useState<Loaded | "missing" | "unread" | null>(null);
  const [forms, setForms] = useState<Record<string, Form>>({});
  const [current, setCurrent] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Done, the answers saved but not sent on: why, said on the sheet in place of going back to the part. */
  const [unsent, setUnsent] = useState<string | null>(null);
  /** Done on the phone: said there, the door shut behind it. */
  const [finished, setFinished] = useState(false);
  /** Dismissed on the phone: said there, the door shut behind it. */
  const [dismissed, setDismissed] = useState(false);
  const camera = useRef<HTMLInputElement>(null);
  const gallery = useRef<HTMLInputElement>(null);
  const api = `/api/session/${encodeURIComponent(id)}/sheet`;
  const undo = useUndo();
  /** What a save reads when it goes, which may be renders after it was asked for. */
  const now = useRef({ loaded, forms, unsent });
  now.current = { loaded, forms, unsent };
  /** Done and on its way back to the part: nothing is saved as the page goes. */
  const left = useRef(false);
  /** The saves, one after another, so what was typed last lands last. */
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  /** Each step's answer as last sent, so the same one is not sent again while it is on its way. */
  const sent = useRef<Record<string, string>>({});
  const typed = useRef<ReturnType<typeof setTimeout>>(undefined);

  /** Save a step whole; a photo only when one was just taken (a data URL), or taken away (null). `leaving`: as the page goes, sent at once rather than after the saves before it. */
  function save(st: SheetStep, f: Form, photo?: string | null, leaving = false): Promise<boolean> {
    const l = now.current.loaded;
    if (!l || typeof l !== "object") return Promise.resolve(false);
    const body = answerBody(l.sheet.n, st, f, photo);
    const send = async () => {
      sent.current[st.id] = body;
      // An answer without a photo outlives the page, so one sent as the page is left still lands.
      const res = await fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: !photo }).catch(() => null);
      const answer = (await res?.json().catch(() => ({}))) as { answer?: SheetAnswer; error?: string } | undefined;
      if (!res || !res.ok || !answer?.answer) {
        if (sent.current[st.id] === body) delete sent.current[st.id];
        // No answer at all is said like a refusal, so whoever asked lets go of the buttons.
        setError(!res ? "The answer could not be saved: the server did not answer. Try again." : (answer?.error ?? "The answer could not be saved."));
        return false;
      }
      setError(null);
      setLoaded((was) => (was && typeof was === "object" ? { ...was, sheet: { ...was.sheet, answers: { ...was.sheet.answers, [st.id]: answer.answer! } } } : was));
      // Still to save where more was typed while this was on its way.
      setForms((all) => ({ ...all, [st.id]: { ...all[st.id], dirty: !sameAnswer(all[st.id], f), ...(answer.answer!.photo ? { photo: photo ?? all[st.id].photo } : { photo: undefined }) } }));
      return true;
    };
    if (leaving) return send();
    const went = saving.current.then(send);
    saving.current = went;
    return went;
  }

  /** Save each step changed since it was saved whose readings are numbers: a moment after the last key, as a box is left, and as the page is left or hidden. */
  function saveTyped(leaving = false) {
    clearTimeout(typed.current);
    const { loaded: l, forms: all, unsent: over } = now.current;
    if (!l || typeof l !== "object" || !isOpen(l.sheet) || over !== null || left.current) return;
    for (const st of l.sheet.steps) {
      const f = all[st.id];
      if (!f?.dirty || f.readings.some((r) => reading(st, f, r) === null) || sent.current[st.id] === answerBody(l.sheet.n, st, f)) continue;
      void save(st, f, undefined, leaving);
    }
  }
  const savingTyped = useRef(saveTyped);
  savingTyped.current = saveTyped;
  useEffect(() => {
    const leave = () => savingTyped.current(true);
    const hidden = () => document.visibilityState === "hidden" && leave();
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hidden);
      clearTimeout(typed.current);
    };
  }, []);

  const load = useCallback(async (alive: () => boolean) => {
    const res = await fetch(n === undefined ? api : `${api}?n=${n}`).catch(() => null);
    const data = res?.ok ? ((await res.json()) as Loaded) : null;
    if (!alive()) return;
    if (!res) return setLoaded("unread");
    if (!data) return setLoaded("missing");
    setLoaded(data);
    setForms(Object.fromEntries(data.sheet.steps.map((st) => [st.id, formOf(id, st, data.sheet.answers[st.id])])));
    // Open on the first step still to do.
    const first = data.sheet.steps.findIndex((st) => !data.sheet.answers[st.id]);
    setCurrent(first < 0 ? 0 : first);
  }, [api, id, n]);

  // A load the page has moved past is dropped: React runs this twice on mount
  // in development, and the second answer, landing late, opened the sheet on
  // its first step again under the person's finger.
  useEffect(() => {
    let alive = true;
    void load(() => alive);
    return () => {
      alive = false;
    };
  }, [load]);

  if (loaded === null) return <Frame><p className="text-muted-foreground">Loading the sheet…</p></Frame>;
  if (loaded === "missing") return <Frame><p className="text-muted-foreground">This document has no measuring sheet{n === undefined ? "" : ` ${n}`}.</p>{!phone && <BackLink id={id} />}</Frame>;
  if (loaded === "unread") {
    return (
      <Frame>
        <p className="text-destructive" role="alert">The sheet could not be read: the server did not answer.</p>
        <Button variant="outline" className="h-12" onClick={() => (setLoaded(null), void load(() => true))}>Try again</Button>
      </Frame>
    );
  }
  const { sheet, sheets } = loaded;
  const step = sheet.steps[current];
  const form = forms[step.id];
  const answered = sheet.steps.filter((st) => isAnswered(st, answerOf(st, forms[st.id]))).length;
  const bad = form.readings.some((r) => reading(step, form, r) === null);

  const update = (patch: Partial<Form>) => {
    setForms((all) => ({ ...all, [step.id]: { ...all[step.id], ...patch, dirty: true } }));
    clearTimeout(typed.current);
    typed.current = setTimeout(() => savingTyped.current(), TYPED_MS);
  };

  /** Leave this step for another, saving it first when it changed. */
  async function go(to: number) {
    if (form.dirty) {
      if (bad) return setError("A reading is not a number. Use digits and one decimal point, like 136.62, or a fraction, like 5/16.");
      setBusy(true);
      const ok = await save(step, form);
      setBusy(false);
      if (!ok) return;
    }
    setCurrent(to);
    window.scrollTo(0, 0);
  }

  async function takePhoto(files: FileList | null) {
    // A HEIC where the browser reads none, or a photo too big for the phone's canvas, is refused: unsaid, the step stayed as it was with no word why.
    const {
      attached: [picture],
      refused: [why],
    } = await attachmentsFrom({ files: files ? [...files] : [] });
    if (why) return setError(`${why} Take it again, or pick a JPEG or a PNG.`);
    if (!picture) return;
    if (picture.kind !== "image") return setError(`${picture.name} is not a photo this browser can read. Take it again, or pick a JPEG or a PNG.`);
    setBusy(true);
    // A photo taken since: Undo would put the removed one over it.
    undo.drop();
    const f = { ...form, photo: picture.dataUrl };
    await save(step, f, picture.dataUrl);
    setBusy(false);
  }

  /** Take the step's photo away, with Undo to send it back: the server forgets it at once, so a copy is kept here first. */
  async function removePhoto() {
    if (!form.photo) return;
    const st = step;
    const which = current + 1;
    setBusy(true);
    const copy = await dataUrlOf(form.photo);
    if (!copy) {
      setBusy(false);
      return setError("The photo could not be read again to keep for Undo, so it was not removed. Try again.");
    }
    const removed = await save(st, { ...form, photo: undefined }, null);
    setBusy(false);
    if (!removed) return;
    undo.offer(`Photo removed from step ${which}.`, async () => {
      setBusy(true);
      await save(st, { ...now.current.forms[st.id], photo: copy }, copy);
      setBusy(false);
    });
  }

  async function done() {
    if (form.dirty && !(await save(step, form))) return;
    setBusy(true);
    const res = await sendJson(`${api}/done`, { sheet: sheet.n }).catch(() => null);
    // Saved, and for the app's agent sent as the next message by the server (routes.ts `/sheet/done`).
    const body = ((await res?.json().catch(() => ({}))) ?? {}) as { error?: string; sendError?: string };
    if (!res || !res.ok || body.sendError) setBusy(false);
    if (!res) return setError("The sheet could not be saved: the server did not answer. Try again.");
    if (!res.ok) return setError(body.error ?? "The sheet could not be saved.");
    if (body.sendError) return setUnsent(body.sendError);
    left.current = true;
    if (phone) return setFinished(true);
    backToPart(id);
  }

  async function dismiss() {
    clearTimeout(typed.current);
    setBusy(true);
    setError(null);
    await saving.current.catch(() => undefined);
    const res = await fetch(`${api}?n=${sheet.n}`, { method: "DELETE" }).catch(() => null);
    if (!res) {
      setBusy(false);
      return setError("The sheet could not be dismissed: the server did not answer. Try again.");
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setBusy(false);
      return setError(body.error ?? "The sheet could not be dismissed.");
    }
    left.current = true;
    if (phone) {
      setBusy(false);
      return setDismissed(true);
    }
    backToPart(id);
  }

  if (dismissed || sheet.dismissed) {
    return (
      <Frame>
        <Header sheet={sheet} sheets={phone ? [] : sheets} title={loaded.title} id={id} answered={0} phone={phone} dismissed />
        <section className="rounded-lg border border-border bg-surface-2 p-4">
          <p className="font-medium text-title">Dismissed</p>
          <p className="mt-2 text-muted-foreground">
            {phone ? "This measuring sheet was dismissed. You can close this page." : "This measuring sheet was dismissed without saving answers."}
          </p>
          {!phone && <div className="mt-4"><BackLink id={id} /></div>}
        </section>
      </Frame>
    );
  }

  if (phone && (finished || unsent !== null)) {
    return (
      <Frame>
        <Header sheet={sheet} sheets={[]} title={loaded.title} id={id} answered={sheet.steps.length} phone />
        <section className="rounded-lg border border-border bg-surface-2 p-4">
          <p className="flex items-center gap-2 font-medium text-title"><CheckIcon className="size-5 text-success" /> Saved on your computer</p>
          <p className="mt-2 text-muted-foreground">
            {unsent !== null ? `${unsent} Your answers are saved in measurements.json; send a message in the chat to carry on.` : "The answers are in measurements.json, where the agent reads them."} You can close this page.
          </p>
        </section>
      </Frame>
    );
  }

  if (unsent !== null || sheet.done) {
    // Replaced before it was done: kept as it stood, some steps maybe unanswered.
    const by = unsent === null && sheet.replaced;
    return (
      <Frame>
        <Header sheet={sheet} sheets={sheets} title={loaded.title} id={id} answered={by ? sheet.steps.filter((st) => isAnswered(st, sheet.answers[st.id])).length : sheet.steps.length} phone={phone} />
        <section className="rounded-lg border border-border bg-surface-2 p-4">
          {by ? (
            <>
              <p className="font-medium text-title">Replaced by sheet {by}</p>
              <p className="mt-2 text-muted-foreground">Sheet {by} took this one's place before it was done. What you entered here is kept in measurements.json, where the agent reads it.</p>
              <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
                <a href={sheetHref(id, by, phone)} className="inline-flex items-center gap-1 text-primary">Sheet {by} <ChevronRightIcon className="size-4" /></a>
                {!phone && <BackLink id={id} />}
              </div>
            </>
          ) : (
            <>
              <p className="flex items-center gap-2 font-medium text-title"><CheckIcon className="size-5 text-success" /> Saved in the project</p>
              <p className="mt-2 text-muted-foreground">
                {unsent !== null ? `${unsent} Your answers are saved in measurements.json; send a message in the chat to carry on.` : "The answers are in measurements.json, where the agent reads them."}
              </p>
              {!phone && <div className="mt-4"><BackLink id={id} /></div>}
            </>
          )}
        </section>
        {sheet.steps.map((st, i) => (
          <AnsweredStep key={st.id} id={id} sheet={sheet} step={st} index={i} />
        ))}
      </Frame>
    );
  }

  const last = current === sheet.steps.length - 1;
  return (
    <Frame>
      <Header sheet={sheet} sheets={sheets} title={loaded.title} id={id} answered={answered} phone={phone} onDismiss={() => void dismiss()} busy={busy} />
      {!phone && <OnMyPhone id={id} sheet={sheet.n} />}
      <nav className="flex flex-wrap gap-1.5" aria-label="Steps">
        {sheet.steps.map((st, i) => (
          <button
            key={st.id}
            type="button"
            onClick={() => void go(i)}
            aria-current={i === current ? "step" : undefined}
            aria-label={`Step ${i + 1}: ${st.title}${isAnswered(st, answerOf(st, forms[st.id])) ? ", answered" : ""}`}
            className={cn(
              "flex size-8 items-center justify-center rounded-full border text-meta tabular-nums",
              i === current ? "border-primary bg-primary text-primary-foreground" : isAnswered(st, answerOf(st, forms[st.id])) ? "border-success/60 text-success" : "border-border text-muted-foreground",
            )}
          >
            {i + 1}
          </button>
        ))}
      </nav>

      <section className="flex flex-col gap-4 rounded-lg border border-border bg-surface-2 p-4" aria-label={`Step ${current + 1}`}>
        <StepAsked id={id} sheet={sheet} step={step} index={current} />

        {step.kind === "number" && switchable(step) && (
          <div className="flex items-center gap-3" role="group" aria-label="Unit">
            <span className="w-24 shrink-0 text-muted-foreground">Unit</span>
            {(["mm", "in"] as const).map((u) => (
              <Button key={u} size="sm" variant={form.unit === u ? "active" : "outline"} aria-pressed={form.unit === u} onClick={() => update({ unit: u })}>
                {UNIT_NAME[u]}
              </Button>
            ))}
          </div>
        )}
        {step.kind === "number" &&
          form.readings.map((r, i) => (
            <label key={i} className="flex items-center gap-3">
              <span className="w-24 shrink-0 text-muted-foreground">{form.readings.length > 1 ? `Reading ${i + 1}` : "Reading"}</span>
              <Input
                // A fraction takes a slash and a space, which a phone's number pad lacks: inches, where fractions are written, get the keyboard.
                inputMode={form.unit === "in" ? "text" : "decimal"}
                autoComplete="off"
                enterKeyHint="next"
                className={cn("h-12 flex-1 text-title tabular-nums", reading(step, form, r) === null && "border-destructive")}
                value={r}
                onChange={(e) => update({ readings: form.readings.map((x, j) => (j === i ? e.target.value : x)) })}
                onBlur={() => saveTyped()}
                aria-label={form.readings.length > 1 ? `Reading ${i + 1} in ${UNIT_NAME[form.unit] ?? form.unit}` : `Reading in ${UNIT_NAME[form.unit] ?? form.unit}`}
              />
              <span className="w-8 text-muted-foreground">{form.unit}</span>
            </label>
          ))}

        <div className="flex flex-col gap-2">
          {/* Two file inputs: `capture="environment"` opens a phone's camera in one tap, while an input without `capture` lets the person choose from their photo gallery. */}
          <input ref={camera} type="file" accept="image/*" capture="environment" aria-label="Take a photo with the camera" className="hidden" onChange={(e) => void takePhoto(e.target.files).finally(() => (e.target.value = ""))} />
          <input ref={gallery} type="file" accept="image/*" aria-label="Choose a photo from the gallery" className="hidden" onChange={(e) => void takePhoto(e.target.files).finally(() => (e.target.value = ""))} />
          {form.photo ? (
            <div className="flex items-end gap-3">
              <Picture src={form.photo} alt={step.kind === "photo" ? "Your photo" : "Your photo of the reading"} missing="Your photo could not be shown. Take it again." className="max-h-48 max-w-[70%] rounded-md border border-border object-contain" />
              <div className="flex flex-col gap-2">
                <Button variant="outline" size="sm" onClick={() => camera.current?.click()} disabled={busy}><CameraIcon /> Again</Button>
                <Button variant="outline" size="sm" onClick={() => gallery.current?.click()} disabled={busy}><ImageIcon /> Gallery</Button>
                <Button variant="ghost" size="sm" onClick={() => void removePhoto()} disabled={busy}><Trash2Icon /> Remove</Button>
              </div>
            </div>
          ) : (
            <>
              <Button variant={step.kind === "photo" ? "default" : "outline"} className="h-12" onClick={() => camera.current?.click()} disabled={busy}>
                <CameraIcon /> {step.kind === "photo" ? "Take the photo" : "Photo of the reading (helps the model check it)"}
              </Button>
              <Button variant="outline" className="h-12" onClick={() => gallery.current?.click()} disabled={busy}>
                <ImageIcon /> Choose from gallery
              </Button>
            </>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          {step.kind === "number" && (
            <Button variant={form.unsure ? "active" : "outline"} size="sm" aria-pressed={form.unsure} onClick={() => update({ unsure: !form.unsure })}>
              Not sure
            </Button>
          )}
          <Button variant={form.again ? "active" : "outline"} size="sm" aria-pressed={form.again} onClick={() => update({ again: !form.again })}>
            Show me again
          </Button>
        </div>
        <Textarea placeholder="A note, if something was odd or you cannot do this step" value={form.note} onChange={(e) => update({ note: e.target.value })} onBlur={() => saveTyped()} rows={2} />
      </section>

      {undo.notice}
      {error && <p className="text-destructive" role="alert">{error}</p>}

      <div className="sticky bottom-0 -mx-4 flex gap-2 border-border border-t bg-background px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]">
        <Button variant="outline" className="h-12 flex-1" disabled={current === 0 || busy} onClick={() => void go(current - 1)}><ChevronLeftIcon /> Back</Button>
        {last ? (
          <Button className="h-12 flex-1" disabled={busy || bad || answered < sheet.steps.length} onClick={() => void done()} title={answered < sheet.steps.length ? "Every step needs a reading, a photo, Show me again or a note" : undefined}>
            <CheckIcon /> Done
          </Button>
        ) : (
          <Button className="h-12 flex-1" disabled={busy} onClick={() => void go(current + 1)}>Next <ChevronRightIcon /></Button>
        )}
      </div>
    </Frame>
  );
}

/** What a step asks, the same while it is answered and on a done sheet: its place among the steps, its title, where (its picture), with what (its jaws), and how. */
function StepAsked({ id, sheet, step, index }: { id: string; sheet: ShownSheet; step: SheetStep; index: number }) {
  return (
    <>
      <div>
        <p className="text-meta text-muted-foreground">Step {index + 1} of {sheet.steps.length}</p>
        <h2 className="font-semibold text-doc">{step.title}</h2>
      </div>
      {(step.on || step.photo) && (
        <Picture
          src={`/api/session/${encodeURIComponent(id)}/sheet/picture?step=${encodeURIComponent(step.id)}&n=${sheet.n}`}
          alt={step.photo ? `Where: the marks on your photo, for ${step.title}` : `Where: the red line on the part, for ${step.title}`}
          missing={step.photo ? `The marks on your photo could not be drawn: ${step.photo} could not be read from the project. The words below say where.` : "The red line on the part could not be drawn; it is drawn once the part is built. The words below say where."}
          className="w-full rounded-md border border-border"
        />
      )}
      <CaliperDrawing tool={step.tool} />
      <p className="whitespace-pre-wrap text-body">{step.how}</p>
      {step.hint && <p className="whitespace-pre-wrap text-meta text-muted-foreground">{step.hint}</p>}
    </>
  );
}

/**
 * A step of a done sheet, to look back at: what it asked, shown as it was
 * (StepAsked), and the answer it got. A photo is in the project by then
 * (Done moved it there), so it comes from the file.
 */
function AnsweredStep({ id, sheet, step, index }: { id: string; sheet: ShownSheet; step: SheetStep; index: number }) {
  const a = sheet.answers[step.id];
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border bg-surface-2 p-4" aria-label={`Step ${index + 1}`}>
      <StepAsked id={id} sheet={sheet} step={step} index={index} />
      <div className="flex flex-col gap-1.5 rounded-md border border-success/40 bg-background p-3">
        <p className="text-meta text-muted-foreground">Answer</p>
        {a?.values?.length ? (
          <p className="text-title tabular-nums">
            {a.values.join(", ")} {step.unit ?? "mm"}
            {a.typed && <span className="text-body text-muted-foreground"> · typed {a.typed.join(", ")}</span>}
            {a.unsure && <span className="text-body text-muted-foreground"> · not sure</span>}
          </p>
        ) : null}
        {a?.again && <p>Asked to be shown again</p>}
        {a?.note && <p className="whitespace-pre-wrap">“{a.note}”</p>}
        {a?.photo && (
          <Picture src={fileUrl(id, photoPath(sheet, step.id))} alt={step.kind === "photo" ? "Your photo" : "Your photo of the reading"} missing={`The photo is no longer in the project as ${photoPath(sheet, step.id)}.`} className="max-h-64 max-w-full rounded-md border border-border object-contain" />
        )}
        {!a?.values?.length && !a?.again && !a?.note && !a?.photo && <p className="text-muted-foreground">No answer</p>}
      </div>
    </section>
  );
}

/**
 * A picture from one of the sheet's routes, a pulsing box until it has
 * loaded: the part's is drawn on the server, which takes a moment. A data URL
 * (a photo just taken) is there at once. One the server cannot give — a line
 * on a part not built yet, a photo no longer in the project — says `missing`
 * in its place: the box pulsed on for good.
 */
function Picture({ src, alt, className, missing }: { src: string; alt: string; className?: string; missing: string }) {
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const ready = loaded === src || src.startsWith("data:");
  if (failed === src) return <p className="text-meta text-muted-foreground">{missing}</p>;
  return (
    <>
      {!ready && <div className={cn("animate-pulse bg-surface-3", className)} role="img" aria-label={alt} aria-busy="true" />}
      <img src={src} alt={alt} className={cn(className, !ready && "hidden")} onLoad={() => setLoaded(src)} onError={() => setFailed(src)} />
    </>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col gap-4 bg-background px-4 pt-[max(16px,env(safe-area-inset-top))] pb-4 text-body text-foreground">{children}</main>;
}

/** The sheet's header; with more than one sheet on the document, a link to each, which opens that sheet's own page. On the phone, the document's name and no way to it. */
function Header({ sheet, sheets, title, id, answered, phone, onDismiss, busy, dismissed }: { sheet: ShownSheet; sheets: Loaded["sheets"]; title?: string; id: string; answered: number; phone: boolean; onDismiss?: () => void; busy?: boolean; dismissed?: boolean }) {
  return (
    <header className="flex flex-col gap-2">
      {phone ? (
        title && <p className="text-meta text-muted-foreground">{title}</p>
      ) : (
        <a href={`/?session=${encodeURIComponent(id)}`} className="flex items-center gap-1 text-meta text-muted-foreground">
          <ChevronLeftIcon className="size-3.5" /> {title ?? "Back to the document"}
        </a>
      )}
      <div className="flex items-center gap-2">
        <RulerIcon className="size-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="text-meta text-muted-foreground">Measuring sheet {sheet.n}</p>
          <h1 className="truncate font-semibold text-title">{sheet.title}</h1>
        </div>
        {onDismiss && (
          <Button variant="ghost" size="sm" className="shrink-0" disabled={busy} onClick={onDismiss}>
            Dismiss
          </Button>
        )}
      </div>
      {sheets.length > 1 && (
        <nav className="flex flex-wrap items-center gap-x-1.5 text-meta" aria-label="Sheets">
          {sheets.map((x, i) => (
            <span key={x.n} className="flex items-center gap-1.5">
              {i > 0 && <span aria-hidden="true" className="text-muted-foreground">·</span>}
              <a
                href={sheetHref(id, x.n, phone)}
                title={x.title}
                aria-current={x.n === sheet.n ? "page" : undefined}
                className={x.n === sheet.n ? "font-medium text-foreground" : "text-primary"}
              >
                Sheet {x.n}
              </a>
            </span>
          ))}
        </nav>
      )}
      {!dismissed && (
        <div className="flex items-center gap-2 text-meta text-muted-foreground">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-3">
            <div className="h-full bg-primary transition-all" style={{ width: `${(answered / sheet.steps.length) * 100}%` }} />
          </div>
          <span className="tabular-nums">{answered} of {sheet.steps.length}</span>
        </div>
      )}
    </header>
  );
}

/**
 * Done, back to the part's page: by the browser's Back where this tab came
 * to the sheet from that page (its Measuring sheet button, the card in the
 * transcript), so the tab's history is as it was before the sheet; otherwise
 * — a link opened by itself, another sheet's link — the part's page in the
 * sheet's place.
 */
function backToPart(id: string) {
  const from = URL.canParse(document.referrer) ? new URL(document.referrer) : null;
  const fromPart = from?.origin === location.origin && from.pathname === "/" && from.searchParams.get("session") === id;
  if (fromPart && history.length > 1) history.back();
  else location.replace(`/?session=${encodeURIComponent(id)}`);
}

function BackLink({ id }: { id: string }) {
  return (
    <a href={`/?session=${encodeURIComponent(id)}`} className="inline-flex items-center gap-1 text-primary">
      <ChevronLeftIcon className="size-4" /> Back to the document
    </a>
  );
}

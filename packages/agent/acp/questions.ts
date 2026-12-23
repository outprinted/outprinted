import type { QuestionAnswers, QuestionField } from "../protocol";

/**
 * A question an agent asks the person over ACP: the agent's form (an ACP
 * form elicitation's `requestedSchema`, a JSON Schema object of plain
 * properties) as the fields the page shows (`questionFields`), and the
 * person's answer held to them before the agent is handed it (`answersTo`).
 * opencode's question tool, Claude Code's AskUserQuestion and Codex's
 * request_user_input all ask this way: a pick among options, each beside
 * an optional box for words of the person's own.
 */

type Schema = Record<string, unknown>;

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Options as JSON Schema names them: `oneOf`/`anyOf` of `{ const, title }`, or a bare `enum` (with `enumNames`). */
function optionsOf(s: Schema): Array<{ value: string; label: string; description?: string }> | undefined {
  const titled = (s.oneOf ?? s.anyOf) as unknown;
  if (Array.isArray(titled)) {
    if (!titled.length) return undefined;
    const options = titled.flatMap((o) => {
      const value = text((o as Schema)?.const);
      if (!value) return [];
      const description = text((o as Schema).description);
      return [{ value, label: text((o as Schema).title) ?? value, ...(description ? { description } : {}) }];
    });
    return options.length === titled.length ? options : undefined;
  }
  if (Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every((v) => text(v) !== undefined)) {
    const names = Array.isArray(s.enumNames) ? s.enumNames : [];
    return (s.enum as string[]).map((value, i) => ({ value, label: text(names[i]) ?? value }));
  }
  return undefined;
}

function fieldOf(key: string, s: Schema, required: boolean): QuestionField | undefined {
  const title = text(s.title);
  const description = text(s.description);
  const base = { key, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(required ? { required: true } : {}) };
  // JSON Schema nullable unions like `["string", "null"]` resolve to their non-null base type.
  const rawType = Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type;
  switch (rawType) {
    case "string": {
      const options = optionsOf(s);
      if (options) return { ...base, kind: "choice", options };
      return s.enum || s.oneOf || s.anyOf ? undefined : { ...base, kind: "text" };
    }
    case "array": {
      const options = optionsOf((s.items ?? {}) as Schema);
      return options ? { ...base, kind: "choice", options, multiple: true } : undefined;
    }
    case "number":
    case "integer": {
      const [min, max] = [num(s.minimum), num(s.maximum)];
      return { ...base, kind: "number", ...(rawType === "integer" ? { integer: true } : {}), ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
    }
    case "boolean":
      return { ...base, kind: "yes-no" };
    default:
      return undefined;
  }
}

/** The fields of an agent's form, in its order; undefined for one the page cannot show, which the agent is told was not answered. */
export function questionFields(schema: unknown): QuestionField[] | undefined {
  const s = (schema ?? {}) as Schema;
  const properties = s.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  const fields: QuestionField[] = [];
  for (const [key, property] of Object.entries(properties as Record<string, unknown>)) {
    const field = property && typeof property === "object" ? fieldOf(key, property as Schema, required.has(key)) : undefined;
    if (!field) return undefined;
    fields.push(field);
  }
  return fields.length ? fields : undefined;
}

/**
 * The person's answers as an agent that reads the box of words beside a
 * single pick in place of the pick is handed them (agents.ts
 * `wordsReplacePick`): a pick with words beside it goes into the box with
 * them, so neither is lost.
 */
export function wordsWithPick(fields: readonly QuestionField[], answers: QuestionAnswers): QuestionAnswers {
  const out = { ...answers };
  for (const f of fields) {
    const [pick, words] = [out[f.key], out[`${f.key}_custom`]];
    if (f.kind !== "choice" || f.multiple || typeof pick !== "string" || typeof words !== "string") continue;
    out[`${f.key}_custom`] = `${f.options.find((o) => o.value === pick)?.label ?? pick} (${words})`;
  }
  return out;
}

/** The person's answers as the agent is handed them, each held to its field (an empty one left out), or why they cannot be. */
export function answersTo(fields: readonly QuestionField[], said: unknown): { answers: QuestionAnswers } | { refused: string } {
  if (!said || typeof said !== "object" || Array.isArray(said)) return { refused: "The answers must be an object of the question's fields." };
  const given = said as Record<string, unknown>;
  const unknownKey = Object.keys(given).find((k) => !fields.some((f) => f.key === k));
  if (unknownKey) return { refused: `The question has no field ${unknownKey}.` };
  const out: QuestionAnswers = {};
  for (const f of fields) {
    const v = given[f.key];
    const empty = v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (f.required) return { refused: `${f.title ?? f.key} needs an answer.` };
      continue;
    }
    const wrong = { refused: `${f.title ?? f.key} is not answered as the question asks.` };
    switch (f.kind) {
      case "choice": {
        const picked = f.multiple ? v : [v];
        if (!Array.isArray(picked) || !picked.every((p) => f.options.some((o) => o.value === p))) return wrong;
        out[f.key] = f.multiple ? (picked as string[]) : (v as string);
        break;
      }
      case "text":
        if (typeof v !== "string") return wrong;
        out[f.key] = v.trim();
        break;
      case "number":
        if (typeof v !== "number" || !Number.isFinite(v) || (f.integer && !Number.isInteger(v)) || (f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) return wrong;
        out[f.key] = v;
        break;
      case "yes-no":
        if (typeof v !== "boolean") return wrong;
        out[f.key] = v;
        break;
    }
  }
  return { answers: out };
}

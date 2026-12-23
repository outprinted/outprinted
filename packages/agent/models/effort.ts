/**
 * Model names and catalog lookup backed by `catalog.json` (a snapshot of
 * models.dev updated via `pnpm bump`, keyed `"maker/model"`).
 */
import catalog from "./catalog.json" with { type: "json" };

/** Dollars per million tokens (`cache_write` is the five-minute rate). */
interface Rates {
  input?: number;
  output?: number;
  reasoning?: number;
  cache_read?: number;
  cache_write?: number;
}

const CATALOG = catalog as unknown as Record<string, { name?: string; cost?: Rates; context?: number }>;
const KEYS = Object.keys(CATALOG);

/** Resolve a bare or prefixed model id to its `"maker/model"` catalog key. */
function catalogKey(model: string): string | undefined {
  if (CATALOG[model]) return model;
  const bare = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  return KEYS.find((k) => k.endsWith(`/${bare}`)) ?? KEYS.find((k) => k.endsWith(`/${bare}-preview`));
}

/** Infer maker from the leading word of a model name (e.g. `"gemini"` → `"google"`). */
const MAKER_BY_WORD = (() => {
  const count = new Map<string, Map<string, number>>();
  for (const k of KEYS) {
    const word = k.slice(k.indexOf("/") + 1).match(/^[a-z]+/)?.[0];
    if (!word) continue;
    const makers = count.get(word) ?? new Map<string, number>();
    const maker = k.slice(0, k.indexOf("/"));
    count.set(word, makers.set(maker, (makers.get(maker) ?? 0) + 1));
  }
  return new Map([...count].map(([word, makers]) => [word, [...makers].sort((a, b) => b[1] - a[1])[0][0]]));
})();

const MAKERS = new Set(KEYS.map((k) => k.slice(0, k.indexOf("/"))));

const VARIANTS = ["thinking", "minimal", "low", "medium", "high", "xhigh", "max"];
const VARIANT_ID = new RegExp(`-(${VARIANTS.join("|")})$`, "i");

/** Strip an effort suffix baked into a proxy model id while preserving real model names (e.g. `qwen3-max`). */
function stripVariant(id: string): string {
  if (catalogKey(id) || catalogKey(id.slice(id.indexOf("/") + 1))) return id;
  return id.replace(VARIANT_ID, "");
}

function displayName(model: string): string {
  const slash = model.indexOf("/");
  if (slash >= 0) return MAKERS.has(model.slice(0, slash)) ? model : displayName(model.slice(slash + 1));
  const key = catalogKey(model);
  const maker = key ? key.slice(0, key.indexOf("/")) : MAKER_BY_WORD.get(model.toLowerCase().match(/^[a-z]+/)?.[0] ?? "");
  return maker ? `${maker}/${model}` : model;
}

/** Match a catalog entry by exact display name or unique trailing suffix (`"Opus 5.5"` → `"Claude Opus 5.5"`). */
function namedAs(called: string): string | undefined {
  const exact = KEYS.find((k) => CATALOG[k].name === called);
  if (exact) return exact;
  const ending = KEYS.filter((k) => CATALOG[k].name?.endsWith(` ${called}`));
  return ending.length && ending.every((k) => CATALOG[k].name === CATALOG[ending[0]].name) ? ending[0] : undefined;
}

/** Normalize an ACP coding agent's model id and label against the catalog. */
export function agentModelName(id: string, called: string): { name: string; label: string } {
  const key = catalogKey(stripVariant(id)) ?? namedAs(called);
  return key ? { name: key, label: CATALOG[key].name ?? called } : { name: displayName(id), label: called };
}

function catalogName(modelId: string): string {
  const id = stripVariant(modelId.slice(modelId.indexOf("/") + 1));
  return catalogKey(id) ?? id;
}

/** Published list price for `"provider/model"`, or undefined when unpublished. */
export function listPrice(modelId: string): Rates | undefined {
  return CATALOG[catalogName(modelId)]?.cost;
}

/** Published context window in tokens for `"provider/model"`, or undefined when unknown. */
export function contextWindow(modelId: string): number | undefined {
  const context = CATALOG[catalogName(modelId)]?.context;
  return typeof context === "number" && context > 0 ? context : undefined;
}

/** Short model name without provider, maker, or baked effort suffix. */
export function shortName(modelId: string): string {
  const name = catalogName(modelId);
  return name.slice(name.lastIndexOf("/") + 1);
}

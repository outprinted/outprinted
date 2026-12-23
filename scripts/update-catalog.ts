/**
 * Refreshes `packages/agent/models/catalog.json` from models.dev. Run by `pnpm bump`.
 */
import { writeFileSync } from "node:fs";

type Cost = { input?: number; output?: number; reasoning?: number; cache_read?: number; cache_write?: number };
type Entry = {
  name?: string;
  cost?: Cost;
  limit?: { context?: number; input?: number; output?: number };
};
type Provider = { models: Record<string, Entry> };

/** Media, embedding, rerank, safety-guard, and non-coding models that coding agents never run for chat turns. */
const NON_CHAT = /(?:^|[-_.])(embed|embedding|whisper|tts|audio|realtime|transcribe|moderation|dall-e|imagen|veo|sora|lyria|music|rerank|reranker|ocr|voxtral|image|video|speech|vision-preview|aqa|babbage|davinci|seedance|nano-banana|guard|dolphin|uncensored|bge)(?:$|[-_.0-9])/i;
const COST_KEYS = ["input", "output", "reasoning", "cache_read", "cache_write"] as const;

function pickCost(cost: Entry["cost"]): Cost | undefined {
  if (!cost) return undefined;
  const kept: Cost = {};
  for (const key of COST_KEYS) if (typeof cost[key] === "number") kept[key] = cost[key];
  return Object.keys(kept).length ? kept : undefined;
}

const get = async (url: string) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
};
const [models, api] = (await Promise.all([get("https://models.dev/models.json"), get("https://models.dev/api.json")])) as [Record<string, Entry>, Record<string, Provider>];

const out: Record<string, { name?: string; cost?: Cost; context?: number }> = {};
for (const key of Object.keys(models).sort()) {
  const [maker, id] = [key.slice(0, key.indexOf("/")), key.slice(key.indexOf("/") + 1)];
  if (NON_CHAT.test(id)) continue;
  // The maker's own entry when it lists the model; a reseller's listing of the same model otherwise.
  const resold = Object.values(api).map((p) => p.models[key] ?? p.models[id]);
  const name = models[key].name;
  const listings = [api[maker]?.models[id], ...resold].filter(Boolean) as Entry[];
  const cost = pickCost(listings.find((e) => e.cost?.input !== undefined)?.cost);
  const rawContext = listings.find((e) => e.limit?.context)?.limit?.context;
  const context = typeof rawContext === "number" && rawContext > 0 ? rawContext : undefined;
  out[key] = { ...(name ? { name } : {}), ...(cost ? { cost } : {}), ...(context ? { context } : {}) };
}
const lines = Object.entries(out).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`);
writeFileSync(new URL("../packages/agent/models/catalog.json", import.meta.url), `{\n${lines.join(",\n")}\n}\n`);
console.log(`${Object.keys(out).length} models, ${Object.values(out).filter((m) => m.cost || m.context).length} with a price or context size`);

/**
 * Instant zero-LLM document titling from the person's first request.
 */

const REQUEST_WORDS = 6;
const REQUEST_CHARS = 40;
const DANGLING = new Set(["a", "an", "the", "and", "or", "of", "for", "with", "to", "in", "on", "at", "by", "from", "about", "that", "which", "my", "your", "its", "is", "are"]);

/** Title from the first clause of the person's first request. */
export function titleFromRequest(request: string): string | null {
  const line = request.trim().split("\n")[0].trim();
  if (!line || line.startsWith("(")) return null;
  const clause = line.split(/[:;,.!?()—–]|\s-\s/)[0];
  const asked = clause.replace(/^(please\s+)?((can|could|would|will) you\s+)?(please\s+)?((make|design|build|create|model|draw|print|give)( me| us)?|i (want|need|would like)|i'd like)\s+/i, "");
  const words = asked.replace(/^(a|an|the|some)\s+/i, "").split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (const w of words) {
    if (kept.length === REQUEST_WORDS || [...kept, w].join(" ").length > REQUEST_CHARS) break;
    kept.push(w);
  }
  while (kept.length > 1 && DANGLING.has(kept.at(-1)!.toLowerCase())) kept.pop();
  const name = kept.join(" ").replace(/[^\p{L}\p{N})\]"']+$/u, "");
  return name ? `${name.charAt(0).toUpperCase()}${name.slice(1)}` : null;
}

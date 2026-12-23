import { expect, it } from "vitest";
import { agentModelName, shortName } from "./effort";

it("normalizes coding agent model ids and names against the catalog", () => {
  // Codex's label drops the family; its id matches the catalog.
  expect(agentModelName("gpt-6.1-sol", "6.1 Sol")).toEqual({ name: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol" });
  // Claude Code's alias is matched via its display label suffix.
  expect(agentModelName("opus", "Opus 5.5")).toEqual({ name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5" });
  // Proxy prefixes and baked effort suffixes are stripped when resolving catalog models.
  expect(agentModelName("proxy/gemini-3.8-flash-high", "Gemini 3.8 Flash")).toEqual({ name: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash" });
  // Unknown models infer maker from family prefix and keep the agent's label.
  expect(agentModelName("qwen38-nvfp4-mtp", "Qwen3.8 27B Blackfrost")).toEqual({ name: "alibaba/qwen38-nvfp4-mtp", label: "Qwen3.8 27B Blackfrost" });
  expect(agentModelName("router/anthropic/claude-opus-5", "Claude Opus 5")).toEqual({ name: "anthropic/claude-opus-5", label: "Claude Opus 5" });
  expect(agentModelName("zzz-unknown", "Mystery")).toEqual({ name: "zzz-unknown", label: "Mystery" });
});

it("formats short model names without provider, maker, or baked effort suffix", () => {
  expect(shortName("proxy/gemini-3.8-flash-high")).toBe("gemini-3.8-flash");
  expect(shortName("proxy/claude-opus-4-6-thinking")).toBe("claude-opus-4-6");
  // Models whose real name ends in a variant word keep it.
  expect(shortName("router/qwen3-max")).toBe("qwen3-max");
  expect(shortName("router/moonshotai/kimi-k2-thinking")).toBe("kimi-k2-thinking");
});

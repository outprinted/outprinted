import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { mediaLink, type ToolUIPart } from "@platform/agent/protocol.ts";
import { isQuietToolPart, ToolCard, ToolGroup } from "./ToolCard";

const link = mediaLink("doc-1");

describe("ToolCard rendering", () => {
  it("shows line deltas in the header summary for edit outputs with unified diffs", () => {
    const html = renderToStaticMarkup(
      createElement(ToolCard, {
        name: "edit_file",
        title: "main.py",
        kind: "edit",
        state: "output-available",
        live: false,
        input: { Path: "/ws/main.py", Target: "b = 2", Replacement: "b = 3" },
        output: { diffs: [{ path: "main.py", hunks: [{ before: 1, after: 1, lines: [" a = 1", "-b = 2", "+b = 3"] }] }] },
      }),
    );
    expect(html).toContain("Edited a file");
    expect(html).toContain("main.py · +1 −1");
  });

  it("renders inline picture thumbnails when tool output carries kept pictures", () => {
    const hash = "a".repeat(64);
    const html = renderToStaticMarkup(
      createElement(ToolCard, {
        name: "read_file",
        title: "render.png",
        kind: "read",
        state: "output-available",
        live: false,
        media: link,
        input: { Path: "/tmp/render.png" },
        output: { pictures: [{ hash, mediaType: "image/png" }] },
      }),
    );
    expect(html).toContain("Read a file");
    expect(html).toContain(`/api/session/doc-1/media/${hash}?type=image%2Fpng`);
  });

  it("renders unwrapped domain tool names with their own labels, and a kit search by what it looks for", () => {
    const built = renderToStaticMarkup(
      createElement(ToolCard, {
        name: "build_project",
        state: "output-available",
        live: false,
        input: { document: "doc-1", label: "v1" },
        output: { text: "built version 1 — ok" },
      }),
    );
    expect(built).toContain("Built the project");
    expect(built).toContain("built version 1 — ok");
    expect(built).not.toContain("Ran a command");

    const motion = renderToStaticMarkup(
      createElement(ToolCard, {
        name: "check_motion",
        state: "output-available",
        live: false,
        input: {},
        output: { text: "turn: 24 positions, all clear" },
      }),
    );
    expect(motion).toContain("Checked the motion");

    const kits = renderToStaticMarkup(
      createElement(ToolCard, {
        name: "library_docs",
        state: "output-available",
        live: false,
        input: { kits: true, query: "hinge" },
        output: { text: "hinge-kit" },
      }),
    );
    expect(kits).toContain("Looked for kits");
  });

  it("classifies routine tool calls as quiet while keeping milestones, failures, warnings, pictures, and interrupted calls prominent", () => {
    const base = (over: Partial<ToolUIPart>): ToolUIPart => ({
      type: "dynamic-tool",
      toolCallId: "t1",
      toolName: "library_docs",
      state: "output-available",
      input: { query: "Box" },
      output: { text: "Box(l, w, h)" },
      ...over,
    });
    expect(isQuietToolPart(base({}), false, true)).toBe(true);
    expect(isQuietToolPart(base({ toolName: "read_guide", input: { topic: "motion" } }), false, true)).toBe(true);
    expect(isQuietToolPart(base({ toolName: "check_params", input: {}, output: { text: "Swept 2 params; Nothing to fix." } }), false, true)).toBe(true);
    // Milestones, pictures, failures, warnings, and interrupted calls stay ungrouped.
    expect(isQuietToolPart(base({ toolName: "build_project" }), false, true)).toBe(false);
    expect(isQuietToolPart(base({ output: { text: "failed", ok: false } }), false, true)).toBe(false);
    expect(isQuietToolPart(base({ state: "output-error", errorText: "boom" }), false, true)).toBe(false);
    expect(isQuietToolPart(base({ output: { text: "ok", pictures: [{ hash: "a".repeat(64), mediaType: "image/png" }] } }), false, true)).toBe(false);
    expect(isQuietToolPart(base({ output: { text: "ok", warnings: ["thin wall"] } }), false, true)).toBe(false);
    expect(isQuietToolPart(base({ state: "input-available" }), false, true)).toBe(false);
    expect(isQuietToolPart(base({ state: "input-available" }), true, true)).toBe(true);
  });

  it("folds consecutive routine calls into a compact ToolGroup header", () => {
    const items: ToolUIPart[] = [
      { type: "dynamic-tool", toolCallId: "c1", toolName: "read_guide", state: "output-available", input: { topic: "print" }, output: { text: "..." } },
      { type: "dynamic-tool", toolCallId: "c2", toolName: "library_docs", state: "output-available", input: { query: "Box" }, output: { text: "Box" } },
      { type: "dynamic-tool", toolCallId: "c3", toolName: "library_docs", state: "output-available", input: { query: "Cylinder" }, output: { text: "Cylinder" } },
    ];
    const html = renderToStaticMarkup(createElement(ToolGroup, { items, live: false }));
    expect(html).toContain("3 steps");
    expect(html).toContain("Read the guide, Looked up a library ×2");
  });
});

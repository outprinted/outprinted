import { describe, expect, it } from "vitest";
import { randomUuid } from "./uuid.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomUuid", () => {
  it("returns distinct v4 UUIDs with crypto.randomUUID available", () => {
    const a = randomUuid();
    const b = randomUuid();
    expect(a).toMatch(UUID_V4);
    expect(b).toMatch(UUID_V4);
    expect(a).not.toBe(b);
  });

  it("falls back to crypto.getRandomValues when crypto.randomUUID is unavailable (plain HTTP)", () => {
    const desc = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
    const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(crypto), "randomUUID");
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true, writable: true });
    try {
      const a = randomUuid();
      const b = randomUuid();
      expect(a).toMatch(UUID_V4);
      expect(b).toMatch(UUID_V4);
      expect(a).not.toBe(b);
    } finally {
      if (desc) Object.defineProperty(crypto, "randomUUID", desc);
      else {
        delete (crypto as { randomUUID?: unknown }).randomUUID;
        if (protoDesc) Object.defineProperty(Object.getPrototypeOf(crypto), "randomUUID", protoDesc);
      }
    }
  });
});

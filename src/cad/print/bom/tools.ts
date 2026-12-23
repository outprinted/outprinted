import type { Bought } from "./types";

/**
 * Browser-safe tool inference from declared bought hardware: derives hex keys,
 * metric wrenches, soldering iron tips for heat-set inserts, and prep supplies
 * from fastener specs and names so assembly kits list tools automatically.
 */

export interface ToolNeed {
  id: string;
  name: string;
  category: "hex" | "wrench" | "heat" | "driver" | "prep";
  notes: string;
  parts: string[];
}

/** ISO 4762 socket head cap screw hex-key size in mm. */
const SHCS_HEX: Record<string, string> = {
  "M1.6": "1.5 mm",
  M2: "1.5 mm",
  "M2.5": "2 mm",
  M3: "2.5 mm",
  M4: "3 mm",
  M5: "4 mm",
  M6: "5 mm",
  M8: "6 mm",
  M10: "8 mm",
  M12: "10 mm",
};

/** ISO 7380 button head & ISO 10642 countersunk screw hex-key size in mm. */
const BUTTON_CSK_HEX: Record<string, string> = {
  M2: "1.3 mm",
  "M2.5": "1.5 mm",
  M3: "2 mm",
  M4: "2.5 mm",
  M5: "3 mm",
  M6: "4 mm",
  M8: "5 mm",
  M10: "6 mm",
};

/** ISO 4026 set screw (grub screw) hex-key size in mm. */
const SET_SCREW_HEX: Record<string, string> = {
  M2: "0.9 mm",
  "M2.5": "1.3 mm",
  M3: "1.5 mm",
  M4: "2 mm",
  M5: "2.5 mm",
  M6: "3 mm",
  M8: "4 mm",
  M10: "5 mm",
  M12: "6 mm",
};

/** ISO 4014 / ISO 4032 hex bolt and hex nut wrench size across flats in mm. */
const HEX_WRENCH: Record<string, string> = {
  M2: "4 mm",
  "M2.5": "5 mm",
  M3: "5.5 mm",
  M4: "7 mm",
  M5: "8 mm",
  M6: "10 mm",
  M8: "13 mm",
  M10: "16 mm",
  M12: "18 mm",
};

/** Extract metric thread base size ("M3", "M4", "M2.5") from specs or part name. */
function metricSizeOf(part: Bought): string | undefined {
  const fromSpec = part.specs?.thread;
  if (typeof fromSpec === "string") {
    const m = /\b(m\d+(?:\.\d+)?)\b/i.exec(fromSpec);
    if (m) return m[1]!.toUpperCase();
  }
  const m = /\b(m\d+(?:\.\d+)?)(?:[x×-]|(?:\s|$))/i.exec(part.name);
  return m ? m[1]!.toUpperCase() : undefined;
}

/** Infer assembly tools required to install the declared bought parts, deduplicated by tool. */
export function inferTools(bought: readonly Bought[]): ToolNeed[] {
  const map = new Map<string, { id: string; name: string; category: ToolNeed["category"]; parts: Map<string, number> }>();
  const add = (id: string, name: string, category: ToolNeed["category"], partName: string, count: number) => {
    let entry = map.get(id);
    if (!entry) {
      entry = { id, name, category, parts: new Map() };
      map.set(id, entry);
    }
    entry.parts.set(partName, (entry.parts.get(partName) ?? 0) + count);
  };

  for (const b of bought) {
    const n = b.name.toLowerCase();
    const kind = typeof b.specs?.kind === "string" ? b.specs.kind.toLowerCase() : "";
    const size = metricSizeOf(b);

    if (/\bheat[- ]?set|threaded insert/.test(n) || kind.includes("heat-set")) {
      add("soldering-iron", "Soldering iron & insert tip", "heat", b.name, b.count);
      continue;
    }

    if (size) {
      const isButtonOrCsk = /\b(?:bhcs|fhcs|button[- ]?head|countersunk|flat[- ]?head|iso\s*7380|iso\s*10642)\b/.test(n) || kind === "bhcs" || kind === "fhcs";
      const isShcs = /\b(?:shcs|socket[- ]?head|cap screw|iso\s*4762|din\s*912)\b/.test(n) || kind === "shcs";
      const isSet = /\b(?:set screw|grub screw|iso\s*4026)\b/.test(n) || kind === "set screw";
      const isHex = /\b(?:hex bolt|hex head|hex nut|flange nut|locknut|iso\s*4014|iso\s*4032)\b/.test(n) || kind === "hex bolt" || kind === "hex nut" || kind === "flange nut";

      if (isSet) {
        const key = SET_SCREW_HEX[size];
        if (key) add(`hex-${key}`, `${key} hex key`, "hex", b.name, b.count);
      } else if (isButtonOrCsk) {
        const key = BUTTON_CSK_HEX[size];
        if (key) add(`hex-${key}`, `${key} hex key`, "hex", b.name, b.count);
      } else if (isShcs || /\bscrew\b/.test(n)) {
        const key = SHCS_HEX[size];
        if (key) add(`hex-${key}`, `${key} hex key`, "hex", b.name, b.count);
      } else if (isHex) {
        const wrench = HEX_WRENCH[size];
        if (wrench) add(`wrench-${wrench}`, `${wrench} wrench`, "wrench", b.name, b.count);
      }
    }

    if (/\b(?:phillips|cross[- ]?head)\b/.test(n)) {
      add("phillips", "Phillips screwdriver", "driver", b.name, b.count);
    }
    if (/\b(?:self[- ]?adhesive|adhesive|rubber f(?:oot|eet)|foam pad)\b/.test(n)) {
      add("alcohol-wipe", "Isopropyl alcohol wipe", "prep", b.name, b.count);
    }
  }

  return [...map.values()].map((t) => {
    const parts = [...t.parts.keys()];
    const notes = [...t.parts.entries()].map(([name, qty]) => `×${qty} ${name}`).join(" · ");
    return { id: t.id, name: t.name, category: t.category, notes, parts };
  });
}

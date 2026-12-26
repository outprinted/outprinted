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

/** What is said of a screw's head by its name, its specs or its standard, and the driver that turns it, the first that is met: a countersunk screw is one thing by ISO 7046 and another by ISO 10642. */
const DRIVES: ReadonlyArray<{ met: RegExp; driver?: string; category?: ToolNeed["category"] }> = [
  { met: /\btorx\b|\btx ?\d+\b|\bhexalobular\b|\bsix[- ]?lobe|\biso ?1457\d\b|\biso ?1458\d\b/, driver: "Torx driver" },
  { met: /\bpozi(?:driv)?\b|\bpz ?\d\b/, driver: "Pozidriv screwdriver" },
  { met: /\bphillips\b|\bcross[- ]?(?:head|recess)|\bph ?\d\b|\biso ?70(?:4[5-9]|50)\b|\bdin ?(?:96[56]|798[1235])\b/, driver: "Phillips screwdriver" },
  { met: /\bslotted\b|\biso ?(?:1207|1580|2009|2010)\b|\bdin ?(?:8[45]|96[34])\b/, driver: "Flat-blade screwdriver" },
  { met: /\bhex(?:agon)?[- ]?(?:bolt|head)\b|\biso ?40(?:1[4-8])\b|\bdin ?93[13]\b/, category: "wrench" },
  { met: /\bhex(?:agon)?[- ]?(?:socket|drive|recess)|\bhex(?:agon)?\b(?! ?nut).*\bscrew|\bscrew.*\bhex(?:agon)?\b(?! ?nut)|\ballen\b|\bsocket[- ]?head|\bcap screw|\bshcs\b|\bbhcs\b|\bfhcs\b|\bbutton[- ]?head|\bset screw|\bgrub screw|\biso ?(?:4762|7380|10642|402[6-9])\b|\bdin ?(?:912|7991|91[3-6])\b/, category: "hex" },
];

/** Called a screw, and driven by no tool. */
const BY_HAND = /\b(?:thumb|lead|ball|wing|knurled)[- ]?screw|\bscrew[- ]?(?:terminal|cap|eye|hook)/;

/** The driver of a screw nothing is said of but that it is one: whichever fits. */
export const ANY_DRIVER = "driver";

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
    const said = [n, kind, b.specs?.drive, b.specs?.standard].filter(Boolean).join(" ").toLowerCase().replace(/_/g, " ");
    const size = metricSizeOf(b);

    if (/\bheat[- ]?set|threaded insert/.test(n) || kind.includes("heat-set")) {
      add("soldering-iron", "Soldering iron & insert tip", "heat", b.name, b.count);
      continue;
    }

    const drive = BY_HAND.test(said) ? undefined : DRIVES.find((d) => d.met.test(said));
    if (!drive && !BY_HAND.test(said) && /\bscrews?\b|\bbolts?\b/.test(said)) add(ANY_DRIVER, "Screwdriver or hex key", "driver", b.name, b.count);
    if (drive?.driver) add(drive.driver.split(" ")[0]!.toLowerCase(), drive.driver, "driver", b.name, b.count);
    if (drive?.category === "hex") {
      const sizes =
        /\b(?:set|grub) screw|\biso ?402[6-9]\b|\bdin ?91[3-6]\b/.test(said) ? SET_SCREW_HEX
        : /\b(?:bhcs|fhcs|button[- ]?head|countersunk|flat[- ]?head)|\biso ?(?:7380|10642)\b|\bdin ?7991\b/.test(said) ? BUTTON_CSK_HEX
        : /\bshcs\b|\bsocket[- ]?head|\bcap screw|\biso ?4762\b|\bdin ?912\b/.test(said) ? SHCS_HEX
        : {};
      const key = size && sizes[size];
      add(key ? `hex-${key}` : "hex", key ? `${key} hex key` : "Hex key", "hex", b.name, b.count);
    }
    if (drive?.category === "wrench" || /\b(?:hex nut|flange nut|locknut|iso ?4032)\b/.test(said)) {
      const across = size && HEX_WRENCH[size];
      add(across ? `wrench-${across}` : "wrench", across ? `${across} wrench` : "Wrench", "wrench", b.name, b.count);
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

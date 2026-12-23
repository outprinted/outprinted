import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, resolve as fsResolve } from "node:path";
import type { KicadBoard } from "./kicad";

/**
 * A KiCad board's components' 3D STEP models, found among the project's files
 * or in the KiCad libraries on this machine (its environment, its
 * kicad_common.json and where KiCad installs them), only inside those
 * folders, and copied into the project within a budget, each once.
 */

export interface PlacedKicadModel {
  relPath: string;
  offset: readonly [number, number, number];
  rotate: readonly [number, number, number];
  scale: readonly [number, number, number];
}

export interface ResolvedKicadModels {
  componentModels: Map<number, PlacedKicadModel[]>;
  copiedFiles: Map<string, Uint8Array>;
  stepCount: number;
  courtyardCount: number;
  missingModels: string[];
  skippedByBudget: number;
}

const MAX_HOST_STEP_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_COPY_BYTES = 32 * 1024 * 1024;

const KICAD_MODEL_VARS = [
  "KICAD9_3DMODEL_DIR",
  "KICAD8_3DMODEL_DIR",
  "KICAD7_3DMODEL_DIR",
  "KICAD6_3DMODEL_DIR",
  "KICAD_3DMODEL_DIR",
  "KISYS3DMOD",
  "KICAD9_3RD_PARTY",
  "KICAD8_3RD_PARTY",
];

function isStepBytes(bytes: Uint8Array): boolean {
  const head = new TextDecoder("ascii", { fatal: false }).decode(bytes.subarray(0, 256));
  return head.includes("ISO-10303-21");
}

function stepExtensions(rawPath: string): string[] {
  const normalized = rawPath.replace(/\\/g, "/");
  const m = /\.([^./]+)$/.exec(normalized);
  const ext = m?.[1]?.toLowerCase() ?? "";
  const stem = m ? normalized.slice(0, -m[0].length) : normalized;
  if (ext === "wrl") return [`${stem}.step`, `${stem}.stp`, `${stem}.STEP`, `${stem}.STP`];
  if (ext === "step" || ext === "stp") return [normalized, `${stem}.step`, `${stem}.stp`, `${stem}.STEP`, `${stem}.STP`];
  return [];
}

function stripModelPrefix(path: string, pcbDir: string): { kind: "project" | "lib" | "abs"; rel: string; shapeSuffix?: string } {
  const clean = path.replace(/\\/g, "/");
  for (const v of KICAD_MODEL_VARS) {
    const prefix = `\${${v}}/`;
    if (clean.startsWith(prefix)) return { kind: "lib", rel: clean.slice(prefix.length) };
  }
  if (clean.startsWith("${KIPRJMOD}/")) {
    const sub = clean.slice("${KIPRJMOD}/".length);
    return { kind: "project", rel: pcbDir === "." ? sub : posix.normalize(`${pcbDir}/${sub}`) };
  }
  // Handle arbitrary ${VAR}/path from KiCad libraries or 3rd-party packs.
  const anyVar = /^\$\{[^}]+\}\/(.+)$/.exec(clean);
  if (anyVar) {
    const rel = anyVar[1]!;
    const idx3d = rel.indexOf(".3dshapes/");
    return { kind: "lib", rel, ...(idx3d >= 0 ? { shapeSuffix: rel.slice(rel.lastIndexOf("/", idx3d) + 1) } : {}) };
  }
  if (/^[A-Za-z]:\//.test(clean) || clean.startsWith("/")) {
    const m3d = /\/3dmodels\/(.+)$/i.exec(clean);
    if (m3d) return { kind: "abs", rel: m3d[1]! };
    const idx3d = clean.indexOf(".3dshapes/");
    return { kind: "abs", rel: idx3d >= 0 ? clean.slice(clean.lastIndexOf("/", idx3d) + 1) : posix.basename(clean) };
  }
  return { kind: "project", rel: pcbDir === "." ? posix.normalize(clean) : posix.normalize(`${pcbDir}/${clean}`) };
}

function readKicadCommonDirs(env: Record<string, string | undefined>, home: string): { dirs: string[]; vars: Record<string, string> } {
  const dirs: string[] = [];
  const vars: Record<string, string> = {};
  const bases = [
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "kicad")] : [join(home, ".config", "kicad")]),
    join(home, "Library", "Preferences", "kicad"),
    ...(env.APPDATA ? [join(env.APPDATA, "kicad")] : []),
  ];
  for (const base of bases) {
    for (const ver of ["9.0", "8.0", "7.0", "6.0"]) {
      const cfg = join(base, ver, "kicad_common.json");
      if (!existsSync(cfg)) continue;
      try {
        const parsed = JSON.parse(readFileSync(cfg, "utf8")) as { environment?: { vars?: Record<string, unknown> } };
        const ev = parsed?.environment?.vars;
        if (!ev || typeof ev !== "object") continue;
        for (const [k, v] of Object.entries(ev)) {
          if (typeof v !== "string" || !v || v === "/") continue;
          vars[k] = v;
          try {
            if (statSync(v).isDirectory()) dirs.push(v);
          } catch {
            // Non-directory path var.
          }
        }
      } catch {
        // Ignore malformed local KiCad config.
      }
    }
  }
  return { dirs, vars };
}

function discoverKicadLibraryDirs(opts: { libraryDirs?: readonly string[]; env?: Record<string, string | undefined> }): { dirs: string[]; vars: Record<string, string> } {
  const env = opts.env ?? process.env;
  const home = homedir();
  const candidates: string[] = [...(opts.libraryDirs ?? [])];
  const vars: Record<string, string> = {};

  for (const v of KICAD_MODEL_VARS) {
    const val = env[v];
    if (val) {
      vars[v] = val;
      candidates.push(val);
    }
  }
  const common = readKicadCommonDirs(env, home);
  Object.assign(vars, common.vars);
  candidates.push(...common.dirs);

  const staticPaths = [
    "/usr/share/kicad/3dmodels",
    "/usr/local/share/kicad/3dmodels",
    "/var/lib/flatpak/app/org.kicad.KiCad/current/active/files/share/kicad/3dmodels",
    join(home, ".local", "share", "flatpak", "app", "org.kicad.KiCad", "current", "active", "files", "share", "kicad", "3dmodels"),
    "/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels",
    ...(env.ProgramFiles ? [join(env.ProgramFiles, "KiCad", "9.0", "share", "kicad", "3dmodels"), join(env.ProgramFiles, "KiCad", "8.0", "share", "kicad", "3dmodels"), join(env.ProgramFiles, "KiCad", "7.0", "share", "kicad", "3dmodels")] : []),
    ...["9.0", "8.0", "7.0", "6.0"].flatMap((ver) => [
      join(home, ".local", "share", "kicad", ver, "3dmodels"),
      join(home, ".local", "share", "kicad", ver, "3rdparty"),
      join(home, "Documents", "KiCad", ver, "3dmodels"),
      join(home, "Documents", "KiCad", ver, "3rdparty"),
    ]),
  ];
  candidates.push(...staticPaths);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    try {
      const real = realpathSync(dir);
      if (!seen.has(real) && statSync(real).isDirectory()) {
        seen.add(real);
        unique.push(real);
      }
    } catch {
      // Directory missing or unreadable.
    }
  }
  return { dirs: unique, vars };
}

function safeReadHostStep(candidate: string, allowedRoots: readonly string[]): Uint8Array | undefined {
  let real: string;
  try {
    real = realpathSync(candidate);
    const st = statSync(real);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_HOST_STEP_BYTES) return undefined;
  } catch {
    return undefined;
  }
  const inside = allowedRoots.some((root) => {
    const rel = relative(root, real);
    return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
  });
  if (!inside) return undefined;
  try {
    const head = new Uint8Array(256);
    const fd = openSync(real, "r");
    try {
      const n = readSync(fd, head, 0, 256, 0);
      if (!isStepBytes(head.subarray(0, n))) return undefined;
    } finally {
      closeSync(fd);
    }
    return new Uint8Array(readFileSync(real));
  } catch {
    return undefined;
  }
}

/** Resolve Tier 2 STEP 3D component models from project files or host KiCad 3D libraries. */
export function resolveKicadModels(
  board: KicadBoard,
  opts: {
    pcbPath: string;
    moduleName: string;
    projectFiles: ReadonlyMap<string, Uint8Array>;
    maxCopyBytes?: number;
    libraryDirs?: readonly string[];
    env?: Record<string, string | undefined>;
    skipHost?: boolean;
  },
): ResolvedKicadModels {
  const pcbDir = posix.dirname(opts.pcbPath);
  const relBase = pcbDir === "." ? "." : pcbDir;
  const maxCopyBytes = opts.maxCopyBytes ?? DEFAULT_MAX_COPY_BYTES;
  const genPrefix = pcbDir === "." ? `${opts.moduleName}/` : `${pcbDir}/${opts.moduleName}/`;
  // Skip previously generated copied STEP models under <moduleName>/ so re-imports never shadow fresh sources.
  const stepProjectPaths = [...opts.projectFiles.keys()].filter((p) => !p.startsWith(genPrefix) && /\.(?:step|stp)$/i.test(p));
  const exactLower = new Map<string, string>();
  const byParentBase = new Map<string, string[]>();
  const byBase = new Map<string, string[]>();
  for (const p of stepProjectPaths) {
    exactLower.set(p.toLowerCase(), p);
    const base = posix.basename(p).toLowerCase();
    const parent = posix.basename(posix.dirname(p)).toLowerCase();
    const key = parent && parent !== "." ? `${parent}/${base}` : base;
    byParentBase.set(key, [...(byParentBase.get(key) ?? []), p]);
    byBase.set(base, [...(byBase.get(base) ?? []), p]);
  }

  const host = opts.skipHost ? { dirs: [], vars: {} } : discoverKicadLibraryDirs({ libraryDirs: opts.libraryDirs, env: opts.env });
  const copiedFiles = new Map<string, Uint8Array>();
  const copiedByHash = new Map<string, string>();
  const usedNames = new Set<string>();
  let copiedBytes = 0;
  let skippedByBudget = 0;

  const findInProject = (rawPath: string): string | undefined => {
    const parsed = stripModelPrefix(rawPath, pcbDir);
    for (const candidateRaw of stepExtensions(parsed.rel)) {
      const norm = posix.normalize(candidateRaw.replace(/^\.\//, ""));
      if (opts.projectFiles.has(norm)) return norm;
      const hit = exactLower.get(norm.toLowerCase());
      if (hit) return hit;
      const underPcb = pcbDir === "." ? norm : posix.normalize(`${pcbDir}/${norm}`);
      const underHit = exactLower.get(underPcb.toLowerCase());
      if (underHit) return underHit;
    }
    for (const candidateRaw of stepExtensions(rawPath)) {
      const base = posix.basename(candidateRaw).toLowerCase();
      const parent = posix.basename(posix.dirname(candidateRaw)).toLowerCase();
      const pbHits = parent && parent !== "." ? byParentBase.get(`${parent}/${base}`) : undefined;
      if (pbHits?.length) return pbHits[0];
    }
    for (const candidateRaw of stepExtensions(rawPath)) {
      const base = posix.basename(candidateRaw).toLowerCase();
      const bHits = byBase.get(base);
      if (bHits?.length === 1) return bHits[0];
    }
    return undefined;
  };

  const hostCache = new Map<string, { bytes: Uint8Array; name: string } | null>();
  const findOnHost = (rawPath: string): { bytes: Uint8Array; name: string } | undefined => {
    if (!host.dirs.length) return undefined;
    const clean = rawPath.replace(/\\/g, "/");
    const cached = hostCache.get(clean);
    if (cached !== undefined) return cached ?? undefined;
    const parsed = stripModelPrefix(rawPath, pcbDir);
    const varMatch = /^\$\{([^}]+)\}\/(.+)$/.exec(clean);
    const candidates: string[] = [];

    if (varMatch && host.vars[varMatch[1]!]) {
      for (const extPath of stepExtensions(varMatch[2]!)) candidates.push(fsResolve(host.vars[varMatch[1]!]!, extPath));
    }
    const bareRel = parsed.kind === "project" ? clean.replace(/^\.\//, "") : undefined;
    const bareIdx3d = bareRel ? bareRel.indexOf(".3dshapes/") : -1;
    const bareShapeSuffix = bareRel && bareIdx3d >= 0 ? bareRel.slice(bareRel.lastIndexOf("/", bareIdx3d) + 1) : undefined;
    for (const dir of host.dirs) {
      for (const extPath of stepExtensions(parsed.rel)) candidates.push(fsResolve(dir, extPath));
      if (bareRel && bareRel !== parsed.rel) {
        for (const extPath of stepExtensions(bareRel)) candidates.push(fsResolve(dir, extPath));
      }
      if (parsed.shapeSuffix) {
        for (const extPath of stepExtensions(parsed.shapeSuffix)) candidates.push(fsResolve(dir, extPath));
      } else if (bareShapeSuffix) {
        for (const extPath of stepExtensions(bareShapeSuffix)) candidates.push(fsResolve(dir, extPath));
      }
    }
    for (const c of candidates) {
      const bytes = safeReadHostStep(c, host.dirs);
      if (bytes) {
        const hit = { bytes, name: posix.basename(c.replace(/\\/g, "/")) };
        hostCache.set(clean, hit);
        return hit;
      }
    }
    hostCache.set(clean, null);
    return undefined;
  };

  // Prioritize largest footprints so connectors, switches, and modules claim budget first.
  const order = board.components.map((c, idx) => ({ idx, area: c.width * c.depth })).sort((a, b) => b.area - a.area);
  const componentModels = new Map<number, PlacedKicadModel[]>();
  const missingSet = new Set<string>();
  let stepCount = 0;
  let courtyardCount = 0;

  for (const { idx } of order) {
    const comp = board.components[idx]!;
    if (!comp.models.length) {
      courtyardCount++;
      continue;
    }
    const placed: PlacedKicadModel[] = [];
    let resolvedAny = false;

    for (const m of comp.models) {
      const projHit = findInProject(m.path);
      if (projHit) {
        const bytes = opts.projectFiles.get(projHit);
        if (bytes && isStepBytes(bytes)) {
          placed.push({ relPath: posix.relative(relBase, projHit), offset: m.offset, rotate: m.rotate, scale: m.scale });
          resolvedAny = true;
          continue;
        }
      }
      const hostHit = findOnHost(m.path);
      if (hostHit) {
        const digest = createHash("sha256").update(hostHit.bytes).digest("hex");
        let dest = copiedByHash.get(digest);
        if (!dest) {
          if (copiedBytes + hostHit.bytes.length > maxCopyBytes) {
            skippedByBudget++;
            continue;
          }
          const safe = hostHit.name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "model.step";
          const stem = safe.replace(/\.(?:step|stp)$/i, "");
          const shortHash = digest.slice(0, 8);
          let finalName = `${stem}_${shortHash}.step`;
          let n = 2;
          while (usedNames.has(finalName.toLowerCase())) {
            finalName = `${stem}_${shortHash}_${n++}.step`;
          }
          usedNames.add(finalName.toLowerCase());
          dest = pcbDir === "." ? `${opts.moduleName}/${finalName}` : `${pcbDir}/${opts.moduleName}/${finalName}`;
          copiedByHash.set(digest, dest);
          copiedFiles.set(dest, hostHit.bytes);
          copiedBytes += hostHit.bytes.length;
        }
        placed.push({ relPath: posix.relative(relBase, dest), offset: m.offset, rotate: m.rotate, scale: m.scale });
        resolvedAny = true;
        continue;
      }
      missingSet.add(m.path);
    }

    if (resolvedAny) {
      componentModels.set(idx, placed);
      stepCount++;
    } else {
      courtyardCount++;
    }
  }

  return { componentModels, copiedFiles, stepCount, courtyardCount, missingModels: [...missingSet], skippedByBudget };
}

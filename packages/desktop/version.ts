const NUMERIC_ID = /^\d+$/;

function parseSemver(version: string): { readonly core: number[]; readonly pre: string[] } {
  const withoutBuild = version.trim().split("+")[0] ?? "";
  const dash = withoutBuild.indexOf("-");
  const coreRaw = (dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild).replace(/^v/i, "");
  const preRaw = dash >= 0 ? withoutBuild.slice(dash + 1) : "";
  const core = coreRaw.split(".").map((part) => (NUMERIC_ID.test(part) ? Number(part) : 0));
  const pre = preRaw ? preRaw.split(".") : [];
  return { core, pre };
}

/** SemVer 2.0.0 precedence comparison: positive if `a > b`, negative if `a < b`, 0 if equal. */
export function compareVersions(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  const coreLen = Math.max(va.core.length, vb.core.length, 3);
  for (let i = 0; i < coreLen; i++) {
    const diff = (va.core[i] ?? 0) - (vb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (va.pre.length === 0 && vb.pre.length === 0) return 0;
  if (va.pre.length === 0) return 1;
  if (vb.pre.length === 0) return -1;
  const minPre = Math.min(va.pre.length, vb.pre.length);
  for (let i = 0; i < minPre; i++) {
    const x = va.pre[i]!;
    const y = vb.pre[i]!;
    if (x === y) continue;
    const xNum = NUMERIC_ID.test(x);
    const yNum = NUMERIC_ID.test(y);
    if (xNum && yNum) return Number(x) - Number(y);
    if (xNum) return -1;
    if (yNum) return 1;
    return x < y ? -1 : 1;
  }
  return va.pre.length - vb.pre.length;
}

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Notice, withTexts } from "@platform/desktop/notices.ts";
import { brandOf } from "@platform/shared/brand.ts";
import { distInfoPackages } from "./notices.ts";
import { desktopVersion } from "./pins.ts";

/**
 * Third-party software notices for the optional FEA site-packages layer
 * (`installs/fea/site-packages`, sharing CPython and NumPy with `deps`): kept
 * apart from `notices.ts` so FEA notice updates do not invalidate core `deps`
 * layer hashes.
 */

const APP = join(import.meta.dirname, "..");
const defaultRepo = (): string | undefined => brandOf(APP).brand.repo;
const pin = (file: string, pattern: RegExp) => pattern.exec(readFileSync(file, "utf8"))?.[1] ?? "";

function releaseUrls(root: string, repo: string | undefined): { tag: string; download: string } | undefined {
  if (!repo) return undefined;
  const tag = `v${desktopVersion(root).replace(/^v/, "")}`;
  return { tag: `${repo}/releases/tag/${tag}`, download: `${repo}/releases/download/${tag}` };
}

/**
 * Notices for Netgen, NGSolve, Open CASCADE Technology (`netgen-occt`, sharing
 * the same OCCT 8.0.1 version and source archive as `build123d`), SuiteSparse
 * UMFPACK & CHOLMOD and METIS (compiled into the NGSolve/Netgen wheels), every
 * installed wheel's `.dist-info`, and bundled GCC runtime libraries
 * (`libgfortran`, `libquadmath`).
 */
export function feaNotices(root: string, installs: string, repo = defaultRepo()): Notice[] {
  const lockFile = join(root, "build123d", "fea", "requirements.lock");
  const sourcesPin = join(root, "build123d", "fea", "sources.pin");
  const netgen = pin(lockFile, /^netgen-mesher==([^\s\\]+)/m);
  const ngsolve = pin(lockFile, /^ngsolve==([^\s\\]+)/m);
  const occt = pin(lockFile, /^netgen-occt==(\d+\.\d+\.\d+)/m);
  const netgenCommit = pin(sourcesPin, /^netgen \S+\/([0-9a-f]{40})\.tar\.gz /m);
  const ngsolveCommit = pin(sourcesPin, /^ngsolve \S+\/([0-9a-f]{40})\.tar\.gz /m);
  const ssCommit = pin(sourcesPin, /^suitesparse \S+\/([0-9a-f]{40})\.tar\.gz /m);
  const ssShort = ssCommit.slice(0, 12);
  const rel = releaseUrls(root, repo);
  const lgplAsks = (pkg: string, upstream: string) =>
    `LGPL-2.1: whoever is given its libraries is offered their source, the exact version shipped (section 4). They are shipped as shared libraries inside ${pkg}, which a person may replace with a version of theirs built from that source (section 6), and this license lets a person take the app apart as far as debugging such a change needs.${rel ? ` Release: ${rel.tag}.` : ""} Upstream: ${upstream}.`;
  const netgenUpstream = `https://github.com/NGSolve/netgen/tree/${netgenCommit || `v${netgen}`}`;
  const ngsolveUpstream = `https://github.com/NGSolve/ngsolve/tree/${ngsolveCommit || `v${ngsolve}`}`;
  const occtUpstream = `https://github.com/Open-Cascade-SAS/OCCT/tree/V${occt.replaceAll(".", "_")}`;
  const ssUpstream = ssCommit ? `https://github.com/jlblancoc/suitesparse-metis-for-windows/tree/${ssCommit}` : "https://github.com/jlblancoc/suitesparse-metis-for-windows";
  const ssSource = rel && ssShort ? `${rel.download}/suitesparse-${ssShort}.tar.gz` : ssUpstream;
  const gplAsks = (what: string) =>
    `GPL-2.0: whoever is given ${what} is offered its corresponding source, the exact version shipped.${rel && ssShort ? ` Mirrored at ${rel.download}/suitesparse-${ssShort}.tar.gz (release ${rel.tag}).` : ""} Upstream: ${ssUpstream}.`;

  const out: Notice[] = [
    {
      name: "Netgen",
      version: netgen,
      license: "LGPL-2.1-only",
      part: "the optional FEA packages (carried by netgen-mesher)",
      source: rel ? `${rel.download}/netgen-${netgen}.tar.gz` : netgenUpstream,
      asks: lgplAsks("netgen-mesher", netgenUpstream),
      texts: [],
    },
    {
      name: "NGSolve",
      version: ngsolve,
      license: "LGPL-2.1-only",
      part: "the optional FEA packages (carried by ngsolve)",
      source: rel ? `${rel.download}/ngsolve-${ngsolve}.tar.gz` : ngsolveUpstream,
      asks: lgplAsks("ngsolve", ngsolveUpstream),
      texts: [],
    },
    {
      name: "Open CASCADE Technology",
      version: occt,
      license: "LGPL-2.1-only WITH OCCT-exception-1.0",
      part: "the optional FEA packages (carried by netgen-occt)",
      source: rel ? `${rel.download}/occt-${occt}.tar.gz` : occtUpstream,
      asks: lgplAsks("netgen-occt", occtUpstream),
      texts: [],
    },
    {
      name: "UMFPACK (SuiteSparse)",
      version: ssShort,
      license: "GPL-2.0-or-later",
      part: "the optional FEA packages (compiled into ngsolve's libngla)",
      source: ssSource,
      asks: gplAsks("UMFPACK (compiled into the NGSolve wheel)"),
      texts: [],
    },
    {
      name: "CHOLMOD (SuiteSparse)",
      version: ssShort,
      license: "LGPL-2.1-or-later AND GPL-2.0-or-later",
      part: "the optional FEA packages (compiled into ngsolve's libngla)",
      source: ssSource,
      asks: gplAsks("CHOLMOD (compiled into the NGSolve wheel)"),
      texts: [],
    },
    {
      name: "METIS",
      version: "5.1.0-p12",
      license: "Apache-2.0",
      part: "the optional FEA packages (compiled into netgen's libnglib)",
      source: "https://bitbucket.org/petsc/pkg-metis",
      texts: [],
    },
  ];
  const sitePackages = join(installs, "fea", "site-packages");
  if (!existsSync(sitePackages)) return withTexts(out);
  const extra: Notice[] = [];
  const blasDir = join(sitePackages, "ngsolve_openblas");
  if (existsSync(blasDir)) {
    const blasFiles = readdirSync(blasDir);
    if (blasFiles.some((f) => /^libgfortran/i.test(f))) {
      extra.push({
        name: "libgfortran (GCC Fortran Runtime)",
        version: "",
        license: "GPL-3.0-only WITH GCC-exception-3.1",
        part: "the optional FEA packages (bundled shared library in ngsolve-openblas)",
        source: "https://gcc.gnu.org/",
        texts: [],
      });
    }
    if (blasFiles.some((f) => /^libquadmath/i.test(f))) {
      extra.push({
        name: "libquadmath (GCC Quad-Precision Math Library)",
        version: "",
        license: "LGPL-2.1-or-later",
        part: "the optional FEA packages (bundled shared library in ngsolve-openblas)",
        source: "https://gcc.gnu.org/",
        asks: "LGPL-2.1: shipped as an unmodified dynamic shared library inside ngsolve_openblas/, replaceable by the user; upstream GCC source at https://gcc.gnu.org/.",
        texts: [],
      });
    }
  }
  return withTexts([...out, ...distInfoPackages(sitePackages, "the optional FEA Python packages"), ...extra]);
}

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type Notice, readText, withTexts } from "@platform/desktop/notices.ts";
import { pinnedVersion } from "@platform/desktop/pins.ts";
import { brandOf } from "@platform/shared/brand.ts";
import { distInfoPackages } from "./notices.ts";
import { desktopVersion } from "./pins.ts";

/**
 * Third-party software notices for the optional isolated FEA runtime layer
 * (`installs/fea`): kept apart from `notices.ts` so FEA notice updates do not
 * invalidate core `deps` layer hashes.
 */

const APP = join(import.meta.dirname, "..");
const defaultRepo = (): string | undefined => brandOf(APP).brand.repo;
const pin = (file: string, pattern: RegExp) => pattern.exec(readFileSync(file, "utf8"))?.[1] ?? "";
const texts = (...files: Array<string | [string, string]>): Notice["texts"] =>
  files.flatMap((f) => {
    const [path, file] = typeof f === "string" ? [f, basename(f)] : f;
    return existsSync(path) ? [{ file, text: readText(path) }] : [];
  });

function releaseUrls(root: string, repo: string | undefined): { tag: string; download: string } | undefined {
  if (!repo) return undefined;
  const tag = `v${desktopVersion(root).replace(/^v/, "")}`;
  return { tag: `${repo}/releases/tag/${tag}`, download: `${repo}/releases/download/${tag}` };
}

/**
 * Notices for CPython, Netgen, NGSolve, Open CASCADE Technology (`netgen-occt`),
 * SuiteSparse UMFPACK & CHOLMOD and METIS (compiled into the NGSolve/Netgen wheels),
 * every installed wheel's `.dist-info`, and bundled GCC runtime libraries (`libgfortran`, `libquadmath`).
 */
export function feaNotices(root: string, installs: string, system: "linux-x64" | "darwin-arm64" | "win32-x64", repo = defaultRepo()): Notice[] {
  const pyVersion = pinnedVersion(join(root, "build123d", "python.pin"));
  const pyMajorMinor = pyVersion.split(".").slice(0, 2).join(".");
  const lockFile = join(root, "build123d", "fea", "requirements.lock");
  const sourcesPin = join(root, "build123d", "fea", "sources.pin");
  const netgen = pin(lockFile, /^netgen-mesher==(\d+\.\d+\.\d+)/m);
  const ngsolve = pin(lockFile, /^ngsolve==(\d+\.\d+\.\d+)/m);
  const occt = pin(lockFile, /^netgen-occt==(\d+\.\d+\.\d+)/m);
  const ssCommit = pin(sourcesPin, /^suitesparse \S+\/([0-9a-f]{40})\.tar\.gz /m);
  const ssShort = ssCommit.slice(0, 12);
  const rel = releaseUrls(root, repo);
  const cpythonLic =
    system === "win32-x64"
      ? join(installs, "fea", "python", "Lib", "LICENSE.txt")
      : join(installs, "fea", "python", "lib", `python${pyMajorMinor}`, "LICENSE.txt");
  const lgplAsks = (pkg: string, upstream: string) =>
    `LGPL-2.1: whoever is given its libraries is offered their source, the exact version shipped (section 4). They are shipped as shared libraries inside ${pkg}, which a person may replace with a version of theirs built from that source (section 6), and this license lets a person take the app apart as far as debugging such a change needs.${rel ? ` Release: ${rel.tag}.` : ""} Upstream: ${upstream}.`;
  const netgenUpstream = `https://github.com/NGSolve/netgen/tree/v${netgen}`;
  const ngsolveUpstream = `https://github.com/NGSolve/ngsolve/tree/v${ngsolve}`;
  const occtUpstream = `https://github.com/Open-Cascade-SAS/OCCT/tree/V${occt.replaceAll(".", "_")}`;
  const ssUpstream = ssCommit ? `https://github.com/jlblancoc/suitesparse-metis-for-windows/tree/${ssCommit}` : "https://github.com/jlblancoc/suitesparse-metis-for-windows";
  const ssSource = rel && ssShort ? `${rel.download}/suitesparse-${ssShort}.tar.gz` : ssUpstream;
  const gplAsks = (what: string) =>
    `GPL-2.0: whoever is given ${what} is offered its corresponding source, the exact version shipped.${rel && ssShort ? ` Mirrored at ${rel.download}/suitesparse-${ssShort}.tar.gz (release ${rel.tag}).` : ""} Upstream: ${ssUpstream}.`;

  const out: Notice[] = [
    {
      name: "CPython",
      version: pyVersion,
      license: "PSF-2.0",
      part: "the optional FEA Python runtime (via python-build-standalone)",
      source: `https://github.com/python/cpython/tree/v${pyVersion}`,
      asks: "Packaged from python-build-standalone (https://github.com/astral-sh/python-build-standalone), which includes standard CPython dependency libraries (OpenSSL, SQLite, libffi, zlib, bzip2, xz, expat, mpdecimal, Tcl/Tk, ncurses/libedit).",
      texts: texts([cpythonLic, "LICENSE.txt"]),
    },
    {
      name: "Netgen",
      version: netgen,
      license: "LGPL-2.1-only",
      part: "the optional FEA runtime (carried by netgen-mesher)",
      source: rel ? `${rel.download}/netgen-${netgen}.tar.gz` : netgenUpstream,
      asks: lgplAsks("netgen-mesher", netgenUpstream),
      texts: [],
    },
    {
      name: "NGSolve",
      version: ngsolve,
      license: "LGPL-2.1-only",
      part: "the optional FEA runtime (carried by ngsolve)",
      source: rel ? `${rel.download}/ngsolve-${ngsolve}.tar.gz` : ngsolveUpstream,
      asks: lgplAsks("ngsolve", ngsolveUpstream),
      texts: [],
    },
    {
      name: "Open CASCADE Technology",
      version: occt,
      license: "LGPL-2.1-only WITH OCCT-exception-1.0",
      part: "the optional FEA runtime (carried by netgen-occt)",
      source: rel ? `${rel.download}/occt-${occt}.tar.gz` : occtUpstream,
      asks: lgplAsks("netgen-occt", occtUpstream),
      texts: [],
    },
    {
      name: "UMFPACK (SuiteSparse)",
      version: ssShort,
      license: "GPL-2.0-or-later",
      part: "the optional FEA runtime (compiled into ngsolve's libngla)",
      source: ssSource,
      asks: gplAsks("UMFPACK (compiled into the NGSolve wheel)"),
      texts: [],
    },
    {
      name: "CHOLMOD (SuiteSparse)",
      version: ssShort,
      license: "LGPL-2.1-or-later AND GPL-2.0-or-later",
      part: "the optional FEA runtime (compiled into ngsolve's libngla)",
      source: ssSource,
      asks: gplAsks("CHOLMOD (compiled into the NGSolve wheel)"),
      texts: [],
    },
    {
      name: "METIS",
      version: ssShort,
      license: "Apache-2.0",
      part: "the optional FEA runtime (compiled into netgen's libnglib)",
      source: ssSource,
      texts: [],
    },
  ];
  const sitePackages =
    system === "win32-x64"
      ? join(installs, "fea", "python", "Lib", "site-packages")
      : join(installs, "fea", "python", "lib", `python${pyMajorMinor}`, "site-packages");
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
        part: "the optional FEA runtime (bundled shared library in ngsolve-openblas)",
        source: "https://gcc.gnu.org/",
        texts: [],
      });
    }
    if (blasFiles.some((f) => /^libquadmath/i.test(f))) {
      extra.push({
        name: "libquadmath (GCC Quad-Precision Math Library)",
        version: "",
        license: "LGPL-2.1-or-later",
        part: "the optional FEA runtime (bundled shared library in ngsolve-openblas)",
        source: "https://gcc.gnu.org/",
        asks: "LGPL-2.1: shipped as an unmodified dynamic shared library inside ngsolve_openblas/, replaceable by the user; upstream GCC source at https://gcc.gnu.org/.",
        texts: [],
      });
    }
  }
  return withTexts([...out, ...distInfoPackages(sitePackages, "the optional FEA Python packages"), ...extra]);
}

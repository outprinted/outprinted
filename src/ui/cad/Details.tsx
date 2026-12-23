import type { CadReport } from "../../cad/shared";
import { fmt } from "@platform/shared/fmt.ts";
import type { BuildReport } from "../../shared/types";

/** Status-bar build details: size, volume, bodies, colors, triangles, and printability metrics. */
export function CadDetails({ report }: { report: BuildReport }) {
  const shown = report as CadReport;
  return (
    <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 font-mono text-meta">
      {shown.bbox && (
        <>
          <dt className="text-dim">size</dt>
          <dd className="text-foreground">{shown.bbox.size.map((x) => fmt(x, 2)).join(" × ")} mm</dd>
        </>
      )}
      <dt className="text-dim">volume</dt>
      <dd className="text-foreground">{fmt((shown.volume ?? 0) / 1000, 2)} cm³</dd>
      <dt className="text-dim">bodies</dt>
      <dd className="text-foreground">
        {shown.solidCount ?? 0}
        {shown.insertVolumes?.length ? `, ${shown.insertVolumes.length} of them colored insert${shown.insertVolumes.length === 1 ? "" : "s"}` : ""}
      </dd>
      {shown.supportVolumes?.length ? (
        <>
          <dt className="text-dim">supports</dt>
          <dd className="text-foreground">{shown.supportVolumes.length}, which come off</dd>
        </>
      ) : null}
      {shown.colors?.length ? (
        <>
          <dt className="text-dim">colors</dt>
          <dd className="flex flex-wrap items-center gap-1 text-foreground">
            {shown.colors.map((c) => (
              <span key={c} className="inline-block size-3 rounded-sm border border-border-strong" style={{ background: c }} title={c} />
            ))}
          </dd>
        </>
      ) : null}
      <dt className="text-dim">triangles</dt>
      <dd className="text-foreground">{(shown.faceCount ?? 0).toLocaleString()}</dd>
      {shown.printability && (
        <>
          <dt className="text-dim">edges</dt>
          <dd className="text-foreground">
            {shown.printability.openEdges} open · {shown.printability.nonManifoldEdges} non-manifold
          </dd>
          <dt className="text-dim">overhang</dt>
          <dd className="text-foreground">{Math.round(shown.printability.overhangFraction * 100)}% of the surface</dd>
          <dt className="text-dim">base</dt>
          <dd className="text-foreground">{shown.printability.base ? `${fmt(shown.printability.base.area, 1)} mm²` : "none"}</dd>
        </>
      )}
    </dl>
  );
}

import type { Panel, PanelParam } from "../../shared/types";

interface Group {
  name: string;
  params: PanelParam[];
}

/**
 * The panel's groups as the Parameters tab lists them (Program.tsx), each
 * with the controls it shows, in the program's order, and the advanced
 * controls apart, by the same groups: they fold away together at the foot,
 * wherever the program declares them. A group with no control left is in
 * neither list.
 */
export function groupsShown(panel: Pick<Panel, "params" | "groups">, query = ""): { groups: Group[]; advanced: Group[] } {
  const q = query.trim().toLowerCase();
  const found = panel.params.filter((p) => !q || `${p.name} ${p.heading} ${p.description ?? ""} ${p.group}`.toLowerCase().includes(q));
  const of = (params: PanelParam[]) => panel.groups.map((name) => ({ name, params: params.filter((p) => p.group === name) })).filter((g) => g.params.length > 0);
  return { groups: of(found.filter((p) => !p.advanced)), advanced: of(found.filter((p) => p.advanced)) };
}

import { zip } from "@platform/shared/zip.ts";
import type { Vec3 } from "./shapes";
import { boxFaces } from "./mesh/mesh.testing";

/**
 * A Bambu Studio project as Bambu Studio 2 writes one, for tests: two 20 mm
 * cubes, "Box.stl" on plate "Box" with 30% infill of its own and "Lid.stl"
 * on plate "Lid", each standing at the middle of its plate of the P1S —
 * the second plate 1.2 beds along — with their meshes in model files of
 * their own, printed in filament 1, black Bambu PLA Matte, beside a white
 * Generic TPU no object uses; on "0.16mm High Quality @BBL X1C" with its
 * first layer, seam and bridges changed, and the PLA's flow. The box has a
 * support blocker under it, variable layers, 50% infill up to 5 mm, and a
 * pause at 10 mm on its plate; the lid a modifier of 80% infill, and
 * variable layers of its own. `changed` stands over its settings, and
 * `box` over the box's variable layers, none where it is empty, and the
 * options of its range of heights.
 */
export function bambuProject(changed: Record<string, unknown> = {}, box = { layers: "0.000000;0.150000;20.000000;0.100000", range: `<option opt_key="sparse_infill_density">50%</option>` }): Promise<Uint8Array> {
  const ns = `xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p"`;
  const mesh = (min: Vec3, max: Vec3) => {
    const faces = boxFaces(min, max);
    return `<mesh><vertices>${faces.flat().map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join("")}</vertices><triangles>${faces.map((_, t) => `<triangle v1="${t * 3}" v2="${t * 3 + 1}" v3="${t * 3 + 2}"/>`).join("")}</triangles></mesh>`;
  };
  const cube = mesh([-10, -10, 0], [10, 10, 20]);
  const objects = [
    { id: 2, name: "Box.stl", at: 128, own: `<metadata key="sparse_infill_density" value="30%"/>`, parts: [{ id: 1, kind: "normal_part", name: "Box.stl", mesh: cube, own: "" }, { id: 5, kind: "support_blocker", name: "Blocker", mesh: mesh([-5, -5, 0], [5, 5, 5]), own: "" }] },
    { id: 4, name: "Lid.stl", at: 128 + 256 * 1.2, own: "", parts: [{ id: 3, kind: "normal_part", name: "Lid.stl", mesh: cube, own: "" }, { id: 6, kind: "modifier_part", name: "Dense", mesh: mesh([-4, -4, 2], [4, 4, 18]), own: `<metadata key="sparse_infill_density" value="80%"/>` }] },
  ];
  const settings = {
    from: "project",
    printer_settings_id: "Bambu Lab P1S 0.4 nozzle",
    print_settings_id: "0.16mm High Quality @BBL X1C",
    layer_height: "0.16",
    initial_layer_print_height: "0.15",
    seam_position: "back",
    bridge_no_support: "1",
    printable_area: ["0x0", "256x0", "256x256", "0x256"],
    filament_settings_id: ["Bambu PLA Matte @BBL X1C", "Generic TPU"],
    filament_colour: ["#000000", "#FFFFFF"],
    filament_type: ["PLA", "TPU"],
    filament_flow_ratio: ["0.95", "1"],
    different_settings_to_system: ["bridge_no_support;initial_layer_print_height;seam_position", "filament_flow_ratio", "", ""],
    inherits_group: ["", "", "", ""],
    ...changed,
  };
  const root = objects
    .map((o) => `<object id="${o.id}" p:UUID="${o.id}" type="model"><components>${o.parts.map((p) => `<component p:path="/3D/Objects/object_${p.id}.model" objectid="${p.id}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>`).join("")}</components></object>`)
    .join("");
  const build = objects.map((o) => `<item objectid="${o.id}" transform="1 0 0 0 1 0 0 0 1 ${o.at} 128 0" printable="1"/>`).join("");
  const config =
    objects
      .map(
        (o) =>
          `<object id="${o.id}"><metadata key="name" value="${o.name}"/><metadata key="extruder" value="1"/>${o.own}` +
          o.parts.map((p) => `<part id="${p.id}" subtype="${p.kind}"><metadata key="name" value="${p.name}"/><metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>${p.own}</part>`).join("") +
          `</object>`,
      )
      .join("") +
    objects.map((o, i) => `<plate><metadata key="plater_id" value="${i + 1}"/><metadata key="plater_name" value="${o.name.replace(".stl", "")}"/><metadata key="locked" value="false"/><model_instance><metadata key="object_id" value="${o.id}"/><metadata key="instance_id" value="0"/></model_instance></plate>`).join("");
  return zip([
    { name: "3D/3dmodel.model", data: `<?xml version="1.0"?><model unit="millimeter" ${ns}><metadata name="Application">BambuStudio-02.00.01.50</metadata><resources>${root}</resources><build>${build}</build></model>` },
    ...objects.flatMap((o) => o.parts.map((p) => ({ name: `3D/Objects/object_${p.id}.model`, data: `<?xml version="1.0"?><model unit="millimeter" ${ns}><resources><object id="${p.id}" type="model">${p.mesh}</object></resources><build/></model>` }))),
    { name: "Metadata/model_settings.config", data: `<?xml version="1.0"?><config>${config}</config>` },
    { name: "Metadata/project_settings.config", data: JSON.stringify(settings, null, 4) },
    { name: "Metadata/layer_heights_profile.txt", data: `${box.layers && `object_id=1|${box.layers}\n`}object_id=2|0.000000;0.150000;20.000000;0.200000\n` },
    { name: "Metadata/layer_config_ranges.xml", data: `<?xml version="1.0" encoding="utf-8"?>\n<objects>\n<object id="1">\n<range min_z="0" max_z="5">\n${box.range}\n</range>\n</object>\n</objects>` },
    { name: "Metadata/custom_gcode_per_layer.xml", data: `<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer>\n<plate>\n<plate_info id="1"/>\n<layer top_z="10" type="1" extruder="1" color="" extra="" gcode="M400 U1"/>\n<mode value="SingleExtruder"/>\n</plate>\n</custom_gcodes_per_layer>` },
  ]);
}

import written from "./options.json" with { type: "json" };

/**
 * Slicer settings offered on the Print tab, keyed by the OrcaSlicer CLI JSON
 * profile keys: process settings for the whole print or one piece
 * (`PROCESS_TABS`) and filament settings (`FILAMENT_TABS`). Each setting's
 * type, bounds, and clean-room display label live in `options.json`; `idle`
 * and `settingTo` describe parameter interdependencies so the UI hides
 * inactive controls and `choices.ts` rejects any unknown or unsafe key.
 */
interface Named {
  key: string;
  label: string;
  /** Shown when advanced print settings are expanded. */
  advanced?: true;
  /** Default value when no preset specifies one. */
  otherwise: string;
  /** Inherited source when a filament leaves its override as `NONE`. */
  own?: "printer" | "process";
  /** Applies to the whole print only, never an individual piece. */
  print?: true;
}

/** A number, its value as the profiles write it: "0.2", "15%" where `percent` is "only", either where it is "or". */
export interface NumberOption extends Named {
  kind: "number";
  unit: string;
  min?: number;
  max?: number;
  whole?: true;
  percent?: "only" | "or";
  /** The numbers that stand for something else: -1 for as many as the other side has. */
  named?: Choices;
}

interface SwitchOption extends Named {
  kind: "switch";
}

type Choices = ReadonlyArray<readonly [value: string, label: string]>;

export interface ChoiceOption extends Named {
  kind: "choice";
  choices: Choices;
}

/** A pattern of angles or layers, written as OrcaSlicer's templates are: "0,90", "5#2". */
export interface TextOption extends Named {
  kind: "text";
}

export type Option = NumberOption | SwitchOption | ChoiceOption | TextOption;

/** A tab of print or filament settings grouped for the Print tab UI. */
export interface OptionTab {
  name: string;
  groups: ReadonlyArray<{ name: string; options: readonly Option[] }>;
}

/** Settings by their keys, each value as the slicer's profiles write it. */
export type Changed = Record<string, string>;

/** What a filament's setting is where it has none of its own, as the profiles write it. */
export const NONE = "nil";

/**
 * Narrower than the slicer takes: the heights the print is laid out by, what
 * OrcaSlicer's window puts back as too much or too little, and, as the slicer
 * would heat a nozzle to 1500 °C, no hotter than any of these printers gets.
 */
const BOUNDS: ReadonlyMap<string, Pick<NumberOption, "min" | "max">> = new Map(
  (
    [
      ["layer_height", { min: 0.04, max: 0.36 }],
      ["initial_layer_print_height", { min: 0.08, max: 0.4 }],
      ["ironing_spacing support_ironing_spacing filament_ironing_spacing", { min: 0.05 }],
      ["xy_hole_compensation xy_contour_compensation", { min: -2, max: 2 }],
      ["elefant_foot_compensation", { max: 1 }],
      ["nozzle_temperature_initial_layer nozzle_temperature", { min: 150, max: 350 }],
      ["idle_temperature nozzle_temperature_range_low nozzle_temperature_range_high filament_tower_interface_print_temp", { max: 350 }],
      ["standby_temperature_delta", { min: -350, max: 0 }],
      ["supertack_plate_temp_initial_layer supertack_plate_temp cool_plate_temp_initial_layer cool_plate_temp textured_cool_plate_temp_initial_layer textured_cool_plate_temp", { min: 0, max: 120 }],
      ["eng_plate_temp_initial_layer eng_plate_temp hot_plate_temp_initial_layer hot_plate_temp textured_plate_temp_initial_layer textured_plate_temp", { min: 0, max: 120 }],
      ["chamber_temperature chamber_minimal_temperature", { max: 80 }],
    ] as const
  ).flatMap(([keys, to]) => keys.split(" ").map((key) => [key, to] as const)),
);

const bounded = (tabs: readonly OptionTab[]): readonly OptionTab[] => tabs.map((t) => ({ ...t, groups: t.groups.map((g) => ({ ...g, options: g.options.map((o) => ({ ...o, ...BOUNDS.get(o.key) }) as Option) })) }));

const { printer, process, filament } = written as unknown as { printer: Changed; process: OptionTab[]; filament: OptionTab[] };

export const PROCESS_TABS = bounded(process);

/** A filament's own settings, over its preset's. */
export const FILAMENT_TABS = bounded(filament);

interface Placed {
  group: string;
  option: Option;
}

const placed = (tabs: readonly OptionTab[]): ReadonlyMap<string, Placed> => new Map(tabs.flatMap((t) => t.groups.flatMap((g) => g.options.map((option) => [option.key, { group: g.name, option }] as const))));
const PROCESS_OPTIONS = placed(PROCESS_TABS);
const FILAMENT_OPTIONS = placed(FILAMENT_TABS);

/** The printer's own settings the rules below go by, and those a filament may have its own of, each with what it is where the printer's preset does not say. */
export const PRINTER: Readonly<Changed> = printer;

/** What a setting is now, "" where that is not known: one of the list's, one of `PRINTER`'s, or the build plate, as a project names it (`curr_bed_type`). */
export type ValueOf = (key: string) => string;

/** The settings as they stand, to a rule. */
interface Now {
  of: ValueOf;
  /** A switch that is on, or a number above nothing, that is not idle itself. */
  on: (key: string) => boolean;
  /** One of `values`, and not idle itself. */
  is: (key: string, ...values: string[]) => boolean;
}

type Rule = (now: Now) => boolean;

const on =
  (key: string): Rule =>
  (now) =>
    now.on(key);
const is =
  (key: string, ...values: string[]): Rule =>
  (now) =>
    now.is(key, ...values);
const not =
  (rule: Rule): Rule =>
  (now) =>
    !rule(now);
const all =
  (...rules: Rule[]): Rule =>
  (now) =>
    rules.every((rule) => rule(now));
const some =
  (...rules: Rule[]): Rule =>
  (now) =>
    rules.some((rule) => rule(now));

const bambu: Rule = ({ of }) => of("printer_model").startsWith("Bambu Lab");
const walls = on("wall_loops");
const infill = on("sparse_infill_density");
const pattern = (...names: string[]) => is("sparse_infill_pattern", ...names);
/** The patterns that turn as they go up by themselves. */
const turning = pattern("adaptivecubic", "supportcubic");
const arachne = is("wall_generator", "arachne");
const spiral = on("spiral_mode");
const top = some(on("top_shell_layers"), all(spiral, ({ of }) => Number(of("bottom_shell_layers")) > 1));
const bottom = on("bottom_shell_layers");
const filled = some(infill, top, bottom);
const scarf = all(not(spiral), not(is("seam_slope_type", "none", "")));
const ironing = not(is("ironing_type", "no ironing", ""));
const brim = not(is("brim_type", "no_brim"));
const skirt = on("skirt_loops");
/** "none" is where it is painted, which the app has no way to. */
const fuzzy = not(is("fuzzy_skin", "disabled_fuzzy", "none", ""));
const raft = on("raft_layers");
const supported = some(on("enable_support"), raft);
const tree = all(on("enable_support"), is("support_type", "tree(auto)", "tree(manual)"));
const organic = all(tree, is("support_style", "default", "organic"));
const faced = all(supported, some(on("support_interface_top_layers"), on("support_interface_bottom_layers")));
const tower = on("enable_prime_tower");
const ribbed = is("wipe_tower_wall_type", "rib");
/** The slicer's second kind of prime tower, which every printer here but Bambu's has. */
const second = all(tower, not(bambu));
const beams = on("interlocking_beam");
/** Its firmware turns corners by a deviation from them, and by no jerk. */
const deviates = all(is("gcode_flavor", "marlin2"), on("machine_max_junction_deviation"));
const retracts = not(is("filament_retraction_length", "0"));

/**
 * Interdependency predicates: hide secondary settings when their parent
 * feature or build plate is inactive.
 */
const RULES: ReadonlyArray<readonly [keys: string, used: Rule]> = [
  // Quality
  ["outer_wall_line_width seam_position staggered_inner_seams wall_sequence extra_perimeters_on_overhangs detect_overhang_wall ensure_vertical_shell_thickness outer_wall_speed inner_wall_speed small_perimeter_speed small_perimeter_threshold gap_infill_speed", walls],
  ["inner_wall_line_width", some(walls, skirt, brim)],
  ["top_surface_line_width top_surface_speed top_surface_pattern top_surface_density", top],
  ["bottom_surface_pattern bottom_surface_density", bottom],
  ["seam_slope_type overhang_reverse", not(spiral)],
  ["seam_slope_conditional scarf_joint_speed scarf_joint_flow_ratio seam_slope_start_height seam_slope_entire_loop seam_slope_steps seam_slope_inner_walls", scarf],
  ["seam_slope_min_length", all(scarf, not(on("seam_slope_entire_loop")))],
  ["scarf_angle_threshold scarf_overhang_threshold", on("seam_slope_conditional")],
  ["wipe_speed", not(on("role_based_wipe_speed"))],
  ["enable_arc_fitting", not(on("max_volumetric_extrusion_rate_slope"))],
  ["elefant_foot_compensation_layers", some(on("elefant_foot_compensation"), ({ of }) => Number.parseFloat(of("elefant_foot_layers_density")) < 100)],
  ["hole_to_polyhole_threshold hole_to_polyhole_twisted", on("hole_to_polyhole")],
  ["ironing_pattern ironing_flow ironing_spacing ironing_inset", ironing],
  ["ironing_angle ironing_angle_fixed", is("ironing_pattern", "rectilinear")],
  ["zaa_minimize_perimeter_height zaa_min_z zaa_dont_alternate_fill_direction", on("zaa_enabled")],
  ["wall_transition_angle wall_transition_filter_deviation wall_transition_length wall_distribution_count initial_layer_min_bead_width min_bead_width min_feature_size min_length_factor wall_maximum_resolution wall_maximum_deviation", arachne],
  ["first_layer_flow_ratio outer_wall_flow_ratio inner_wall_flow_ratio overhang_flow_ratio sparse_infill_flow_ratio internal_solid_infill_flow_ratio gap_fill_flow_ratio support_flow_ratio support_interface_flow_ratio", on("set_other_flow_ratios")],
  ["min_width_top_surface", some(on("only_one_wall_top"), all(arachne, ({ of }) => Number(of("min_length_factor")) > 0.5))],
  ["max_travel_detour_distance", on("reduce_crossing_wall")],
  ["make_overhang_printable_angle make_overhang_printable_hole_size", on("make_overhang_printable")],
  ["overhang_reverse_internal_only", on("overhang_reverse")],
  ["overhang_reverse_threshold", all(on("overhang_reverse"), on("detect_overhang_wall"), not(on("overhang_reverse_internal_only")))],
  // Strength
  ["detect_thin_wall", all(walls, not(arachne))],
  ["top_shell_thickness", all(top, not(spiral))],
  ["bottom_shell_thickness", all(bottom, not(spiral))],
  ["sparse_infill_pattern minimum_sparse_infill_area infill_combination", infill],
  ["fill_multiline", all(infill, not(pattern("zigzag", "crosszag", "lockedzag", "line")))],
  ["gyroid_optimized", pattern("gyroid")],
  ["sparse_infill_rotate_template", all(infill, not(turning))],
  ["infill_direction", is("sparse_infill_rotate_template", "")],
  ["skin_infill_density skeleton_infill_density infill_lock_depth skin_infill_depth skin_infill_line_width skeleton_infill_line_width", pattern("lockedzag")],
  ["symmetric_infill_y_axis", pattern("zigzag", "crosszag", "lockedzag")],
  ["infill_shift_step", pattern("crosszag", "lockedzag")],
  ["lateral_lattice_angle_1 lateral_lattice_angle_2", pattern("lateral-lattice")],
  ["infill_overhang_angle", pattern("lateral-honeycomb")],
  ["lightning_overhang_angle lightning_prune_angle lightning_straightening_angle", pattern("lightning")],
  ["infill_anchor_max", all(infill, not(pattern("line")))],
  ["infill_anchor", on("infill_anchor_max")],
  ["infill_combination_max_layer_height", on("infill_combination")],
  ["sparse_infill_line_width sparse_infill_speed internal_solid_infill_pattern solid_infill_rotate_template gap_fill_target filter_out_gap_fill infill_wall_overlap bridge_angle internal_bridge_angle relative_bridge_angle bridge_speed internal_bridge_speed", filled],
  ["solid_infill_direction", is("solid_infill_rotate_template", "")],
  // Speed
  ["ironing_speed", some(ironing, on("support_ironing"))],
  ["slowdown_for_curled_perimeters overhang_1_4_speed overhang_2_4_speed overhang_3_4_speed overhang_4_4_speed", on("enable_overhang_speed")],
  ["outer_wall_acceleration inner_wall_acceleration bridge_acceleration sparse_infill_acceleration internal_solid_infill_acceleration initial_layer_acceleration initial_layer_travel_acceleration top_surface_acceleration travel_acceleration", on("default_acceleration")],
  ["accel_to_decel_enable", is("gcode_flavor", "klipper")],
  ["accel_to_decel_factor", on("accel_to_decel_enable")],
  ["default_junction_deviation", deviates],
  ["default_jerk", not(deviates)],
  ["outer_wall_jerk inner_wall_jerk infill_jerk top_surface_jerk initial_layer_jerk initial_layer_travel_jerk travel_jerk", on("default_jerk")],
  ["max_volumetric_extrusion_rate_slope_segment_length extrusion_rate_smoothing_external_perimeter_only", on("max_volumetric_extrusion_rate_slope")],
  // Support
  ["support_type support_style support_on_build_plate_only support_remove_small_overhang raft_first_layer_density support_top_z_distance support_bottom_z_distance tree_support_wall_count support_base_pattern support_base_pattern_spacing support_angle support_interface_top_layers support_interface_bottom_layers support_interface_pattern support_expansion support_object_xy_distance support_object_first_layer_gap support_speed support_line_width", supported],
  ["support_threshold_angle", not(is("support_type", "normal(manual)", "tree(manual)", ""))],
  ["support_threshold_overlap", all(is("support_threshold_angle", "0"), not(tree))],
  ["support_critical_regions_only", all(tree, is("support_type", "tree(auto)"))],
  ["raft_first_layer_expansion", all(supported, some(raft, not(tree), organic, is("support_style", "tree_hybrid")))],
  ["raft_contact_distance", all(raft, not(is("support_top_z_distance", "0")))],
  ["support_ironing", some(raft, on("support_interface_top_layers"))],
  ["support_ironing_pattern support_ironing_flow support_ironing_spacing", on("support_ironing")],
  ["support_interface_spacing", all(faced, not(on("support_ironing")))],
  ["support_bottom_interface_spacing support_interface_speed", faced],
  ["bridge_no_support", all(supported, not(tree))],
  ["max_bridge_length", tree],
  ["independent_support_layer_height", all(supported, not(organic))],
  ["tree_support_branch_angle tree_support_branch_distance tree_support_branch_diameter tree_support_auto_brim", all(tree, not(organic))],
  ["tree_support_brim_width", all(tree, not(organic), not(on("tree_support_auto_brim")))],
  ["tree_support_branch_angle_organic tree_support_branch_distance_organic tree_support_branch_diameter_organic tree_support_branch_diameter_angle tree_support_angle_slow tree_support_tip_diameter tree_support_top_rate", organic],
  // Multimaterial
  ["prime_tower_skip_points enable_tower_interface_features prime_tower_enable_framework prime_tower_brim_width prime_tower_infill_gap wipe_tower_wall_type flush_into_infill flush_into_objects flush_into_support", tower],
  ["enable_tower_interface_cooldown_during_tower", on("enable_tower_interface_features")],
  ["prime_tower_width", some(second, ribbed)],
  ["prime_volume", all(tower, not(all(on("purge_in_prime_tower"), on("single_extruder_multi_material"))))],
  ["wipe_tower_bridging wipe_tower_extra_spacing wipe_tower_extra_flow wipe_tower_max_purge_speed wipe_tower_no_sparse_layers", second],
  ["wipe_tower_cone_angle", all(second, is("wipe_tower_wall_type", "cone"))],
  ["wipe_tower_extra_rib_length wipe_tower_rib_width wipe_tower_fillet_wall", ribbed],
  ["single_extruder_multi_material_priming", all(second, not(on("single_extruder_multi_material")))],
  ["ooze_prevention", not(on("single_extruder_multi_material"))],
  ["standby_temperature_delta preheat_time", on("ooze_prevention")],
  ["interlocking_beam_width interlocking_orientation interlocking_beam_layer_count interlocking_depth interlocking_boundary_avoidance", beams],
  ["mmu_segmented_region_interlocking_depth", not(beams)],
  // Others
  ["skirt_type min_skirt_length skirt_distance skirt_start_angle skirt_speed draft_shield single_loop_draft_shield", skirt],
  ["skirt_height", all(skirt, not(is("draft_shield", "enabled")))],
  ["brim_object_gap brim_flow_ratio brim_use_efc_outline combine_brims", brim],
  ["brim_width", is("brim_type", "outer_only", "inner_only", "outer_and_inner", "brim_ears")],
  ["brim_ears_max_angle brim_ears_detection_length", all(is("brim_type", "brim_ears"), on("brim_width"))],
  ["print_order", is("print_sequence", "by layer")],
  ["spiral_mode_smooth spiral_starting_flow_ratio spiral_finishing_flow_ratio", spiral],
  ["spiral_mode_max_xy_smoothing", on("spiral_mode_smooth")],
  ["timelapse_type", bambu],
  ["fuzzy_skin_mode fuzzy_skin_noise_type fuzzy_skin_point_distance fuzzy_skin_thickness fuzzy_skin_first_layer", fuzzy],
  ["fuzzy_skin_scale", is("fuzzy_skin_noise_type", "perlin", "billow", "ridgedmulti", "voronoi")],
  ["fuzzy_skin_octaves", is("fuzzy_skin_noise_type", "perlin", "billow", "ridgedmulti")],
  ["fuzzy_skin_persistence", is("fuzzy_skin_noise_type", "perlin", "billow")],
  ["fuzzy_skin_ripples_per_layer fuzzy_skin_ripple_offset fuzzy_skin_layers_between_ripple_offset", is("fuzzy_skin_noise_type", "ripple")],
  // A filament's
  ["pressure_advance", on("enable_pressure_advance")],
  ["activate_chamber_temp_control", on("support_chamber_temp_control")],
  ["textured_plate_temp_initial_layer textured_plate_temp", is("curr_bed_type", "Textured PEI Plate")],
  ["hot_plate_temp_initial_layer hot_plate_temp", is("curr_bed_type", "High Temp Plate")],
  ["supertack_plate_temp_initial_layer supertack_plate_temp", is("curr_bed_type", "Supertack Plate")],
  ["cool_plate_temp_initial_layer cool_plate_temp", is("curr_bed_type", "Cool Plate")],
  ["textured_cool_plate_temp_initial_layer textured_cool_plate_temp", is("curr_bed_type", "Textured Cool Plate")],
  ["eng_plate_temp_initial_layer eng_plate_temp", is("curr_bed_type", "Engineering Plate")],
  ["dont_slow_down_outer_wall", on("slow_down_for_layer_cooling")],
  ["overhang_fan_threshold overhang_fan_speed internal_bridge_fan_speed", on("enable_overhang_bridge_fan")],
  ["additional_cooling_fan_speed", on("auxiliary_fan")],
  ["activate_air_filtration", on("support_air_filtration")],
  ["activate_air_filtration_during_print activate_air_filtration_on_completion", on("activate_air_filtration")],
  ["during_print_exhaust_fan_speed", on("activate_air_filtration_during_print")],
  ["complete_print_exhaust_fan_speed", on("activate_air_filtration_on_completion")],
  ["filament_z_hop filament_z_hop_types filament_retract_lift_above filament_retract_lift_below filament_retract_lift_enforce filament_retraction_speed filament_deretraction_speed filament_retract_restart_extra filament_retraction_minimum_travel filament_retract_when_changing_layer filament_wipe filament_wipe_distance filament_retract_before_wipe", retracts],
  ["filament_long_retractions_when_cut", all(retracts, is("enable_long_retraction_when_cut", "2"))],
  ["filament_retraction_distances_when_cut", on("filament_long_retractions_when_cut")],
  ["long_retractions_when_ec", all(bambu, ({ of }) => of("nozzle_diameter").includes(","))],
  ["retraction_distances_when_ec", on("long_retractions_when_ec")],
  ["filament_minimal_purge_on_wipe_tower filament_loading_speed_start filament_loading_speed filament_unloading_speed_start filament_unloading_speed filament_toolchange_delay filament_cooling_moves filament_cooling_initial_speed filament_cooling_final_speed filament_stamping_loading_speed filament_stamping_distance filament_multitool_ramming", not(bambu)],
  ["filament_multitool_ramming_volume filament_multitool_ramming_flow", on("filament_multitool_ramming")],
];

const USED = new Map<string, Rule>();
for (const [keys, used] of RULES)
  for (const key of keys.split(" ")) {
    // One a later release renames would otherwise only be shown where it does nothing.
    if (USED.has(key) || !(PROCESS_OPTIONS.has(key) || FILAMENT_OPTIONS.has(key))) throw new Error(`the rules have ${key} twice, or OrcaSlicer ${written.version} has no such setting`);
    USED.set(key, used);
  }

function nowBy(of: ValueOf): Now {
  const used = (key: string) => USED.get(key)?.(now) ?? true;
  const now: Now = {
    of,
    on: (key) => Number.parseFloat(of(key)) > 0 && used(key),
    is: (key, ...values) => values.includes(of(key)) && used(key),
  };
  return now;
}

/** Whether a setting does nothing with the others as they are: the page leaves it out until it does, so a group shows its switch and not a list nothing would follow. */
export const idle = (key: string, valueOf: ValueOf): boolean => !(USED.get(key)?.(nowBy(valueOf)) ?? true);

const TREES = ["tree_slim", "tree_strong", "tree_hybrid", "organic"];
const GRIDS = ["grid", "snug"];

/** The choices a setting has with the others as they are: a tree support is of other styles than a normal one, and no Bambu printer prints the cone tower. */
export function choicesOf({ key, choices }: ChoiceOption, valueOf: ValueOf): Choices {
  const none = key === "support_style" ? (valueOf("support_type").startsWith("tree") ? GRIDS : TREES) : key === "wipe_tower_wall_type" && bambu(nowBy(valueOf)) ? ["cone"] : [];
  return choices.filter(([value]) => !none.includes(value));
}

/** What goes beside `key` where that is `at`: each of `puts`, and where `where` says, only in place of one of those. */
interface Beside {
  key: string;
  at: (value: string) => boolean;
  puts: Changed;
  where?: readonly string[];
}

const above = (value: string) => Number.parseFloat(value) > 0;
const among =
  (...values: string[]) =>
  (value: string) =>
    values.includes(value);

/** What OrcaSlicer's window sets beside a setting, where the slicer would refuse the two together or print them otherwise than they say. */
const BESIDE: readonly Beside[] = [
  { key: "spiral_mode", at: above, puts: { wall_loops: "1", top_shell_layers: "0", sparse_infill_density: "0%", enable_support: "0", detect_thin_wall: "0", overhang_reverse: "0", timelapse_type: "0" } },
  { key: "alternate_extra_wall", at: above, puts: { ensure_vertical_shell_thickness: "ensure_moderate" }, where: ["ensure_all"] },
  { key: "overhang_reverse_internal_only", at: above, puts: { overhang_reverse_threshold: "0%" } },
  { key: "max_volumetric_extrusion_rate_slope", at: above, puts: { enable_arc_fitting: "0" } },
  { key: "sparse_infill_pattern", at: among("zigzag", "crosszag", "lockedzag", "line"), puts: { fill_multiline: "1" } },
  { key: "support_type", at: among("tree(auto)"), puts: { support_style: "default" }, where: GRIDS },
  { key: "support_type", at: among("normal(auto)"), puts: { support_style: "default" }, where: TREES },
  { key: "fuzzy_skin_mode", at: among("extrusion", "combined"), puts: { wall_generator: "arachne" } },
  { key: "wall_generator", at: among("classic"), puts: { fuzzy_skin_mode: "displacement" } },
];

/**
 * A setting put to `value`, null to what is under it, with what goes beside
 * it (`BESIDE`), which goes back as it does. `valueOf` is what each is now,
 * and `under` what it is where the person does not set it.
 */
export function settingTo(key: string, value: string | null, valueOf: ValueOf, under: ValueOf): Record<string, string | null> {
  const out: Record<string, string | null> = { [key]: value };
  const after: ValueOf = (k) => (k in out ? (out[k] ?? under(k)) : valueOf(k));
  const beside = BESIDE.filter((b) => b.key === key);
  for (const { at, puts } of beside) if (at(valueOf(key)) && !at(after(key))) for (const [k, to] of Object.entries(puts)) if (valueOf(k) === to && under(k) !== to) out[k] = null;
  for (const { at, puts, where } of beside) if (at(after(key))) for (const [k, to] of Object.entries(puts)) if (after(k) !== to && (where?.includes(after(k)) ?? true)) out[k] = under(k) === to ? null : to;
  return out;
}

/** What a setting is changed of: the whole print, one piece of it, or a filament. */
export type OptionScope = "print" | "piece" | "filament";

function placeOf(key: string, scope: OptionScope): Placed | undefined {
  if (scope === "filament") return FILAMENT_OPTIONS.get(key);
  const at = PROCESS_OPTIONS.get(key);
  // What is flushed into a piece is flushed into the one set so, and of a print it names none.
  return (scope === "piece" ? at?.option.print : key === "flush_into_objects") ? undefined : at;
}

/** The setting `key` names, where it may be changed of `scope`. */
export const optionOf = (key: string, scope: OptionScope): Option | undefined => placeOf(key, scope)?.option;

/** The longest template taken, and what one is written in: no more than its own signs, so it stays a template wherever the slicer writes it. */
const TEMPLATE = { most: 500, signs: /^[A-Za-z0-9 +\-%*/,.#'"$~^|!]*$/ };

/** The most a number is where the slicer names no bound of its own: past any print's. */
const MOST = 1e6;

/** What a setting takes, in words: "0.04 to 0.36 mm", "0 to 100%", "a whole number, 0 or more", "one of grid, gyroid". */
export function optionTakes(option: Option): string {
  const none = option.own ? `, or ${NONE} for the ${option.own}'s` : "";
  if (option.kind === "switch") return `1 for on, 0 for off${none}`;
  if (option.kind === "choice") return `one of ${option.choices.map(([value]) => value).join(", ")}${none}`;
  if (option.kind === "text") return `up to ${TEMPLATE.most} letters, digits, spaces and + - % * / , . # ' " $ ~ ^ | !`;
  const { max, named = [], unit, whole } = option;
  const said = (n: number) => withUnit(option, `${n}`);
  // A least that stands for something else is said as that, below.
  const min = named.some(([value]) => Number(value) === option.min) ? 0 : option.min;
  const range = min !== undefined ? (max !== undefined ? `${min} to ${said(max)}` : `${said(min)} or more`) : max !== undefined ? `${said(max)} or less` : unit && `in ${unit}`;
  const number = whole ? "a whole number" : min === undefined && max === undefined ? "a number" : "";
  return [number, range].filter(Boolean).join(", ") + (option.percent === "or" ? ", or a share as 50%" : "") + named.map(([value, name]) => `, or ${value} for “${name}”`).join("") + none;
}

/** A setting's value in words: "0.2 mm", "15%", "Gyroid", "On". */
export function optionSaid(option: Option, value: string): string {
  if (option.own && value === NONE) return `the ${option.own}'s`;
  if (option.kind === "switch") return value === "1" ? "On" : "Off";
  if (option.kind === "text") return value || "none";
  if (option.kind === "choice") return option.choices.find(([v]) => v === value)?.[1] ?? value;
  return option.named?.find(([v]) => v === value)?.[1] ?? withUnit(option, value);
}

/** A number with its unit, a share's "%" and a degree's "°" written to it: "0.2 mm", "15%", "45°". */
function withUnit({ unit }: NumberOption, value: string): string {
  if (value.endsWith("%") || !unit) return value;
  if (unit === "%" || unit === "°") return `${value}${unit}`;
  return `${value} ${unit === "layers" && value === "1" ? "layer" : unit}`;
}

/** The labels several settings have, which say what they are of only under their group's name. */
const SHARED: ReadonlySet<string> = new Set(
  [PROCESS_OPTIONS, FILAMENT_OPTIONS].flatMap((of) => {
    const labels = [...of.values()].map(({ option }) => option.label);
    return labels.filter((label, i) => labels.indexOf(label) !== i);
  }),
);

/** Settings in words, each by its name and value: "Wall loops 4", "Line width: Outer wall 0.42 mm". Those that are none of `scope`'s are left out. */
export const changedSaid = (changed: Changed | undefined, scope: OptionScope): string[] =>
  Object.entries(changed ?? {}).flatMap(([key, value]) => {
    const at = placeOf(key, scope);
    if (!at) return [];
    const { label } = at.option;
    const name = SHARED.has(label) || !label.includes(" ") ? `${at.group}: ${label}` : label;
    const said = optionSaid(at.option, value);
    return [`${name} ${/\blayers?$/.test(name) ? said.replace(/ layers?$/, "") : said}`];
  });

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)$/;

/** A value typed or kept for a setting, as the slicer's profiles write it: "0.20" as "0.2", "15" of a percentage as "15%"; none where the setting does not take it. */
export function optionValue(option: Option, from: string): string | undefined {
  const text = from.trim();
  if (option.own && text === NONE) return NONE;
  if (option.kind === "switch") return text === "0" || text === "1" ? text : undefined;
  if (option.kind === "choice") return option.choices.some(([value]) => value === text) ? text : undefined;
  if (option.kind === "text") return text.length <= TEMPLATE.most && TEMPLATE.signs.test(text) ? text : undefined;
  const share = text.endsWith("%");
  if (share && !option.percent) return undefined;
  const bare = (share ? text.slice(0, -1) : text).trim();
  if (!NUMBER.test(bare)) return undefined;
  const n = Number(bare);
  if (option.whole && !Number.isInteger(n)) return undefined;
  // Of a setting that is either, a share is of another setting's size: no less than nothing, and no more than ten times it.
  if (share && option.percent === "or") return n >= 0 && n <= 1000 ? `${n}%` : undefined;
  const { min = -MOST, max = MOST } = option;
  return n >= min && n <= max ? `${n}${option.percent === "only" ? "%" : ""}` : undefined;
}

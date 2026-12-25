import { LIBRARY_DOCS } from "../cad/build123d/libdocs";
import { CHECK_LOAD } from "../cad/checks/load";
import { CHECK_MOTION } from "../cad/checks/motion";
import { CHECK_PARAMS } from "../cad/checks/parameters";
import { CHECK_PHYSICS } from "../cad/checks/physics";
import { DRAW_ON_PART_COMMAND, READ_DRAWINGS_COMMAND } from "../cad/draw";
import { EXPORT_MODEL } from "../cad/exports/files";
import { COMPARE_MODEL, IMPORT_MODEL } from "../cad/import/command";
import { MEASURE_COMMAND } from "../cad/measure/command";
import { CHECK_PRINT } from "../cad/print/command";
import { PRINTER_COMMANDS } from "../cad/print/bambu/commands";
import { INVENTORY_COMMAND } from "../cad/print/inventory/inventory";
import { SEND_PRINT } from "../cad/print/sendJob";
import { TEST_PRINT } from "../cad/print/testprint";
import { COMMANDS, type Command } from "./commands";
import { OFFER_KIT } from "./kits";
import { PROJECT_COMMANDS } from "./project";

let table: Record<string, Command> | undefined;

/** Every command MCP offers (mcp/tools.ts), in the order its tools are listed there. */
export function allCommands(): Record<string, Command> {
  table ??= {
    check_params: CHECK_PARAMS,
    check_motion: CHECK_MOTION,
    check_physics: CHECK_PHYSICS,
    check_load: CHECK_LOAD,
    check_print: CHECK_PRINT,
    test_print: TEST_PRINT,
    send_print: SEND_PRINT,
    printer_status: PRINTER_COMMANDS.printer_status,
    printer_camera: PRINTER_COMMANDS.printer_camera,
    printer_control: PRINTER_COMMANDS.printer_control,
    export_model: EXPORT_MODEL,
    library_docs: LIBRARY_DOCS,
    offer_kit: OFFER_KIT,
    measure: MEASURE_COMMAND,
    add_file: COMMANDS.add_file,
    import_model: IMPORT_MODEL,
    compare_model: COMPARE_MODEL,
    set_param: COMMANDS.set_param,
    look: COMMANDS.look,
    read_drawings: READ_DRAWINGS_COMMAND,
    draw_on_part: DRAW_ON_PART_COMMAND,
    history: COMMANDS.history,
    compare_versions: COMMANDS.compare_versions,
    revert: COMMANDS.revert,
    list_documents: COMMANDS.list_documents,
    read_document: COMMANDS.read_document,
    project_status: PROJECT_COMMANDS.project_status,
    create_part: PROJECT_COMMANDS.create_part,
    brief_part: PROJECT_COMMANDS.brief_part,
    rename_part: PROJECT_COMMANDS.rename_part,
    report_issue: COMMANDS.report_issue,
    inventory: INVENTORY_COMMAND,
  };
  return table;
}

/** Beta commands kept hidden until Labs is turned on in Settings. */
export const LABS_COMMANDS = ["check_physics", "check_load"] as const;

/** Names of all offered commands, minus any disabled in `off`. */
export function commandNames(off?: Iterable<string>): ReadonlySet<string> {
  const excluded = off ? new Set(off) : undefined;
  return new Set(Object.keys(allCommands()).filter((name) => !excluded?.has(name)));
}


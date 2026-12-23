import { posix } from "node:path";
import type { SolidFormat } from "../import/formats";
import { importsEnd } from "./program";

/** A model file imported into a build123d project. */
export interface ImportedModel {
  file: string;
  format: string;
  solid: boolean;
  name: string;
  bodies: ReadonlyArray<{ name: string; module?: string; color: string | null; mesh: string; at?: number }>;
  size: string;
  min: readonly number[];
  max: readonly number[];
}

const PYTHON_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PYTHON_KEYWORDS: ReadonlySet<string> = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally", "for",
  "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not",
  "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

export const isSafePythonIdent = (name: string): boolean => PYTHON_IDENT.test(name) && !PYTHON_KEYWORDS.has(name);

function safeModulePath(file: string): string | undefined {
  if (!file.endsWith(".py")) return undefined;
  const parts = file.slice(0, -3).split("/");
  return parts.length > 0 && parts.every(isSafePythonIdent) ? parts.join(".") : undefined;
}

const uses = (file: string): string => {
  const mod = safeModulePath(file);
  if (mod) return `from ${mod} import *`;
  // Folder names with hyphens, spaces, keywords, or metacharacters cannot safely
  // use dotted `from ... import *` syntax; load via JSON-escaped relative path.
  return `(lambda _u: (lambda _s: (lambda _m: (_s.loader.exec_module(_m), globals().update({k: getattr(_m, k) for k in getattr(_m, "__all__", [])})))(_u.module_from_spec(_s)))(_u.spec_from_file_location("_imp", str(__import__("pathlib").Path(__file__).parent / ${literal(file)}))))(__import__("importlib.util", fromlist=["*"]))`;
};
const SHOWN_BESIDE = "from ocp_vscode import show_object";
// A file's or a body's name is the person's, quotes, backslashes and line breaks too (`6" ruler.stl`): Python is
// given it as a string literal, and a comment one line of it.
const literal = (text: string) => JSON.stringify(text);
const oneLine = (text: string) => text.replace(/[\r\n]+/g, " ");

export const pythonImports = {
  file: (path: string, name: string): string => {
    const dir = posix.dirname(path);
    return dir === "." ? `${name}.py` : `${dir}/${name}.py`;
  },
  text: (m: ImportedModel): string => {
    if (!isSafePythonIdent(m.name)) throw new Error(`invalid module identifier: ${JSON.stringify(m.name)}`);
    for (const b of m.bodies) if (b.module !== undefined && !isSafePythonIdent(b.module)) throw new Error(`invalid body identifier: ${JSON.stringify(b.module)}`);
    const several = m.bodies.length > 1;
    const whole = m.solid && m.bodies.every((b) => b.mesh === m.file);
    const read = (mesh: string) => (whole ? `import_step(HERE / ${literal(mesh)})` : `Mesher().read(HERE / ${literal(mesh)})[0]`);
    const named = (label: string, color: string | null) => [`    part.label = ${literal(label)}`, ...(color ? [`    part.color = Color(${literal(color)})`] : [])];
    const bodies = m.bodies.flatMap((b, i) =>
      whole
        ? [`def ${b.module}():`, `    ${literal(`${b.name}, as ${m.file} has it.`)}`, `    return _solid(${b.at ?? i})`, ""]
        : [`def ${b.module}():`, `    ${literal(`${b.name}.`)}`, `    part = ${read(b.mesh)}`, ...named(b.name, b.color), "    return part", ""],
    );
    const solid = [
      "def _solid(at):",
      `    ${literal(`${m.file}'s solid at its place among them, where the file puts it, under its part's label and in its color where it has none of its own.`)}`,
      `    whole = ${read(m.file)}`,
      "    solid = whole.solids()[at]",
      "    part = [part for part in whole.leaves for _ in part.solids()][at]",
      "    solid.label = part.label",
      "    if solid.color is None:",
      "        solid.color = part.color",
      "    return solid",
      "",
    ];
    return [
      `# ${oneLine(m.file)}, a ${m.format} file, imported by import_model: ${m.bodies.length} ${m.solid ? "solid" : "body"}${several ? "s" : ""}, ${m.size} mm, from (${m.min.join(", ")}) to (${m.max.join(", ")}).`,
      whole
        ? "# Exact: build123d reads it as its solids, with their faces, labels and colors. Cut, drill and add to it with - and +."
        : "# A mesh: nothing on it is a parameter, and its faces are triangles. Cut, drill and add to it with - and +,",
      ...(whole ? [] : ["# or rebuild it as a program and check the rebuild with compare_model."]),
      "# Importing the file again writes this file again.",
      "from pathlib import Path",
      "",
      "from build123d import *",
      "",
      `__all__ = ${JSON.stringify([m.name, ...(several ? m.bodies.map((b) => b.module!) : [])])}`,
      "",
      "HERE = Path(__file__).parent",
      "",
      `def ${m.name}():`,
      `    ${literal(`${m.file}, every ${m.solid ? "solid" : "body"} of it.`)}`,
      ...(whole
        ? [`    part = ${read(m.file)}`, `    part.label = ${literal(m.name)}`]
        : several
          ? [`    part = Compound(children=[${m.bodies.map((b) => `${b.module}()`).join(", ")}], label=${literal(m.name)})`]
          : [`    part = ${read(m.bodies[0].mesh)}`, ...named(m.name, m.bodies[0].color)]),
      "    return part",
      "",
      ...(several ? [...(whole ? solid : []), ...bodies] : []),
    ].join("\n");
  },
  placed: (code: string, file: string): boolean => code.split("\n").some((l) => l.trim() === uses(file)),
  place: async (code: string, { file, calls, model }: { file: string; calls: readonly string[]; model: string }): Promise<string> => {
    const use = uses(file);
    if (!code.trim()) return ["from build123d import *", "from ocp_vscode import show, show_object", use, "", `# ${oneLine(model)} as imported`, ...calls, ""].join("\n");
    const lines = code.replace(/\s+$/, "").split("\n");
    // After the line Python's last top-level import ends on, so an import written over several lines is not cut into.
    const head = await importsEnd(code);
    const at = head === null ? 0 : code.slice(0, head).split("\n").length;
    const missing = [SHOWN_BESIDE, use].filter((l) => !lines.some((x) => x.trim() === l));
    lines.splice(at, 0, ...missing);
    return [...lines, "", `# ${oneLine(model)}, imported`, ...calls, ""].join("\n");
  },
  call: (name: string): string => `show_object(${name}())`,
  uses,
  called: (name: string): string => `${name}()`,
  /** Whether build123d reads a model file as it is: a STEP, and a binary STL, as long as its triangles' count says; its Mesher (lib3mf) reads no STL in text, which the import writes again in binary. */
  reads: (path: string, bytes: Uint8Array): boolean => {
    const ext = posix.extname(path).toLowerCase();
    if (ext === ".step" || ext === ".stp") return true;
    return ext === ".stl" && bytes.length >= 84 && 84 + new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(80, true) * 50 === bytes.length;
  },
  read: (file: string, format: SolidFormat): string =>
    [
      "from build123d import *",
      "from ocp_vscode import show",
      ...(format === "step"
        ? ["", `show(import_step(${JSON.stringify(file)}))`]
        : format === "brep"
          ? ["", `show(import_brep(${JSON.stringify(file)}))`]
          : [
              "from OCP.BRepBuilderAPI import BRepBuilderAPI_Sewing",
              "from OCP.IGESControl import IGESControl_Reader",
              "from OCP.IFSelect import IFSelect_ReturnStatus",
              "",
              "reader = IGESControl_Reader()",
              `if reader.ReadFile(${JSON.stringify(file)}) != IFSelect_ReturnStatus.IFSelect_RetDone:`,
              `    raise ValueError(${literal(`${file} is not an IGES file OpenCascade reads`)})`,
              "reader.TransferRoots()",
              "whole = Compound(reader.OneShape())",
              "sewing = BRepBuilderAPI_Sewing(1e-3)",
              "sewing.Add(whole.wrapped)",
              "sewing.Perform()",
              "show(Compound(whole.solids() or [Solid(shell) for shell in Compound(sewing.SewedShape()).shells()]))",
            ]),
      "",
    ].join("\n"),
};

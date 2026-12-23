/**
 * Python build123d program builders for tests: `py(body, globals)` builds a
 * program with standard imports; `block(x, y, z)` a box standing on z = 0 from
 * the origin; `cube(size)` one such box; `sized(size, name, range)` a
 * parameterized box; `broken(program)` drops a closing paren to trigger a
 * SyntaxError on the last line.
 */
export const HEAD = "from build123d import *\nfrom ocp_vscode import show\n\n";

export const py = (body: string, globals = ""): string => `${HEAD}${globals ? `${globals.trimEnd()}\n\n` : ""}${body.trimEnd()}\n`;

export const block = (x: number | string, y: number | string = x, z: number | string = x): string => `Box(${x}, ${y}, ${z}, align=(Align.MIN, Align.MIN, Align.MIN))`;

export const cube = (size: number | string): string => py(`show(${block(size)})`);

export const sized = (size: number, name = "size", range?: string): string => py(`show(${block(name)})`, `${name} = ${size}${range ? `  # ${range}` : ""}`);

export const broken = (program: string): string => program.replace(/\)\n$/, "\n");

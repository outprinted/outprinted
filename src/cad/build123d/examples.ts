import listed from "./examples/examples.json" with { type: "json" };
import pillbox from "./examples/pillbox.py?raw";
import jar from "./examples/threaded-jar.py?raw";
import coaster from "./examples/two-color-coaster.py?raw";
import bracket from "./examples/wall-bracket.py?raw";

export interface ExampleProgram {
  id: string;
  title: string;
  program: string;
}

const PROGRAMS: Record<string, string> = { "wall-bracket": bracket, "threaded-jar": jar, "two-color-coaster": coaster, pillbox };

export const EXAMPLES: readonly ExampleProgram[] = listed.map(({ id, title }) => ({ id, title, program: PROGRAMS[id] }));

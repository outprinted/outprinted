import listed from "../../cad/build123d/examples/examples.json" with { type: "json" };
import type { Example } from "../../shared/examples";

export { BUILD123D } from "../../cad/build123d/names";

const EXAMPLE_CHECKS = ["Builds with no warnings", "Closed, as the pieces it is meant to be", "Every parameter sampled at both ends of its range"];

const PICTURES = import.meta.glob<string>("../../cad/build123d/examples/*.png", { query: "?url", import: "default", eager: true });

export const EXAMPLES: Example[] = listed.map((e: Omit<Example, "checks" | "thumbnail">) => ({
  ...e,
  checks: EXAMPLE_CHECKS,
  thumbnail: PICTURES[`../../cad/build123d/examples/${e.id}.png`],
}));

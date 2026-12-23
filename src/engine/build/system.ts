/**
 * The system the box builds and runs its programs on, as the setups name
 * it (engine/setup.sh `PLATFORM`): linux-64, osx-arm64 or win-64. Each is
 * built for one processor alone (Linux and Windows x86-64, macOS arm64:
 * the setups refuse another), so the word names the processor too. It is
 * in the name of everything kept of what the box made: a build's output,
 * by its program's version (build123d's runtime names itself by it, its
 * run.ts `PINNED` too), each geometry job's answer (box.ts `keptAs`), what
 * the app's code made of them (outputs.ts `madeBy`) and a slice (print's
 * slice.ts), so a store two systems share never serves one's result to
 * the other: their OpenCascades round last bits apart, so their meshes,
 * measures and pictures differ.
 */
export const SYSTEM: "linux-64" | "osx-arm64" | "win-64" = process.platform === "darwin" ? "osx-arm64" : process.platform === "win32" ? "win-64" : "linux-64";

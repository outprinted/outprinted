import { readFileSync } from "node:fs";
import { join } from "node:path";

import { runCommand } from "@platform/command/command.ts";
import type { Listing } from "@platform/command/listing.ts";

import { SHELL } from "../desktop/shell.ts";
import { ABOUT } from "./about.ts";
import { AGENTS, elsewhere, starDue, telemetry } from "./door.ts";

/** The app's command, which build.ts makes one program of, with what the app's server says of itself beside it. */
void runCommand({
  shell: SHELL,
  about: ABOUT,
  next: 'Start your agent again and ask it for a part, say "a wall hook for my headphones, 40 mm deep".',
  program: import.meta.filename,
  listing: () => JSON.parse(readFileSync(join(import.meta.dirname, "listing.json"), "utf8")) as Listing,
  elsewhere,
  agents: AGENTS,
  telemetry,
  starDue,
});

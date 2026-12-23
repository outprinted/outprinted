/**
 * Example card metadata shown on the page (`src/cad/build123d/examples`);
 * opening one creates a document via `src/document/examples.ts` (`POST /api/examples`).
 */
export interface Example {
  id: string;
  title: string;
  prompt: string;
  description: string;
  suggestion: string;
  /** What every example is held to, said on its card. */
  checks: string[];
  /** Its isometric picture's address. */
  thumbnail?: string;
}

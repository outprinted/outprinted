# Contributing

- **Bugs and ideas** go in the [issues](https://github.com/outprinted/outprinted/issues). For a bug, say what you asked for, what came instead, and your version (Settings, About).
- **A security problem** is reported privately, as [SECURITY.md](SECURITY.md) says.
- **A part or a kit you made** goes on [outprinted.com](https://outprinted.com/parts), from the app.
- **Code** comes as a pull request. Before a large one, open an issue, so that you do not build what does not fit.

## Run it from source

You need Git, [Node.js](https://nodejs.org) 22.18 or newer, [pnpm](https://pnpm.io/installation), curl, unzip and a C compiler (`cc`), on Linux (x64, plus OrcaSlicer's Linux libraries listed in [docs/install.md](docs/install.md#what-it-needs) and GTK3 if building the desktop shell) or a Mac with Apple silicon and the Xcode Command Line Tools. On Windows, work in WSL.

```bash
git clone https://github.com/outprinted/outprinted
cd outprinted
pnpm install
pnpm dev
```

`pnpm install` also makes what the app runs on, in `.cache/`: the C++ engine with the compiler that builds it, Python with build123d, and OrcaSlicer. The first time that takes some minutes and 3 GB of disk. `pnpm setup:engine`, `pnpm setup:build123d` and `pnpm setup:orca` each make one of them again.

`pnpm dev` serves the app at `http://localhost:3010` (or `http://dev.outprinted.localhost:1355` when portless is running), apart from an installed one, with its parts in `.cad/`. Four examples there need no agent. To have your own agent work in it, give it the MCP server `http://localhost:3010/api/mcp` (already wired in `.mcp.json` for Claude Code).

`.env.example` has the settings a machine may need. `src/shared/settings.d.ts` has all that the code reads.

## What is where

| Path | What it is |
| :--- | :--- |
| `src/` | The app: its page, its server, the documents, the checks, and the MCP server with its tools (`src/mcp/`, `src/commands/`) |
| `engine/` | The C++ engine: meshes, wall and overhang checks, laying out plates, and the renders |
| `build123d/` | The Python that runs a part, its helpers, and the index `library_docs` searches |
| `agpl/` | A program of its own, ported from OrcaSlicer, under the AGPL-3.0 ([agpl/README.md](agpl/README.md)) |
| `packages/` | What any app like this one could use: the desktop shell, the command, the coding agents over ACP, the chat, and the pieces pages are made of |
| `apps/product/` | This app: its name and drawings, its desktop build ([apps/product/runtime/README.md](apps/product/runtime/README.md)), its command on npm, and what writes the plugin |
| `plugin/` | The plugin, with the skill coding agents read ([plugin/README.md](plugin/README.md)) |
| `e2e/` | The browser tests |

## A pull request

1. Work on a branch, one change to each.
2. Run what covers your change: `pnpm typecheck`, `pnpm knip`, `pnpm test:docs`, and `pnpm exec vitest run` with the test files beside what you touched. Before running `pnpm test:browser` locally, install Playwright's browser once with `pnpm exec playwright install --with-deps chromium`. CI runs everything. `pnpm check` is the same at home, and heavy.
3. Say what it does and why. Add a picture where it changes what one sees.

[AGENTS.md](AGENTS.md) has the few rules no test can hold, for people and agents alike. An agent may write your change. You answer for it.

It lands as one commit on `main`. Where that changes what the app ships, a release follows, built and signed on the maintainers' own machines, and installed apps update themselves.

What you contribute is under the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only), except in `engine/manifold/decompose.cmake` (Apache-2.0) and `src/fonts/space-grotesk-OFL.txt` (SIL OFL-1.1).

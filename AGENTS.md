# For agents working in this repository

[CONTRIBUTING.md](CONTRIBUTING.md) has the setup and what is where. Most rules
are tests, lints and compiler settings: CI (`.github/workflows/ci.yml`) runs
them all, and a failure names the file and what to do. These are the ones a
machine cannot hold.

- **One way to do each thing.** Replacing X deletes X in the same change: code,
  config, tests, docs and deploy files.
- **Comments say why, not what.**
- **One place per fact.** Link to it instead of copying it.
- **The modeling agent's guide comes last.** When a kind of part keeps failing,
  check first that `library_docs` finds the right call for it, then consider a
  checked module, and only then add prose to `src/cad/guide.ts`.

## Work and landing

- Run what covers your change (`pnpm typecheck`, `pnpm knip`, `pnpm test:docs`,
  `pnpm exec vitest run` with the test files), not the whole `pnpm check`: CI
  runs that. A change of documents alone needs `pnpm test:docs` alone.
- Work on a branch, and open a pull request into `main`. Its checks pass before
  it lands. One feature is one squash-merged commit: a paragraph on what it
  does, then one line per step. Landing releases it where it changed what ships.
- No co-author trailer and no tool attribution in a commit message.

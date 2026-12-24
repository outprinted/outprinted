<p align="center"><img src="https://raw.githubusercontent.com/outprinted/outprinted/main/plugin/icon.png" alt="" width="88"></p>

<h1 align="center">outprinted</h1>

<p align="center"><strong>Open-source, local-first alternative to Claude 3D Builds</strong></p>

<p align="center">
  <a href="https://outprinted.com">Website</a> ·
  <a href="https://github.com/outprinted/outprinted/blob/main/docs/install.md">Install</a> ·
  <a href="https://outprinted.com/#download">Desktop app</a> ·
  <a href="https://outprinted.com/parts">Parts</a> ·
  <a href="https://outprinted.com/kits">Kits</a> ·
  <a href="https://github.com/outprinted/outprinted/blob/main/CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/outprinted"><img src="https://img.shields.io/npm/v/outprinted?style=flat&color=267ec9" alt="Version on npm"></a>
  <a href="https://github.com/outprinted/outprinted/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/outprinted/outprinted/ci.yml?branch=main&style=flat&label=CI" alt="CI"></a>
  <a href="https://github.com/outprinted/outprinted/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-267ec9?style=flat" alt="AGPL-3.0 License"></a>
</p>

outprinted is a local-first text-to-CAD desktop app and MCP server for parametric 3D printing. Ask for a headphone hook 40 mm deep and your agent writes `main.py`, an editable [build123d](https://github.com/gumyr/build123d) Python CAD model on your computer. Need 42 mm? Move a slider or edit the code, and keep the project in Git.

outprinted checks for thin walls, overhangs and collisions. Slice with [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer), preview the layers and export a 3MF or confirm a print on a supported Bambu Lab printer.

Desktop chat works with Claude Code, Codex, Antigravity and opencode, which offers free models. Cursor and other agents connect over MCP. CAD and slicing run locally. Cloud agents send your prompts, pictures and the project files they read to their provider under your own account.

![A setting changed, the part rebuilt in 3D and exploded, then its print plates and one of them sliced in OrcaSlicer, layer by layer](docs/demo-workbench.gif)

## Quick start

With [Node.js](https://nodejs.org) 22.18 or newer:

```bash
npx outprinted install
```

This connects the coding agents on your computer and gets the app ready, a download of 250 to 450 MB, once. Then start your agent again and ask it for a part:

> Design a wall hook for my headphones, 40 mm deep, and check that it prints.

Your agent answers with a link. Open it to watch the part take shape, move its sliders, and point at what you want changed.

**As a plugin.** It brings the same tools, and a skill that tells your agent when to use them:

```bash
# Claude Code
claude plugin install outprinted --marketplace outprinted/outprinted

# Codex
codex plugin marketplace add outprinted/outprinted
codex plugin add outprinted@outprinted

# Antigravity
agy plugin install https://github.com/outprinted/outprinted/tree/main/plugin
```

**Desktop app.** [Download outprinted](https://outprinted.com/#download) for macOS, Windows or Linux. Open the example bracket and try its sliders before connecting an agent.

[docs/install.md](docs/install.md) has what it needs, other MCP clients, updating and removing.

## Made with outprinted

| 8-blade iris aperture | Rotary macro console | 3-jaw scroll chuck |
| :---: | :---: | :---: |
| ![8-blade mechanical iris aperture](docs/demo-iris.gif) | ![Rotary macro console](docs/demo-console.gif) | ![Self-centering 3-jaw scroll chuck](docs/demo-chuck.gif) |
| 11 pieces · moving blades · no supports | 13 pieces · turning dial and keys · inlaid legends | 8 pieces · spiral jaws · no supports |

## How it works

| 1. Describe, attach or measure | 2. Tune live sliders |
| :---: | :---: |
| ![The prompt box](docs/app-describe.webp) | ![Sliders tested across their range](docs/app-adjust.webp) |
| Words, photos, videos, STEP and STL files, or a caliper sheet you fill in on your phone. | Main dimensions become sliders, tested across their range. |

| 3. Check that it prints | 4. Slice and print |
| :---: | :---: |
| ![Watertight, wall thickness and parameter checks](docs/app-check.webp) | ![The Print tab: the printer and its plate, the filament, the checks, and the sliced plate's time and weight](docs/app-print.webp) |
| Holes in the mesh, thin walls, overhangs, parts that tip over, and moving parts that collide. | One plate at a time, with its filaments and OrcaSlicer's settings, and its layers to look through. |

- **Printers.** OrcaSlicer has presets for selected Bambu Lab, Prusa, Voron, Creality, Anycubic and Elegoo printers. Direct printing works on supported Bambu Lab printers. With a custom bed size, lay out the parts and export a 3MF or STL for your slicer.
- **Not printing it?** The same model exports as STEP, for a machine shop or a larger assembly.
- **Files in:** STEP, IGES, BREP, STL, OBJ, OFF, 3MF, KiCad boards, images, videos and PDFs.
- **Files out:** 3MF for Bambu Studio and OrcaSlicer, STL, STEP, GLB, a dimensioned drawing (SVG), an A4 print sheet, the project as a ZIP, PNG pictures and an MP4 of the part turning.
- **Assemblies.** Parts of several pieces, with real hardware in place, joints that move, a parts list, and [kits](https://outprinted.com/kits) to build on, your own or [other people's parts](https://outprinted.com/parts).

## What your agent does

Your agent does the designing. outprinted calls no model itself.

1. `read_guide` tells it how parts are written here, once a session.
2. `open_document` starts a part or continues one, and gives you its link.
3. It writes `main.py` in the part's folder with its own file tools. `build_project` builds it, and answers with pictures and what is wrong with it.
4. `check_print` slices the part and checks it before it calls it done.
5. `export_model` writes files. `send_print` prepares a Bambu Lab print for you to confirm.

A part is a folder of Python on your computer, `main.py` and what it uses, to read, change and keep in Git.

## Contributing

Bugs and ideas go in the [issues](https://github.com/outprinted/outprinted/issues). [CONTRIBUTING.md](CONTRIBUTING.md) has how to run outprinted from source, and what is where.

## Security

outprinted answers on `127.0.0.1` alone, with no sign-in. The Python your agent writes runs on your computer as you, not in a sandbox. Do not open its port to a network you do not trust: put a VPN, SSH or a proxy with a sign-in before it. [SECURITY.md](SECURITY.md) says more, and how to report a vulnerability.

## License

Copyright (C) 2026 Aner Cohen. Licensed under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`), except for `engine/manifold/decompose.cmake` under Apache-2.0 and `src/fonts/space-grotesk-OFL.txt` under SIL OFL-1.1. Anything you design, export or print with outprinted belongs to you and is not covered by the AGPL. What outprinted ships of others (CPython, build123d, Open CASCADE, Manifold, Clipper2, OrcaSlicer and more) keeps its own license: each is in the app's [notices](https://outprinted.com/notices), and the source of the AGPL and LGPL ones on [GitHub Releases](https://github.com/outprinted/outprinted/releases).

By default outprinted counts daily tool, agent, page, build, slice, export and print usage (plus version and OS) under a random ID, and never sends your parts, files, paths or prompts. The [privacy policy](https://outprinted.com/privacy) says what is counted; `npx outprinted telemetry off` or Settings, General turns it off.

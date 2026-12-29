<p align="center">
  <a href="https://outprinted.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/wordmark-dark.svg">
      <img src="docs/wordmark-light.svg" width="280" alt="outprinted">
    </picture>
  </a>
</p>

<h1 align="center">From a sentence to a part that fits</h1>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-outprinted-outprinted-4c15b08a/badge.svg)](https://www.tensorblock.co/mcp/servers/github-outprinted-outprinted-4c15b08a)


<p align="center">Open-source, local alternative to <a href="https://outprinted.com/compare/claude-3d-builds">Claude 3D Builds</a> — parametric CAD, simulation and 3D printing, written by your coding agent.<br>
<a href="#install">Install</a> · <a href="https://outprinted.com/#download">Desktop app</a> · <a href="https://outprinted.com/parts">Parts</a> · <a href="https://outprinted.com/kits">Kits</a> · <a href="docs/install.md">Guide</a></p>

<p align="center">
  <img src="docs/station-exploded.webp" width="49%" alt="CAD render of an espresso tamping station pulled apart: seven holders, two baseplates and two mats">
  <img src="docs/station-photo-16x9.webp" width="49%" alt="The same station printed, on a wooden shelf, holding two portafilters, two tampers, two funnels and a distribution tool">
</p>

<p align="center"><sub>Eleven pieces, sized from caliper readings of the tools they hold. Left, the CAD. Right, printed and in use. <a href="https://outprinted.com/p/88ZMudAyyk">Open the latest version</a></sub></p>

Describe a part to the coding agent you already use. It writes the part in Python with [build123d](https://github.com/build123d/build123d). outprinted builds it, turns its main dimensions into sliders, tests how it moves, holds load and goes together, checks that it will print, and slices it with [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer). It runs on your computer.

## One part, start to finish

> A headphone mount for my Philips Fidelio X2HR that fits the angled bevel edge of an IKEA bamboo desk.

The agent asked how thick the desk is. The calipers said 27.8 mm, so it wrote:

```python
# [Desk edge]
# Desk thickness
# Measured on the IKEA ANFALLARE / HILVER bamboo tabletop (27.8 mm).
desk_thickness = 27.8  # [18:0.2:40]
```

The comment at the end of that line is a slider, 18 to 40 mm. A thicker desk is one drag away.

<p align="center">
  <img src="docs/mount-model.webp" width="49%" alt="CAD render of the mount, lying on its side as it prints">
  <img src="docs/mount-photo.webp" width="49%" alt="The printed mount on the edge of the desk, holding the headphones">
</p>

<p align="center"><sub>Sliced at 1 h 30 min and 38 g of PETG, no supports. <a href="https://outprinted.com/p/eFZDiGyYSa">Open this part</a></sub></p>

## Test, build and study before you print

Every part gets stage tabs beside the model. Your agent declares trials, loads, assembly steps and studies in `main.py`, so they follow the sliders.

| Try it *(Labs beta)* | Stress test *(Labs beta)* |
| :--- | :--- |
| ![Toy car rolling into blocks on a playroom rug in Try it, with live speed, wheel turns and four physics trials](docs/tab-try.webp) | ![Wall bracket under a 240 N shelf load in Stress test, showing FEA stress map, 0.466 mm deflection and print-orientation interlayer ranking](docs/tab-stress.webp) |
| Push, tilt, drop or drive the part in [MuJoCo](https://mujoco.org) physics with real-weight props and live readouts. Rigid-body motion only — not a strength test. | Clamp faces, apply real forces and inspect linear-elastic FEA stress, bending and print-orientation interlayer strength. Homogeneous solid estimate, uncalibrated. |

| Build it | Studies |
| :--- | :--- |
| ![Toy car on a workbench cutting mat in Build it, with four printed wheels queued to glue onto steel axles and a step checklist](docs/tab-build.webp) | ![Cross-section of a self-watering planter in the Watering study, showing water level, cotton wicks and a live chart of days between fills](docs/tab-study.webp) |
| Animated step-by-step making and assembly on a workbench, with print plates, bought hardware, tools and a checklist to tick off. | Live cross-sections and curves as one variable changes — water days, speaker bass boom, clearance — with limits marked on the cut. |

Turn on **Simulations & FEA** in Settings → Labs to enable **Try it** and **Stress test** in the viewport and let your agent run `check_physics` and `check_load`. **Build it** and **Studies** are on by default.

## Install

With [Node.js](https://nodejs.org) 22.18 or newer:

```bash
npx outprinted install
```

It connects Claude Code, Codex, Cursor, Antigravity and opencode, and downloads the app once (250 to 450 MB). Start your agent again and ask it for a part.

Prefer a window? [Download the desktop app](https://outprinted.com/#download) for macOS, Windows or Linux. Plugins and other MCP clients are in the [install guide](docs/install.md).

## What it does

![The mount in outprinted, sliced: 1 h 30 min, 38 g of PETG, and four checks passed](docs/mount-sliced.webp)

- **Fits what you own.** Fill in a caliper sheet on your phone, or attach a photo, a STEP file or a KiCad board.
- **Checks before you print.** Thin walls, overhangs, open meshes, parameter ranges, parts that tip over, and joints that collide.
- **Slices in the app.** Presets for Bambu Lab, Prusa, Voron, Creality, Anycubic and Elegoo. Supported Bambu Lab printers print straight from it, once you confirm.
- **Builds on kits.** Gridfinity bins, threads, knobs. Install a [kit](https://outprinted.com/kits) once, then ask for the part.
- **Leaves you the source.** A part is a folder of Python to read, edit and keep in Git. Export STEP, STL, 3MF, GLB or a dimensioned drawing.

## Good to know

- CAD, simulation and slicing are local. A cloud agent still sends your prompts, pictures and the files it reads to its provider.
- Your agent's Python runs as you, not in a sandbox. [SECURITY.md](SECURITY.md) says more.
- Usage counts are on by default and never include parts, files or prompts. [What it sends](docs/install.md#what-it-sends) has the switch.

[AGPL-3.0](LICENSE). What you design is yours.

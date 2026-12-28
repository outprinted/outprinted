<p align="center">
  <a href="https://outprinted.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/wordmark-dark.svg">
      <img src="docs/wordmark-light.svg" width="280" alt="outprinted">
    </picture>
  </a>
</p>

<h1 align="center">From a sentence to a part that fits</h1>

<p align="center">Open-source, local alternative to <a href="https://outprinted.com/compare/claude-3d-builds">Claude 3D Builds</a> — parametric CAD for 3D printing, written by your coding agent.<br>
<a href="#install">Install</a> · <a href="https://outprinted.com/#download">Desktop app</a> · <a href="https://outprinted.com/parts">Parts</a> · <a href="https://outprinted.com/kits">Kits</a> · <a href="docs/install.md">Guide</a></p>

<p align="center">
  <img src="docs/station-exploded.webp" width="49%" alt="CAD render of an espresso tamping station pulled apart: seven holders, two baseplates and two mats">
  <img src="docs/station-photo-16x9.webp" width="49%" alt="The same station printed, on a wooden shelf, holding two portafilters, two tampers, two funnels and a distribution tool">
</p>

<p align="center"><sub>Eleven pieces, sized from caliper readings of the tools they hold. Left, the CAD. Right, printed and in use. <a href="https://outprinted.com/p/88ZMudAyyk">Open the latest version</a></sub></p>

Describe a part to the coding agent you already use. It writes the part in Python with [build123d](https://github.com/build123d/build123d). outprinted builds it, turns its main dimensions into sliders, checks that it will print, and slices it with [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer). It runs on your computer.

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
- **Checks before you print.** Thin walls, overhangs, open meshes, parts that tip over, and joints that collide.
- **Try it (beta).** Push, tilt or drop the part where it is used and see it react. Not a strength test. Turn it on in Settings, under Labs.
- **Build it.** How it is made and put together, to tick off step by step.
- **Studies.** A chart of what it does as one thing changes, such as a planter's water, with its limits.
- **Slices in the app.** Presets for Bambu Lab, Prusa, Voron, Creality, Anycubic and Elegoo. Supported Bambu Lab printers print straight from it, once you confirm.
- **Builds on kits.** Gridfinity bins, threads, knobs. Install a [kit](https://outprinted.com/kits) once, then ask for the part.
- **Leaves you the source.** A part is a folder of Python to read, edit and keep in Git. Export STEP, STL, 3MF, GLB or a dimensioned drawing.

## Good to know

- CAD and slicing are local. A cloud agent still sends your prompts, pictures and the files it reads to its provider.
- Your agent's Python runs as you, not in a sandbox. [SECURITY.md](SECURITY.md) says more.
- Usage counts are on by default and never include parts, files or prompts. [What it sends](docs/install.md#what-it-sends) has the switch.

[AGPL-3.0](LICENSE). What you design is yours.

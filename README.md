<p align="center">
  <a href="https://outprinted.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/wordmark-dark.svg">
      <img src="docs/wordmark-light.svg" width="280" alt="outprinted">
    </picture>
  </a>
</p>

<h1 align="center">Your coding agent can make parts that fit</h1>

<p align="center">outprinted gives Claude Code, Codex, Cursor, Antigravity, Gemini CLI, opencode, Hermes or any ACP agent you add a local CAD workshop — editable <a href="https://github.com/build123d/build123d">build123d</a> Python, sliders, print checks and <a href="https://github.com/OrcaSlicer/OrcaSlicer">OrcaSlicer</a> slicing on your computer.<br>
<b>Open-source, local alternative to <a href="https://outprinted.com/compare/claude-3d-builds">Claude 3D Builds</a>.</b></p>

```bash
npx outprinted install
```

<p align="center"><a href="#install">Install</a> · <a href="https://outprinted.com/fit">Try in browser</a> · <a href="https://outprinted.com/how-it-works">How it works</a> · <a href="https://outprinted.com/integrations">Integrations</a> · <a href="https://outprinted.com/compare">Compare</a> · <a href="https://outprinted.com/parts">Parts</a> · <a href="https://outprinted.com/install">Guide</a></p>

<p align="center">
  <img src="docs/demo-hero.webp" width="100%" alt="Walkthrough: prompt to parametric headphone mount, live 20–27.8 mm desk slider, OrcaSlicer preview, and printed mount on desk">
</p>

> A headphone mount for my Philips Fidelio X2HR that fits the angled bevel edge of an IKEA bamboo desk.

<p align="center">
  <img src="docs/mount-model.webp" width="49%" alt="CAD render of the mount, lying on its side as it prints">
  <img src="docs/mount-photo.webp" width="49%" alt="The printed mount on the edge of the desk, holding the headphones">
</p>

<p align="center"><sub>Sliced at 1 h 30 min and 38 g of PETG, no supports. <a href="https://outprinted.com/p/eFZDiGyYSa">Open this part</a></sub></p>

The agent asked how thick the desk is. The calipers said 27.8 mm, so it wrote:

```python
# [Desk edge]
# Desk thickness
# Measured on the IKEA ANFALLARE / HILVER bamboo tabletop (27.8 mm).
desk_thickness = 27.8  # [18:0.2:40]
```

That comment is a slider, 18 to 40 mm. Drag it live in your browser (real Open CASCADE in WebAssembly, no install) on the [desk mount](https://outprinted.com/fit) or the [camera iris](https://outprinted.com/p/wZdaMyydLP).

If you would print something with this, a star helps other people find it.

## Install

With [Node.js](https://nodejs.org) 22.18 or newer:

```bash
npx outprinted install
```

It connects Claude Code, Codex, Cursor, Antigravity and opencode, and downloads the app once (250 to 450 MB). Start your agent again and ask it for a part.

Prefer a window? [Download the desktop app](https://outprinted.com/#download) (macOS, Windows, Linux). Plugins and other MCP clients: [install guide](https://outprinted.com/install) ([local](docs/install.md)).

## What it does

![The mount in outprinted, sliced: 1 h 30 min, 38 g of PETG, and four checks passed](docs/mount-sliced.webp)

- **Fits what you own.** Fill in a caliper sheet on your phone, or attach a photo, a STEP file or a KiCad board.
- **Checks before you print.** Thin walls, overhangs, open meshes, parameter ranges, parts that tip over, and joints that collide.
- **Slices in the app.** Presets for Bambu Lab, Prusa, Voron, Creality, Anycubic and Elegoo. Supported Bambu Lab printers print straight from it, once you confirm.
- **Builds on kits.** Gridfinity bins, threads, knobs. Install a [kit](https://outprinted.com/kits) once, then ask for the part.
- **Leaves you the source.** A part is a folder of Python to read, edit and keep in Git. Export STEP, STL, 3MF, GLB, MJCF or a dimensioned drawing.

### Multi-part assemblies

<p align="center">
  <img src="docs/station-exploded.webp" width="49%" alt="CAD render of an espresso tamping station pulled apart: seven holders, two baseplates and two mats">
  <img src="docs/station-photo-16x9.webp" width="49%" alt="The same station printed, on a wooden shelf, holding two portafilters, two tampers, two funnels and a distribution tool">
</p>

<p align="center"><sub>Eleven pieces, sized from caliper readings of the tools they hold. Left, the CAD. Right, printed and in use. <a href="https://outprinted.com/p/88ZMudAyyk">Open the latest version</a></sub></p>

## Stage tabs: build, study and simulate

Every part gets stage tabs beside the model. Your agent declares assembly steps, studies, trials and loads in `main.py`, so they follow the sliders.

| Build it | Studies |
| :--- | :--- |
| ![Toy car on a workbench cutting mat in Build it, with four printed wheels queued to glue onto steel axles and a step checklist](docs/tab-build.webp) | ![Cross-section of a self-watering planter in the Watering study, showing water level, cotton wicks and a live chart of days between fills](docs/tab-study.webp) |
| Animated step-by-step making and assembly on a workbench, with print plates, bought hardware, tools and a checklist to tick off. | Live cross-sections and curves as one variable changes — water days, speaker bass boom, clearance — with limits marked on the cut. |

| Try it *(Labs beta)* | Stress test *(Labs beta)* |
| :--- | :--- |
| ![Toy car rolling into blocks on a playroom rug in Try it, with live speed, wheel turns and four physics trials](docs/tab-try.webp) | ![Wall bracket under a 240 N shelf load in Stress test, showing FEA stress map, 0.466 mm deflection and print-orientation interlayer ranking](docs/tab-stress.webp) |
| Push, tilt, drop or drive the part in [MuJoCo](https://mujoco.org) physics with real-weight props and live readouts. Rigid-body motion only — not a strength test. | Clamp faces, apply real forces and inspect linear-elastic FEA stress, bending and print-orientation interlayer strength. Homogeneous solid estimate, uncalibrated. |

**Build it** and **Studies** are on by default. Turn on **Simulations & FEA** in Settings → Labs to enable **Try it**, **Stress test**, `check_physics` and `check_load`.

## Good to know

- CAD, simulation and slicing are local. A cloud agent still sends your prompts, pictures and the files it reads to its provider.
- Your agent's Python runs as you, not in a sandbox. [SECURITY.md](SECURITY.md) says more.
- Usage counts are on by default and never include parts, files or prompts. [What it sends](docs/install.md#what-it-sends) has the switch.

[AGPL-3.0](LICENSE). What you design is yours.

# The runtime pack

The desktop app runs this app beside itself from runtime layers it keeps in
`~/.<id>/store/`, or, during development, from a pack built here. A pack holds
everything a part needs: Node, the server built for the desktop, the native
engine, Python with build123d, and OrcaSlicer.

```bash
pnpm pack:runtime key                    # the signing key, once (~/.config/runtime-signing)
pnpm pack:runtime                        # this system's pack, in .cache/runtime/<system>, tried
APP_SYSTEM=win-64 pnpm pack:runtime      # Windows x64's, on Linux, from what the setups cross-built
pnpm pack:runtime check <folder>         # check a pack or a signed release manifest directory
pnpm pack:runtime try <folder>           # start it and ask it what the desktop asks
pnpm pack:runtime sign <folder>          # sign manifest.json -> manifest.json.sig with the key
```

A pack is made on the system it is for, Linux x64 and Apple Silicon Macs,
except Windows x64's, which is made on Linux from what the setups cross-built
in `.cache/win-64` (`APP_SYSTEM=win-64`). It refuses an engine built from
other sources than the checkout's.

## What the machine must have

- **Linux:** glibc 2.38 or later (Ubuntu 24.04, Debian 13, Fedora 39 and
  later); for OrcaSlicer, the GTK 3, X11 and Wayland libraries of a Linux
  desktop; and the machine's fonts for a `Text()` in a font the pack does not
  ship.
- **macOS 12 or later:** nothing but the system; no Xcode or Command Line
  Tools.
- **Windows 10 or 11 x64:** nothing but the system; no administrator rights.

## A release's signature

A release publishes a single `app/manifest.json` that lists the layers with
each one's hash and size, signed with Ed25519 (`manifest.json.sig`). The
desktop app takes a manifest only when that signature verifies against the
public key it carries.

The key's private half is `~/.config/runtime-signing/manifest.key`, readable
by its owner alone, outside any checkout; its public half, `manifest.pub`
beside it, is the one the desktop app carries. It is made once: a key made
again would sign what no installed app accepts.

# print-agpl

A small program that answers what preparing a part for a 3D printer needs of
code ported from [OrcaSlicer](https://github.com/OrcaSlicer/OrcaSlicer),
which is licensed under the GNU Affero General Public License, version 3,
and so is this program ([LICENSE](LICENSE)). It is a program of its own:
whatever uses it runs it as a child process and talks to it only through
its stdin and stdout, as data. It reads no file and opens no connection.

Asked one request, it answers:

- **What OrcaSlicer says of a piece sliced with supports off**: "floating
  regions", "floating cantilever" or nothing, and where, for each piece
  asked, but for what the supports made with the piece, or the blanks laid
  into it while it prints, hold up ([support.cpp](support.cpp)).
- **A plate's layers**: the variable layer height profile OrcaSlicer's
  tool makes when Adaptive and then Smooth are pressed at their defaults,
  for the pieces on the plate, and the layers the slicer cuts of it, or of a
  profile given, or of the process's own layer height
  ([layers.cpp](layers.cpp)).
- **What is flushed between filaments**: the volume each nozzle flushes
  from each to each other ([purge.cpp](purge.cpp)).

The request and the answer are described at the top of
[main.cpp](main.cpp): a line of JSON, then the pieces' triangles as
float32s; the answer is JSON.

## Where each part came from

Each part is ported from OrcaSlicer v2.4.2, and says so in its header:

| Part | OrcaSlicer's source |
| --- | --- |
| [layers.cpp](layers.cpp): the variable profile | `src/libslic3r/SlicingAdaptive.cpp` (`layer_height_from_slope`, `SlicingAdaptive::next_layer_height`), `src/libslic3r/Slicing.cpp` (`layer_height_profile_adaptive`, `smooth_height_profile` and its Gaussian kernel, `LAYER_HEIGHT_CHANGE_STEP`) |
| [layers.cpp](layers.cpp): the layers the slicer cuts | `src/libslic3r/Slicing.cpp` (`generate_object_layers`, and the profile `layer_height_profile_from_ranges` makes of one layer height) |
| [support.cpp](support.cpp) | `src/libslic3r/PrintObject.cpp` (`is_support_necessary`), `src/libslic3r/Support/TreeSupport.cpp` (`detect_overhangs` with `check_support_necessity`) |
| [purge.cpp](purge.cpp) | `src/libslic3r/FlushVolCalc.cpp`, `src/libslic3r/FlushVolPredictor.cpp`, `src/slic3r/Utils/ColorSpaceConvert.cpp` (`RGB2HSV`), `src/slic3r/GUI/Plater.cpp` (`get_min_flush_volumes`), `src/OrcaSlicer.cpp` (the table) |

OrcaSlicer is based on Bambu Studio by Bambu Lab, which is based on
PrusaSlicer by Prusa Research, which is based on Slic3r by Alessandro
Ranellucci and the RepRap community; all four are licensed under the GNU
Affero General Public License, version 3. The
adaptive layer heights are based on the work of Florens Wasserfall, Norman
Hendrich and Jianwei Zhang, "Adaptive Slicing for the FDM Process
Revisited" (CASE 2017).

Upstream copyright notices (AGPL-3.0 §4): Copyright (C) 2026 OrcaSlicer Pte
Ltd and contributors (OrcaSlicer), Copyright (C) Bambu Lab (Bambu Studio),
Copyright (C) Prusa Research a.s. (PrusaSlicer), Copyright (C) Alessandro
Ranellucci and contributors (Slic3r), Copyright (C) 2026 Contributors to
print-agpl. What was modified, and when, each file's header says (§5(a)).

[main.cpp](main.cpp), which reads the request and writes the answer, and
the points a plate's profile is given (`with_point` in layers.cpp) are this
program's own.

## Building it

It needs a C++23 compiler and CMake 3.29 or later, and these libraries,
each under a permissive license:

- [Manifold](https://github.com/elalish/manifold) 3.5.4, with
  [Clipper2](https://github.com/AngusJohnson/Clipper2) at commit
  46f639177fe418f9689e8ddb74f08a870c71f5b4, its cross sections' polygons
  (Apache-2.0, Boost Software License);
- [oneTBB](https://github.com/uxlfoundation/oneTBB) 2021 or later
  (Apache-2.0);
- [RapidJSON](https://github.com/Tencent/rapidjson) (MIT).

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/where/the/libraries/are
cmake --build build
echo '{"threads":1,"meshes":[]}' | build/print-agpl
# {"supports":[],"plates":[],"purges":[]}
```

It is compiled with no fused multiply-add (`-ffp-contract=off`), so its
numbers are the same whichever machine it is built for. Built with Manifold
with its own threads off (`-DMANIFOLD_PAR=OFF`), the same piece is answered
the same each time; the layers of one piece are read side by side on
oneTBB's threads, as many as the request gives it.

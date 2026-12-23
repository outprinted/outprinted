# The app's own packages in a coding agent's scratch Python, as build_project has them: src/agent/python.ts installs it.
import importlib.machinery
import os
import sys


def _real(path):
    return os.path.normcase(os.path.realpath(path or os.getcwd()))


class _AppPackages:
    """Finds each package of the app's lock in the app's own site-packages, before any copy an environment made from
    the app's Python holds (a uv overlay, a script's environment, a package installed in the agents' venv), so a
    scratch script imports what a build does; says so, once, where a copy of another version is set aside."""

    def __init__(self, site, fonts, pinned):
        self.site = site
        self.fonts = fonts
        self.pinned = pinned
        self.told = set()

    def find_spec(self, name, path=None, target=None):
        if path is not None or name not in self.pinned:
            return None
        spec = importlib.machinery.PathFinder.find_spec(name, [self.site])
        if spec is None:
            return None
        self._set_aside(name)
        if name == "build123d":
            _as_built(spec, self.fonts)
        return spec

    def invalidate_caches(self):
        pass

    def _set_aside(self, name):
        if name in self.told:
            return
        self.told.add(name)
        site = _real(self.site)
        other = importlib.machinery.PathFinder.find_spec(name, [p for p in sys.path if _real(p) != site])
        if other is None or not other.origin or not os.path.isabs(other.origin):
            return
        held = os.path.dirname(os.path.dirname(other.origin) if other.submodule_search_locations else other.origin)
        dist, version = self.pinned[name]
        prefix = dist.replace("-", "_").lower() + "-"
        found = [entry for entry in _listed(held) if entry.lower().startswith(prefix) and entry.endswith(".dist-info")]
        theirs = found[0][len(prefix) : -len(".dist-info")] if found else None
        if theirs != version:
            sys.stderr.write(f"{name} is the app's own {version}, the one build_project builds with: the {theirs or 'other'} in {held} is not used.\n")


def _listed(folder):
    try:
        return os.listdir(folder)
    except OSError:
        return []


def _as_built(spec, fonts):
    """build123d as a build has it once it is imported: the fonts the app ships registered first, and the runner's
    fixes of its bugs (patches.py) installed. A fix that cannot be is said, and build123d imported without it."""
    run = spec.loader.exec_module

    def exec_module(module):
        run(module)
        try:
            import _app_patches

            _app_patches.register_shipped_fonts(fonts)
            _app_patches.install_build123d_fixes()
        except Exception as e:
            sys.stderr.write(f"build123d is imported without the fixes a build has: {e!r}\n")

    spec.loader.exec_module = exec_module


def install(site, fonts, pinned):
    """`pinned`: each top-level name of the lock's distributions, with its distribution's name and version. An
    environment without the app's site-packages (a script's) has them after its own, for the stand-ins a build has
    (setup.sh), which build123d imports."""
    sys.meta_path.insert(0, _AppPackages(site, fonts, pinned))
    if _real(site) not in {_real(p) for p in sys.path}:
        sys.path.append(site)

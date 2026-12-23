# Warm build123d daemon (src/engine/build/warm.ts): imports build123d, OCP, and the shipped
# Liberation fonts once, then is the engine's zygote for build123d's builds (engine/core/engine.hpp
# `zygote`), forking each where the engine says, with the limits it gives, and pausing, lifting and
# ending it as the engine says: on POSIX a child forked for the build (with subreaper orphan
# cleanup on Linux); on Windows, which has no fork, one of a pool of warm workers, each in a Job
# Object, which runs build after build and puts back between them what a build changed
# (`_serve_builds`). It connects to the engine at `engine` of what its starter sent as its first
# line, says {"ready": ms} on stdout once the engine takes it for the job's zygote, and ends, and
# every build with it, as that connection or its stdin closes.
import builtins
import collections
import contextvars
import ctypes
import gc
import importlib
import importlib.abc
import importlib.machinery
import importlib.util
import itertools
import json
import linecache
import locale
import logging
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import warnings

t0 = time.perf_counter()
# What its starter sent as its first line, which the bootstrap read (src/cad/build123d/run.ts `warm`, and on Windows `_Pool.spawn` below).
_init = globals()["_CAD_INIT"]
runner_src = _init["runner"]
modules_src = _init["modules"]
finishes_json = _init["finishes"]
fonts_dir = _init["fonts"]
worker_mode = bool(_init.get("worker"))

# Keep BLAS single-threaded so forked children never deadlock on parent thread pools.
for _var in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[_var] = "1"


def _load_code(src, filename):
    return compile(src, filename, "exec")


class _MemoryModuleLoader(importlib.abc.Loader):
    def __init__(self, name, src):
        self._name = name
        self._src = src

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        module.__file__ = f"<build123d/{self._name}.py>"
        exec(_load_code(self._src, module.__file__), module.__dict__)


class _RunnerPackageFinder(importlib.abc.MetaPathFinder):
    def __init__(self, modules_map):
        self._modules = modules_map

    def find_spec(self, fullname, path, target=None):
        if fullname == "_cad_runner":
            spec = importlib.machinery.ModuleSpec(fullname, None, is_package=True)
            spec.submodule_search_locations = []
            return spec
        if fullname.startswith("_cad_runner."):
            short = fullname[len("_cad_runner.") :]
            src = self._modules.get(short)
            if src is not None:
                return importlib.machinery.ModuleSpec(fullname, _MemoryModuleLoader(short, src))
        return None


def _load_runner_modules():
    """Pre-load bundled helper modules into `_cad_runner.*` so forked children share them."""
    sys.meta_path.insert(0, _RunnerPackageFinder(modules_src))
    for name in sorted(modules_src):
        importlib.import_module(f"_cad_runner.{name}")


def _warmup():
    import build123d
    import numpy  # noqa: F401
    import OCP  # noqa: F401
    from OCP.BinTools import BinTools  # noqa: F401
    from OCP.Bnd import Bnd_Box  # noqa: F401
    from OCP.BRep import BRep_Builder, BRep_Tool  # noqa: F401
    from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface  # noqa: F401
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse  # noqa: F401
    from OCP.BRepBndLib import BRepBndLib  # noqa: F401
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire, BRepBuilderAPI_NurbsConvert  # noqa: F401
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape  # noqa: F401
    from OCP.BRepGProp import BRepGProp  # noqa: F401
    from OCP.BRepMesh import BRepMesh_IncrementalMesh  # noqa: F401
    from OCP.BRepTools import BRepTools  # noqa: F401
    from OCP.GeomAbs import GeomAbs_SurfaceOfExtrusion  # noqa: F401
    from OCP.GeomAPI import GeomAPI_Interpolate  # noqa: F401
    from OCP.GProp import GProp_GProps  # noqa: F401
    from OCP.HLRAlgo import HLRAlgo_Projector  # noqa: F401
    from OCP.HLRBRep import HLRBRep_Algo, HLRBRep_HLRToShape  # noqa: F401
    from OCP.IMeshTools import IMeshTools_Parameters  # noqa: F401
    from OCP.TopExp import TopExp  # noqa: F401
    from OCP.TopLoc import TopLoc_Location  # noqa: F401
    from OCP.TopoDS import TopoDS, TopoDS_Iterator, TopoDS_Shape  # noqa: F401

    _load_runner_modules()
    from _cad_runner import letters, opcache, patches

    patches.register_shipped_fonts(fonts_dir)
    patches.install_build123d_fixes()
    # The rest of what a build installs once in its process (runner.py), installed in the one it is forked from
    # or runs in: build123d as every build then finds it is what a build must leave as it found it (`_library`).
    letters.install(build123d)
    opcache.install_patches()
    patches.install_warehouse_patches(opcache)


class _Pipe:
    """
    The engine's named pipe on Windows, read and written as a file is, opened for overlapped I/O: through a handle
    opened for synchronous I/O one call goes at a time, so a build's end said to the engine would wait for the
    engine's next frame, which the pool's thread waits to read.
    """

    def __init__(self, address):
        import _winapi

        self.w = _winapi
        late = time.monotonic() + 5
        while True:
            try:
                self.handle = _winapi.CreateFile(address, _winapi.GENERIC_READ | _winapi.GENERIC_WRITE, 0, _winapi.NULL, _winapi.OPEN_EXISTING, _winapi.FILE_FLAG_OVERLAPPED, _winapi.NULL)
                return
            except OSError as e:
                # Each of its instances taken by another connecting: the engine makes the next one, which another yet may take first.
                if getattr(e, "winerror", None) != _winapi.ERROR_PIPE_BUSY or time.monotonic() > late:
                    raise
                _winapi.WaitNamedPipe(address, 5000)

    def _done(self, ov, err):
        if err == self.w.ERROR_IO_PENDING:
            self.w.WaitForMultipleObjects([ov.event], False, self.w.INFINITE)
        return ov.GetOverlappedResult(True)[0]

    def read(self, n):
        try:
            ov, err = self.w.ReadFile(self.handle, n, overlapped=True)
            self._done(ov, err)
            return bytes(ov.getbuffer())
        except OSError:
            return b""

    def write(self, data):
        ov, err = self.w.WriteFile(self.handle, bytes(data), overlapped=True)
        return self._done(ov, err)


def _connect(address):
    """
    The engine at `address`, as its zygote for `job` (engine.hpp): its named pipe on Windows (`_Pipe`), its Unix
    socket elsewhere, its bytes unbuffered both ways; None where the engine is gone or took it for no zygote.
    """
    try:
        if address.startswith("\\\\.\\pipe\\"):
            engine = _Pipe(address)
        else:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.connect(address)
            engine = sock.makefile("rwb", buffering=0)
            sock.close()
        _send(engine, {"zygote": _init["job"]})
        # Its hello first, then its answer: the engine forks none of the job's children here before that.
        while True:
            head, _ = _read_frame(engine)
            if head is None or head.get("zygote") is True:
                return engine if head is not None else None
    except OSError:
        return None


def _send(engine, head, body=b""):
    """A frame to the engine (engine/core/frames.hpp): its JSON head's length, big-endian, the head, and its body."""
    text = json.dumps(head, separators=(",", ":")).encode("utf-8")
    data = memoryview(len(text).to_bytes(4, "big") + text + body)
    while data:
        data = data[engine.write(data) :]


def _tell(engine, head):
    """A frame to the engine where it is still there: where it went, that is read as its connection's end, which ends every build and the daemon."""
    try:
        _send(engine, head)
    except OSError:
        pass


def _read_exact(engine, n):
    got = b""
    while len(got) < n:
        chunk = engine.read(n - len(got))
        if not chunk:
            return None
        got += chunk
    return got


def _read_frame(engine):
    """The engine's next frame, head and body, waiting for it; (None, None) once the engine is gone."""
    size = _read_exact(engine, 4)
    head = size is not None and _read_exact(engine, int.from_bytes(size, "big"))
    if not head:
        return None, None
    head = json.loads(head)
    body = _read_exact(engine, head["size"]) if head.get("size") else b""
    return (None, None) if body is None else (head, body)


def _build_of(head, body):
    """What a build is asked with (src/engine/build/warm.ts): its job's first argument, as values (values.ts: a JSON text's length, big-endian, the text), and where it says what it says."""
    n = int.from_bytes(body[:4], "big")
    request = json.loads(body[4 : 4 + n])[0]
    request["said"] = head.get("said") or os.devnull
    return request


class _Ended(BaseException):
    """What ends a build and not its process (`_Ending`): a BaseException, which a program's `except Exception` lets by."""


class _Ending:
    """
    How a build ends in a worker that runs the next one: runner.py's `done` ends the build alone (_Ended), and its
    status is the first `done` names, as the process's would be. A clean end is one `done` that nothing handled on
    its way out; a worker runs no other build after one that ran on past its end (`_serve_builds`).
    """

    def __init__(self):
        self.codes = []
        self.clean = False
        self.status = 1

    def __call__(self, code):
        self.codes.append(code)
        raise _Ended


def _exec_runner(runner_code, request, ending=None):
    """
    Run one build in this process, the one place every build runs. It ends the process with the build's status
    (os._exit), as a child forked for the build ends; with `ending`, in a Windows worker that runs the next build,
    it ends the build alone, and returns.
    """
    status = 1
    nonce = request.pop("nonce", "")
    fallback_fd = os.dup(2)
    os.set_inheritable(fallback_fd, False)
    try:
        os.chdir(request["dir"])
        keep_env = {}
        if sys.platform == "win32":
            for k in ("SystemRoot", "windir", "SystemDrive", "TEMP", "TMP", "ProgramData", "PATH"):
                if k in os.environ:
                    keep_env[k] = os.environ[k]
        os.environ.clear()
        os.environ.update(keep_env)
        os.environ["HOME"] = request["home"]
        os.environ["OPENBLAS_NUM_THREADS"] = "1"
        mode = next((m for m in ("step", "svg", "guide", "vxpart", "sources") if request["out"].endswith(f".{m}")), "")
        sys.argv = ["-c", request["main"], request["out"], finishes_json, fonts_dir, request.get("cache", ""), mode, request.get("project", "")]
        exec(runner_code, {"__name__": "__main__", "_cad_proto_nonce": nonce, "_cad_end": ending or os._exit})
        status = 0
    except _Ended:
        ending.clean = len(ending.codes) == 1
    except SystemExit as e:
        status = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    except BaseException:
        # What fails past a build's end is not the build's to say, as nothing is after its process's end.
        if not (ending and ending.codes):
            try:
                prefix = f"[{nonce}] " if nonce else ""
                tb = "".join(f"{prefix}{line}\n" for line in traceback.format_exc().splitlines())
                os.write(fallback_fd, ("\n" + tb if prefix else tb).encode("utf-8", "replace"))
            except OSError:
                pass
    finally:
        try:
            os.close(fallback_fd)
        except OSError:
            pass
        sys.stderr.flush()
        if ending is None:
            os._exit(status)
    ending.status = ending.codes[0] if ending.codes else status


_CACHE_MAX_BYTES = 512 * 1024 * 1024
_CACHE_TARGET_BYTES = 384 * 1024 * 1024
_sweep_counts = {}


def _maybe_sweep_cache(cache_dir):
    """Bound the on-disk operation/mesh cache by mtime LRU every 64 completed builds."""
    if not cache_dir or not os.path.isdir(cache_dir):
        return
    n = _sweep_counts.get(cache_dir, 0) + 1
    _sweep_counts[cache_dir] = n
    if n % 64 != 0:
        return
    now = time.time()
    entries = []
    total = 0
    # os.walk passes over a folder it cannot read, as the stat and unlink below pass over a file another build moved.
    for root_dir, _, files in os.walk(cache_dir):
        for name in files:
            path = os.path.join(root_dir, name)
            try:
                st = os.stat(path)
            except OSError:
                continue
            if ".tmp." in name:
                if now - st.st_mtime > 300:
                    try:
                        os.unlink(path)
                    except OSError:
                        pass
                continue
            entries.append((st.st_mtime, st.st_size, path))
            total += st.st_size
    if total <= _CACHE_MAX_BYTES:
        return
    entries.sort()
    for _, size, path in entries:
        if total <= _CACHE_TARGET_BYTES:
            break
        try:
            os.unlink(path)
            total -= size
        except OSError:
            pass


# ----------------------------------------------------------------- Windows --

# A worker runs no build after one that left it holding more memory than this beyond the 300 MB it holds warm: one
# worker held at most 70 MB more over 220 builds of 11 projects from the op cache, and 210 MB more, up and down, over
# 54 built afresh. Nor after this many, for what neither that nor `_Between.kept` sees build up, at the cost of one
# worker started anew (about 2 s) per as many builds.
_MOST_GROWTH = 512 * 1024 * 1024
_MOST_BUILDS = 100
# The workers a pool keeps warm, built for or not.
_WORKERS = max(1, min(2, (os.cpu_count() or 2) // 4))
# A build waits this long, s, for a busy worker before one more is started for it, which takes about 2 s to import
# build123d: a burst of builds a cached rebuild each is over before then, and one of slower builds gains workers.
_WAIT_FOR_BUSY = 0.5
# A worker past the pool's size is let go after this long, s, unused: each holds 300 to 500 MB, and a sweep's next
# burst of builds (src/cad/checks) comes within it.
_KEEP_EXTRA = 60.0

_GONE = object()


def _kernel32():
    """kernel32, its calls typed for the 64-bit handles they take, apart from any a program loads."""
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    handle, u32 = ctypes.c_void_p, ctypes.c_uint32
    k.CreateFileW.restype = handle
    k.CreateFileW.argtypes = [ctypes.c_wchar_p, u32, u32, handle, u32, u32, handle]
    k.CloseHandle.argtypes = [handle]
    k.GetCurrentProcess.restype = handle
    k.K32GetProcessMemoryInfo.argtypes = [handle, handle, u32]
    k.CreateJobObjectW.restype = handle
    k.SetInformationJobObject.argtypes = [handle, ctypes.c_int, handle, u32]
    k.QueryInformationJobObject.argtypes = [handle, ctypes.c_int, handle, u32, handle]
    k.AssignProcessToJobObject.argtypes = [handle, handle]
    k.TerminateJobObject.argtypes = [handle, u32]
    k.SetPriorityClass.argtypes = [handle, u32]
    k.OpenProcess.restype = handle
    k.OpenProcess.argtypes = [u32, ctypes.c_int, u32]
    return k


def _private_bytes(kernel32):
    """The memory this process holds for itself (its commit charge), bytes."""

    class PROCESS_MEMORY_COUNTERS_EX(ctypes.Structure):
        _fields_ = [("cb", ctypes.c_uint32), ("PageFaultCount", ctypes.c_uint32)] + [
            (n, ctypes.c_size_t)
            for n in ("PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage", "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage", "PrivateUsage")
        ]

    counters = PROCESS_MEMORY_COUNTERS_EX()
    counters.cb = ctypes.sizeof(counters)
    kernel32.K32GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb)
    return counters.PrivateUsage


def _open_in(folder, kernel32):
    """
    Whether a file under the run's `folder` is held open where Windows removes no file, as Python's open() holds
    one: Node removes the folder as soon as the build is answered, and a file a build left open stays open in a
    worker that runs on.
    """
    DELETE, SHARE_ALL, OPEN_EXISTING, ERROR_SHARING_VIOLATION = 0x10000, 0x7, 3, 32
    invalid = ctypes.c_void_p(-1).value
    for root, _, files in os.walk(folder):
        for name in files:
            handle = kernel32.CreateFileW(os.path.join(root, name), DELETE, SHARE_ALL, None, OPEN_EXISTING, 0, None)
            if handle in (None, invalid):
                if ctypes.get_last_error() == ERROR_SHARING_VIOLATION:
                    return True
                continue
            kernel32.CloseHandle(handle)
    return False


def _library():
    """
    What a program could change of what every build in the process finds, which a build must leave as it found
    it: build123d's names and its classes' members, and how its loggers and the root logger are set up. Taken once
    the worker is warm, all a build installs once in its process installed (`_warmup`), and after each build.
    """
    seen = {}
    for name, module in list(sys.modules.items()):
        if name != "build123d" and not name.startswith("build123d."):
            continue
        for key, value in list(vars(module).items()):
            # Which warnings a build was told, which Python keeps there: put back with the filters (`_serve_builds`).
            if key == "__warningregistry__":
                continue
            seen[name, key] = value
            if isinstance(value, type) and value.__module__ == name:
                for member, held in list(vars(value).items()):
                    # What Python adds to a class of its own accord the first time it is copied (copyreg) or its
                    # annotations are read, as a build that misses the op cache first does: no program's change.
                    if member not in ("__slotnames__", "__annotations__"):
                        seen[name, key, member] = held
    for name, logger in [("", logging.root), *list(logging.root.manager.loggerDict.items())]:
        if isinstance(logger, logging.Logger) and (name in ("", "build123d") or name.startswith("build123d.")):
            seen["logger", name] = (logger.level, logger.disabled, logger.propagate, tuple(logger.handlers))
    seen["logging"] = logging.root.manager.disable
    return seen


def _changed(before, after):
    """Whether `after` is not `before` (`_library`): a value put in the place of another, though equal to it, is the same only where it is a plain value."""
    plain = (int, float, str, bytes, bool, tuple, type(None))
    if before.keys() != after.keys():
        return True
    for key, value in before.items():
        now = after[key]
        if now is not value and not (type(now) is type(value) and type(value) in plain and now == value):
            return True
    return False


def _compiled(module):
    """Whether `module` is compiled for Python, which Python cannot take out of a process."""
    return str(getattr(module, "__file__", None) or "").endswith(tuple(importlib.machinery.EXTENSION_SUFFIXES))


def _put_back(mapping, items):
    """`mapping` as `items` again, changing only what differs."""
    for key in [k for k in mapping if k not in items]:
        del mapping[key]
    for key, value in items.items():
        if mapping.get(key, _GONE) is not value:
            mapping[key] = value


class _Between:
    """
    What a worker is between builds, taken once it is warm and put back after each build: what a child forked for
    a build gets from its daemon, as far as Python can put it back. What it cannot, a build is checked for (`kept`).
    """

    def __init__(self):
        self.cwd = os.getcwd()
        self.environ = dict(os.environ)
        self.argv = sys.argv[:]
        self.lists = [(sys.path, sys.path[:]), (sys.meta_path, sys.meta_path[:]), (sys.path_hooks, sys.path_hooks[:])]
        self.importers = (sys.path_importer_cache, dict(sys.path_importer_cache))
        self.modules = dict(sys.modules)
        self.builtins = dict(vars(builtins))
        self.streams = (sys.stdin, sys.stdout, sys.stderr)
        self.recursion = sys.getrecursionlimit()
        self.switching = sys.getswitchinterval()
        self.traced = (sys.gettrace(), sys.getprofile())
        self.collecting = (gc.isenabled(), gc.get_threshold())
        self.umask = os.umask(0)
        os.umask(self.umask)
        self.locale = locale.setlocale(locale.LC_ALL)
        self.threads = set(threading.enumerate())
        self.library = _library()

    def restore(self):
        """Put back what a build changed of the worker: its folder, environment and arguments, where Python imports
        from and what it imported, Python's builtins and streams, how it recurses, switches threads, traces and
        collects, the permissions it makes files with, and its locale."""
        os.chdir(self.cwd)
        _put_back(os.environ, self.environ)
        sys.argv = self.argv[:]
        sys.path, sys.meta_path, sys.path_hooks = (held for held, _ in self.lists)
        for held, items in self.lists:
            held[:] = items
        sys.path_importer_cache = self.importers[0]
        _put_back(sys.path_importer_cache, self.importers[1])
        # The modules a build imported go, as they would with its process: the next build imports its project's
        # files as they are then. A library with a module compiled for Python stays whole, as it was imported.
        added = {}
        for name in [n for n in sys.modules if n not in self.modules]:
            added.setdefault(name.partition(".")[0], []).append(name)
        for names in added.values():
            if not any(_compiled(sys.modules[n]) for n in names):
                for name in names:
                    del sys.modules[name]
        for name, module in self.modules.items():
            if sys.modules.get(name, _GONE) is not module:
                sys.modules[name] = module
        _put_back(vars(builtins), self.builtins)
        sys.stdin, sys.stdout, sys.stderr = self.streams
        sys.setrecursionlimit(self.recursion)
        sys.setswitchinterval(self.switching)
        sys.settrace(self.traced[0])
        sys.setprofile(self.traced[1])
        (gc.enable if self.collecting[0] else gc.disable)()
        gc.set_threshold(*self.collecting[1])
        os.umask(self.umask)
        if locale.setlocale(locale.LC_ALL) != self.locale:
            locale.setlocale(locale.LC_ALL, self.locale)
        linecache.clearcache()

    def kept(self):
        """Whether the build left nothing `restore` cannot put back: no thread it started runs on, and it changed nothing of the library (`_library`)."""
        return set(threading.enumerate()) <= self.threads and not _changed(self.library, _library())


def _serve_builds():
    """
    A Windows worker (`_Pool`): imports build123d once, then runs build after build, answering each with its
    status. After one it cannot run another after, it ends with that status instead, as a worker that ran one build
    would: the worker's last (_MOST_BUILDS), one that did not end cleanly (`_Ending`), one that left behind what
    the next must not find and cannot be put back (`_Between.kept`), one past its memory (_MOST_GROWTH), or one
    that left a file open in its run's folder. Its Job Object ends what it started as it ends (`_Pool.run`).
    """
    kernel32 = _kernel32()
    runner_code = _load_code(runner_src, "<runner>")
    _warmup()
    # The manager's requests and answers keep to descriptors of their own, opened before 0 is closed: the manager
    # sends a request only once the worker says it is ready, so sys.stdin, which read the init line, holds nothing
    # past it. A build has 0, 1 and 2 as a process of its own would.
    requests = os.fdopen(os.dup(0), "rb")
    answers = os.fdopen(os.dup(1), "wb", buffering=0)
    nothing = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(nothing, fd)
    between = _Between()
    warm = _private_bytes(kernel32)
    # The warm heap collected now and set apart: the collection after each build walks only what the build left.
    gc.collect()
    gc.freeze()
    answers.write(b"ready\n")
    for built in itertools.count(1):
        line = requests.readline()
        if not line:
            os._exit(0)
        request = json.loads(line)
        said = os.open(request["said"], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.dup2(said, 2)
        os.close(said)
        ending = _Ending()
        # What a build sets of warnings and of context variables (build123d's builders, numpy's error handling)
        # is its own, put back as it ends, as a forked child's would end with it.
        with warnings.catch_warnings():
            contextvars.copy_context().run(_exec_runner, runner_code, request, ending)
        os.dup2(nothing, 2)
        try:
            between.restore()
            gc.collect()
            kept = ending.clean and built < _MOST_BUILDS and between.kept() and _private_bytes(kernel32) - warm < _MOST_GROWTH and not _open_in(request["dir"], kernel32)
        except Exception:
            kept = False
        if not kept:
            os._exit(ending.status)
        answers.write(b"%d\n" % ending.status)


class _Pool:
    """
    Builds on Windows, which has no fork: each runs in one of a pool of warm workers (`_serve_builds`), each in a
    Job Object of its own, which ends whatever its worker started as the worker ends. The pool keeps _WORKERS workers
    and starts more for builds that wait on busy ones (_WAIT_FOR_BUSY), letting go of those long unused
    (_KEEP_EXTRA); a worker that ends with its build is replaced. While a build made ahead runs a worker is kept
    free, so a build someone asks for never waits behind it. The engine says when each build starts, at what
    priority, held to what time, and when it is suspended (engine.hpp `zygote`); a build is
    `{"task", "idle", "paused", "processor", "request"}`, the first two flags as the engine last said them, whether it waits for
    a worker or runs in one.
    """

    BELOW_NORMAL, NORMAL = 0x4000, 0x20

    def __init__(self):
        self.kernel32 = _kernel32()
        self.ntdll = ctypes.WinDLL("ntdll") if sys.platform == "win32" else None
        # Reentrant, as a worker is ended (`kill`) both with it held and without.
        self.lock = threading.Condition(threading.RLock())
        self.out_lock = threading.Lock()
        self.engine = None
        self.idle = []  # workers ready for a build, the one freed last last
        self.waiting = collections.deque()  # (when it came, build) of builds no worker was free for yet
        self.running = {}  # task -> worker
        self.starting = 0
        self.closing = False
        self.ahead = float("-inf")  # when a build made ahead last ended

    def answer(self, msg):
        with self.out_lock:
            _tell(self.engine, msg)

    def make_job(self):
        job = self.kernel32.CreateJobObjectW(None, None)
        self.limit(job)
        return job

    def limit(self, job, processor=0):
        """
        A worker's Job Object's limits: what the worker started ends with it, and a worker that crashes ends then, as
        the engine's own children do (engine/platform/windows/ahead.cpp), not waiting on a crash dialog nobody sees
        until its build's time is up; and for a build made ahead, `processor` s of user time from now, past which the
        system ends the worker, as the engine holds its own children (ahead.cpp `give`). Setting it counts that time
        over, from the build's start, in a worker that ran others before it.
        """

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount", "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

        class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", ctypes.c_uint32),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", ctypes.c_uint32),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", ctypes.c_uint32),
                ("SchedulingClass", ctypes.c_uint32),
            ]

        class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        if not job:
            return
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_JOB_TIME, JobObjectExtendedLimitInformation = 0x2000, 0x400, 0x4, 9
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION | (JOB_OBJECT_LIMIT_JOB_TIME if processor else 0)
        info.BasicLimitInformation.PerJobUserTimeLimit = processor * 10_000_000
        self.kernel32.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info))

    def processes(self, worker):
        """How many processes run in `worker`'s Job Object: the worker, the console host Windows starts beside it, and any its build started that outlived it."""

        class JOBOBJECT_BASIC_ACCOUNTING_INFORMATION(ctypes.Structure):
            _fields_ = [(n, ctypes.c_int64) for n in ("TotalUserTime", "TotalKernelTime", "ThisPeriodTotalUserTime", "ThisPeriodTotalKernelTime")] + [
                (n, ctypes.c_uint32) for n in ("TotalPageFaultCount", "TotalProcesses", "ActiveProcesses", "TotalTerminatedProcesses")
            ]

        info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION()
        JobObjectBasicAccountingInformation = 1
        with self.lock:
            job = worker["job"]
            if not job or not self.kernel32.QueryInformationJobObject(job, JobObjectBasicAccountingInformation, ctypes.byref(info), ctypes.sizeof(info), None):
                return 0
        return info.ActiveProcesses

    def spawn(self):
        CREATE_NO_WINDOW = 0x08000000
        job = self.make_job()
        proc = subprocess.Popen([sys.executable, *_init["args"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW)
        if job:
            self.kernel32.AssignProcessToJobObject(job, int(proc._handle))
        try:
            proc.stdin.write((json.dumps({**_init, "worker": True}, separators=(",", ":")) + "\n").encode("utf-8"))
            proc.stdin.flush()
        except OSError:
            pass
        return {"proc": proc, "job": job, "killed": False, "since": 0.0, "processes": 0, "build": None}

    def kill(self, worker):
        # The job handle swapped out under the lock, so a cancel, an end and shutdown never close it twice.
        with self.lock:
            job, worker["job"] = worker["job"], None
        if job:
            try:
                self.kernel32.TerminateJobObject(job, 1)
            except Exception:
                pass
            try:
                self.kernel32.CloseHandle(job)
            except Exception:
                pass
        try:
            worker["proc"].kill()
        except Exception:
            pass

    def alive(self):
        return len(self.idle) + len(self.running) + self.starting

    def start(self):
        """One more worker, which joins the idle ones once it has imported build123d. Called with the lock held."""
        self.starting += 1
        threading.Thread(target=self.come, daemon=True).start()

    def come(self):
        worker = lost = None
        try:
            worker = self.spawn()
            ready = worker["proc"].stdout.readline().strip() == b"ready"
        except OSError:
            ready = False
        with self.lock:
            self.starting -= 1
            if ready and not self.closing:
                worker["since"] = time.monotonic()
                worker["processes"] = self.processes(worker)
                self.idle.append(worker)
                worker = None
            elif not ready:
                # A worker that does not start fails the build it would have taken, as a build whose own worker did not.
                lost = self.take()
            self.lock.notify_all()
        if worker:
            self.kill(worker)
        if lost:
            self.answer({"ended": lost["task"], "code": 1, "signal": 0})

    def take(self):
        """
        The waiting build that runs next, taken from those that wait, or None: one asked for before one made ahead, and
        none the engine stopped, which would keep a worker from the asked build it was stopped for. Called with the lock held.
        """
        entry = min((entry for entry in self.waiting if not entry[1]["paused"]), key=lambda entry: entry[1]["idle"], default=None)
        if entry is None:
            return None
        self.waiting.remove(entry)
        return entry[1]

    def prioritize(self, worker, idle):
        """A build nobody waits on runs below normal priority, and one someone waits on as asked. Called with the lock held."""
        try:
            self.kernel32.SetPriorityClass(int(worker["proc"]._handle), self.BELOW_NORMAL if idle else self.NORMAL)
        except Exception:
            pass

    def suspend(self, worker, paused):
        """
        Every process in the worker's Job Object stopped where it is, or let go on, as the engine stops its own children
        (engine/platform/windows/ahead.cpp): a build made ahead, while asked work runs (engine.hpp `pause`). Called with
        the lock held; the worker is let go on before it takes another build (`run`).
        """

        class JOBOBJECT_BASIC_PROCESS_ID_LIST(ctypes.Structure):
            _fields_ = [("NumberOfAssignedProcesses", ctypes.c_uint32), ("NumberOfProcessIdsInList", ctypes.c_uint32), ("ProcessIdList", ctypes.c_size_t * 64)]

        PROCESS_SUSPEND_RESUME, JobObjectBasicProcessIdList = 0x0800, 3
        listed = JOBOBJECT_BASIC_PROCESS_ID_LIST()
        try:
            if not worker["job"] or not self.kernel32.QueryInformationJobObject(worker["job"], JobObjectBasicProcessIdList, ctypes.byref(listed), ctypes.sizeof(listed), None):
                return
            for pid in listed.ProcessIdList[: listed.NumberOfProcessIdsInList]:
                process = self.kernel32.OpenProcess(PROCESS_SUSPEND_RESUME, False, pid)
                if process:
                    (self.ntdll.NtSuspendProcess if paused else self.ntdll.NtResumeProcess)(ctypes.c_void_p(process))
                    self.kernel32.CloseHandle(process)
        except Exception:
            pass

    def run(self, worker, build):
        """Hand the build to the worker and answer it with its status: the worker answers, and runs the next build, or ends with it."""
        proc = worker["proc"]
        try:
            proc.stdin.write((json.dumps(build["request"]) + "\n").encode("utf-8"))
            proc.stdin.flush()
        except OSError:
            # A worker that ended as it waited for a build, which waits for another.
            with self.lock:
                self.running.pop(build["task"], None)
                if not worker["killed"]:
                    self.waiting.appendleft((time.monotonic() - _WAIT_FOR_BUSY, build))
                self.lock.notify_all()
            self.kill(worker)
            if worker["killed"]:
                self.answer({"ended": build["task"], "code": 1, "signal": 0})
            return
        self.answer({"forked": build["task"], "pid": proc.pid})
        try:
            line = proc.stdout.readline()
        except OSError:
            line = b""
        try:
            code = int(line) if line.strip() else None
        except ValueError:
            code = None
        with self.lock:
            self.running.pop(build["task"], None)
            if build["idle"]:
                self.ahead = time.monotonic()
            # A process the build started that runs on after it is ended with its worker, by their Job Object.
            kept = code is not None and not worker["killed"] and not self.closing and self.processes(worker) <= worker["processes"]
            if kept:
                if build["paused"]:
                    self.suspend(worker, False)
                self.limit(worker["job"])
                worker["since"] = time.monotonic()
                self.idle.append(worker)
            self.lock.notify_all()
        if not kept:
            # Ended before the build is answered: Node removes the run's folder at once, and Windows no file open.
            if code is None:
                code = proc.wait()
            self.kill(worker)
            proc.wait()
        self.answer({"ended": build["task"], "code": code, "signal": 0})
        _maybe_sweep_cache(build["request"].get("cache", ""))

    def tend(self):
        """Hand each waiting build to an idle worker; start workers for builds that waited long, to keep the pool's size, and to keep one free while a build made ahead runs; and let go of extra ones long unused."""
        with self.lock:
            while not self.closing:
                now = time.monotonic()
                while self.idle and (build := self.take()):
                    worker = self.idle.pop()
                    worker["build"] = build
                    self.running[build["task"]] = worker
                    self.prioritize(worker, build["idle"])
                    self.limit(worker["job"], build["processor"])
                    threading.Thread(target=self.run, args=(worker, build), daemon=True).start()
                waiting = [came for came, build in self.waiting if not build["paused"]]
                late = sum(1 for came in waiting if now - came >= _WAIT_FOR_BUSY)
                # The worker kept free while builds are made ahead is kept on between them, which come one by one.
                ahead = any(worker["build"]["idle"] for worker in self.running.values())
                keep = _WORKERS + int(ahead or now - self.ahead < _KEEP_EXTRA)
                for _ in range(max(_WORKERS - self.alive(), late - self.starting, int(ahead) - len(self.idle) - self.starting)):
                    self.start()
                while self.idle and self.alive() > keep and now - self.idle[0]["since"] >= _KEEP_EXTRA:
                    self.kill(self.idle.pop(0))
                due = [came + _WAIT_FOR_BUSY for came in waiting if now - came < _WAIT_FOR_BUSY]
                if self.idle and self.alive() > keep:
                    due.append(self.idle[0]["since"] + _KEEP_EXTRA)
                if not ahead and now - self.ahead < _KEEP_EXTRA:
                    due.append(self.ahead + _KEEP_EXTRA)
                self.lock.wait(max(0.0, min(due) - now) if due else None)

    def asked(self, head, body):
        lost = None
        with self.lock:
            if "fork" in head:
                self.waiting.append((time.monotonic(), {"task": head["fork"], "idle": bool(head.get("idle")), "paused": False, "processor": head.get("processor") or 0, "request": _build_of(head, body)}))
            elif "kill" in head:
                worker = self.running.get(head["kill"])
                if worker is not None:
                    worker["killed"] = True
                    self.kill(worker)
                lost = next((build for _, build in self.waiting if build["task"] == head["kill"]), None)
                self.waiting = collections.deque(entry for entry in self.waiting if entry[1] is not lost)
            else:
                # Kept with the build, which may wait for a worker still, or again where the one it was handed to had ended (`run`).
                said = next((said for said in ("pause", "resume", "lift", "drop") if said in head), None)
                worker = self.running.get(head.get(said))
                build = worker["build"] if worker else next((build for _, build in self.waiting if build["task"] == head.get(said)), None)
                if build is None:
                    return
                if said in ("pause", "resume"):
                    build["paused"] = said == "pause"
                    if worker:
                        self.suspend(worker, build["paused"])
                else:
                    build["idle"] = said == "drop"
                    if worker:
                        self.prioritize(worker, build["idle"])
            self.lock.notify_all()
        if lost:
            self.answer({"ended": lost["task"], "code": 1, "signal": 0})

    def serve(self):
        with self.lock:
            # The first worker warm before the daemon says it is ready, so the first build need not wait on one.
            self.start()
            while not self.idle and self.starting:
                self.lock.wait()
            if not self.idle:
                sys.stderr.write("warm worker failed to start\n")
                os._exit(1)
        self.engine = _connect(_init["engine"])
        if self.engine is None:
            sys.stderr.write("the engine was gone before it took the daemon for its zygote\n")
            os._exit(1)
        sys.stdout.write(json.dumps({"ready": round((time.perf_counter() - t0) * 1000)}) + "\n")
        sys.stdout.flush()
        threading.Thread(target=self.tend, daemon=True).start()
        # Its starter gone, as the engine is: either ends it.
        threading.Thread(target=lambda: (sys.stdin.read(), self.end()), daemon=True).start()
        while True:
            try:
                head, body = _read_frame(self.engine)
            except (OSError, ValueError):
                head = None
            if head is None:
                break
            self.asked(head, body)
        self.end()

    def end(self):
        """Every worker ended, and the pool: what each build started ends with its worker's Job Object."""
        with self.lock:
            self.closing = True
            ending = [*self.running.values(), *self.idle]
        for worker in ending:
            self.kill(worker)
        os._exit(0)


# What is above starts nothing: src/cad/build123d/workers.test.ts runs a pool of Windows workers from it on any
# system, with Windows' own calls stood in for.
if sys.platform == "win32":
    if worker_mode:
        _serve_builds()
    else:
        _Pool().serve()
    os._exit(0)

# ------------------------------------------------------------------- POSIX --

import resource  # noqa: E402
import selectors  # noqa: E402

runner = _load_code(runner_src, "<runner>")
_warmup()

if os.path.isdir("/proc/self/task"):
    threads = len(os.listdir("/proc/self/task"))
    if threads != 1:
        sys.stderr.write(f"build123d started {threads - 1} threads as it was imported, and a build forked from it would wait on them: it is not kept running\n")
        sys.exit(1)

engine = _connect(_init["engine"])
if engine is None:
    sys.stderr.write("the engine was gone before it took the daemon for its zygote\n")
    sys.exit(1)

woken, wake = os.pipe()
os.set_blocking(wake, False)
signal.set_wakeup_fd(wake)
# Each said in `woken` by its number alone, and acted on by the loop below: never between a build's fork and its being known, nor while one is reaped.
for _sig in (signal.SIGCHLD, signal.SIGTERM):
    signal.signal(_sig, lambda *_: None)

daemon = os.getpid()
running = {}  # supervisor pid -> (task, cache_dir)
builds = {}  # task -> supervisor pid
ending = {}  # supervisor pid of a build told to end -> when it is ended outright where it has not ended by then (`kill_build`)

# How long a build told to end has to sweep what it started, s: past it, its group is ended outright.
_END_GRACE = 1.5


def _set_subreaper():
    if sys.platform.startswith("linux"):
        try:
            libc = ctypes.CDLL("libc.so.6")
            PR_SET_CHILD_SUBREAPER = 36
            libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
        except Exception:
            pass


def _set_pdeathsig():
    if sys.platform.startswith("linux"):
        try:
            libc = ctypes.CDLL("libc.so.6")
            PR_SET_PDEATHSIG = 1
            libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
        except Exception:
            pass


def _kill_descendants_linux():
    """Kill every direct/adopted child of this subreaper (including setsid() orphans)."""
    if not sys.platform.startswith("linux"):
        return
    for _ in range(32):
        pids = set()
        try:
            for tid in os.listdir("/proc/self/task"):
                try:
                    with open(f"/proc/self/task/{tid}/children") as f:
                        for tok in f.read().split():
                            pids.add(int(tok))
                except OSError:
                    pass
        except OSError:
            break
        if not pids:
            break
        for p in pids:
            try:
                pg = os.getpgid(p)
                if pg != os.getpgrp():
                    os.killpg(pg, signal.SIGKILL)
            except OSError:
                pass
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
        while True:
            try:
                wpid, _ = os.waitpid(-1, os.WNOHANG)
                if wpid == 0:
                    break
            except ChildProcessError:
                break
        time.sleep(0.01)


def _held_to(limits):
    """
    The limits the engine gives the build (engine.hpp `zygote`), set as it sets them in a child of its own
    (engine/platform/posix/platform.cpp apply_child_limits, and become_child on each system).
    """
    files, processor = limits.get("files"), limits.get("processor")
    held = []
    if files:
        held.append(lambda: resource.setrlimit(resource.RLIMIT_FSIZE, (files, files)))
    if limits.get("nice"):
        held.append(lambda: os.setpriority(os.PRIO_PROCESS, 0, limits["nice"]))
    if processor:
        # SIGXCPU at it, which ends it; SIGKILL a second on where the system sends one.
        held.append(lambda: resource.setrlimit(resource.RLIMIT_CPU, (processor, processor + 1)))
        held.append(lambda: resource.setrlimit(resource.RLIMIT_CORE, (0, 0)))
    if limits.get("idle") and sys.platform.startswith("linux"):
        # Before any thread of it: those it starts are idle too. And the first the kernel ends where memory runs out.
        def _set_oom_adj():
            with open("/proc/self/oom_score_adj", "w", encoding="ascii") as _f:
                _f.write("1000")

        held.append(lambda: os.sched_setscheduler(0, os.SCHED_IDLE, os.sched_param(0)))
        held.append(_set_oom_adj)
    elif limits.get("idle") and sys.platform == "darwin":
        held.append(lambda: os.setpriority(os.PRIO_DARWIN_PROCESS, 0, os.PRIO_DARWIN_BG))
    for hold in held:
        try:
            hold()
        except (ValueError, OSError):
            pass


def _run_child(request, limits, own):
    """Supervisor child: owns its process group + Linux subreaper, runs worker, cleans all orphans; `own` closed once it is its own (`asked`)."""
    signal.set_wakeup_fd(-1)
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    # It ends with the daemon, as the engine's own children end with its zygote: stopped where it stands, it would
    # outlive a daemon killed outright with no one to let it go. macOS has no PDEATHSIG: there it stays in the daemon's
    # session, as the system sends a stopped group SIGHUP and lets it go on once its last parent in its session is gone.
    if sys.platform == "darwin":
        signal.signal(signal.SIGHUP, signal.SIG_DFL)
        os.setpgid(0, 0)
    else:
        os.setsid()
    os.close(woken)
    os.close(wake)
    engine.close()
    _set_pdeathsig()
    if sys.platform.startswith("linux") and os.getppid() != daemon:
        os._exit(128 + signal.SIGKILL)
    _set_subreaper()
    _held_to(limits)

    nothing = os.open(os.devnull, os.O_RDWR)
    os.dup2(nothing, 0)
    os.dup2(nothing, 1)
    said_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    said_fd = os.open(request["said"], said_flags, 0o600)
    os.dup2(said_fd, 2)
    os.close(nothing)
    os.close(said_fd)
    os.close(own)

    if not sys.platform.startswith("linux"):
        _exec_runner(runner, request)

    # On Linux, block SIGTERM across worker fork so a cancel arriving mid-fork cannot kill
    # the supervisor before on_term is installed and strand worker_pid as an orphan.
    supervisor_pid = os.getpid()
    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
    worker_pid = os.fork()
    if worker_pid == 0:
        _set_pdeathsig()
        if os.getppid() != supervisor_pid:
            os._exit(128 + signal.SIGKILL)
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
        _exec_runner(runner, request)

    def on_term(_sig, _frame):
        try:
            os.kill(worker_pid, signal.SIGKILL)
        except OSError:
            pass
        _kill_descendants_linux()
        os._exit(128 + signal.SIGKILL)

    signal.signal(signal.SIGTERM, on_term)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
    status = 1 << 8
    while True:
        try:
            pid, st = os.waitpid(-1, 0)
            if pid == worker_pid:
                status = st
                break
        except ChildProcessError:
            break
    _kill_descendants_linux()
    if os.WIFSIGNALED(status):
        sig = os.WTERMSIG(status)
        if sig not in (signal.SIGKILL, signal.SIGSTOP):
            signal.signal(sig, signal.SIG_DFL)
        os.kill(os.getpid(), sig)
    os._exit(os.WEXITSTATUS(status))


def signal_build(pid, sig):
    """
    `sig` to a build: to its supervisor, then its group. A group signal alone misses a
    supervisor not yet in a group of its own, and a supervisor stopped first forks no worker
    the group signal would then miss.
    """
    for send in (os.kill, os.killpg):
        try:
            send(pid, sig)
        except (ProcessLookupError, PermissionError):
            # macOS answers EPERM, not ESRCH, for a group with no process left but ended ones not yet waited for.
            pass


def kill_build(pid):
    """
    A build told to end: on Linux its supervisor first (SIGTERM), which ends its worker and sweeps what that
    started, and its group outright where it has not ended _END_GRACE on (`end_overdue`); elsewhere its group at once.
    """
    if pid in ending:
        return
    ending[pid] = time.monotonic() + _END_GRACE
    if not sys.platform.startswith("linux"):
        signal_build(pid, signal.SIGKILL)
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    # A stopped build acts on no signal but SIGKILL until it runs on.
    signal_build(pid, signal.SIGCONT)


def end_overdue():
    now = time.monotonic()
    for pid, due in list(ending.items()):
        if now >= due:
            signal_build(pid, signal.SIGKILL)
            # One the system takes long to end is waited for, not looked at over and over (the loop's `due`).
            ending[pid] = now + _END_GRACE


def end_all():
    """
    Every build ended, and the daemon: the engine or its starter is gone (or SIGTERM), and so is whoever waited on
    them. Each is told to end as the engine tells one (`kill_build`), and waited for, _END_GRACE at most: a supervisor
    ended outright, as the daemon's own end would end it (PDEATHSIG), sweeps nothing its build started in a session of
    its own. The engine is told of none: it answers them as their zygote's connection closes.
    """
    for pid in list(running):
        kill_build(pid)
    while running and time.monotonic() < max(ending.values()):
        reap(told=False)
        time.sleep(0.02)
    for pid in list(running):
        signal_build(pid, signal.SIGKILL)
    os._exit(0)


def asked(head, body):
    if "fork" in head:
        task = head["fork"]
        request = _build_of(head, body)
        # The engine is told of a build, and so may hold it, once it is its own: one stopped before it let go of the
        # engine's connection and the daemon's pipes, and before it would end with the daemon, would keep the daemon's
        # end from being seen.
        mine, own = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.close(mine)
            _run_child(request, head, own)
        os.close(own)
        os.read(mine, 1)
        os.close(mine)
        running[pid] = (task, request.get("cache", ""))
        builds[task] = pid
        _tell(engine, {"forked": task, "pid": pid})
        return
    # A lift or a drop changes nothing here: a process may not raise its own priority back, and the engine holds what it holds.
    pid = builds.get(head.get("kill", head.get("pause", head.get("resume"))))
    if pid is None:
        return
    if "kill" in head:
        kill_build(pid)
    elif pid not in ending:
        signal_build(pid, signal.SIGSTOP if "pause" in head else signal.SIGCONT)


def reap(told=True):
    # Each by its own pid, and by how it changed: macOS answers one stopped (`pause`) too where asked for one that ended,
    # and, asked for any child, that one before any that did (engine/platform/macos/platform.cpp `reap`).
    for pid in list(running):
        ended = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        if ended is None or ended.si_code not in (os.CLD_EXITED, os.CLD_KILLED, os.CLD_DUMPED):
            continue
        try:
            os.killpg(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            # On macOS a build's group of its supervisor alone, ended and not yet waited for (WNOWAIT): EPERM.
            pass
        _, status = os.waitpid(pid, 0)
        task, cache_dir = running.pop(pid)
        ending.pop(pid, None)
        builds.pop(task, None)
        if told:
            sig = os.WTERMSIG(status) if os.WIFSIGNALED(status) else 0
            _tell(engine, {"ended": task, "code": 0 if sig else os.WEXITSTATUS(status), "signal": sig})
            _maybe_sweep_cache(cache_dir)


sys.stdout.write(json.dumps({"ready": round((time.perf_counter() - t0) * 1000)}) + "\n")
sys.stdout.flush()
selector = selectors.DefaultSelector()
selector.register(engine.fileno(), selectors.EVENT_READ, "engine")
selector.register(0, selectors.EVENT_READ, "starter")
selector.register(woken, selectors.EVENT_READ, "signal")
held = b""
while True:
    due = min(ending.values(), default=None)
    for key, _ in selector.select(None if due is None else max(0.0, due - time.monotonic())):
        if key.data == "signal":
            if signal.SIGTERM in os.read(woken, 4096):
                end_all()
            continue
        if key.data == "starter":
            if not os.read(0, 65536):
                end_all()
            continue
        try:
            chunk = engine.read(65536)
        except OSError:
            chunk = b""
        if not chunk:
            end_all()
        held += chunk
        while len(held) >= 4:
            n = int.from_bytes(held[:4], "big")
            head = json.loads(held[4 : 4 + n]) if len(held) >= 4 + n else None
            size = (head or {}).get("size") or 0
            if head is None or len(held) < 4 + n + size:
                break
            body, held = held[4 + n : 4 + n + size], held[4 + n + size :]
            asked(head, body)
    end_overdue()
    reap()

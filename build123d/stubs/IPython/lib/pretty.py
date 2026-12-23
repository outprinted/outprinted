# Minimal IPython.lib.pretty implementation for build123d's ShapeList/GroupBy __str__.
from contextlib import contextmanager


class RepresentationPrinter:
    def __init__(self) -> None:
        self._parts: list[str] = []
        self._seen: set[int] = set()

    def text(self, value: str) -> None:
        self._parts.append(value)

    def breakable(self, sep: str = " ") -> None:
        self._parts.append(sep)

    @contextmanager
    def group(self, _indent: int = 0, open: str = "", close: str = ""):
        if open:
            self._parts.append(open)
        try:
            yield
        finally:
            if close:
                self._parts.append(close)

    def pretty(self, obj: object) -> None:
        obj_id = id(obj)
        cycle = obj_id in self._seen
        fn = getattr(obj, "_repr_pretty_", None)
        if callable(fn):
            self._seen.add(obj_id)
            try:
                fn(self, cycle)
            finally:
                self._seen.discard(obj_id)
            return
        self._parts.append(repr(obj))

    def getvalue(self) -> str:
        return "".join(self._parts)


def pretty(obj: object) -> str:
    printer = RepresentationPrinter()
    printer.pretty(obj)
    return printer.getvalue()

# Minimal requests stub so build123d.exporters3d imports cleanly in the offline CAD runtime.


def post(*_args: object, **_kwargs: object) -> object:
    raise RuntimeError("requests is not shipped in this offline CAD runtime")

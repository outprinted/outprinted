"""Minimal threejs_materials stub so build123d and bd_materials resolve colors without the 87 MB PBR texture pack."""

from __future__ import annotations

import webcolors


def _to_lin(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _to_srgb(c: float) -> float:
    return 12.92 * c if c <= 0.0031308 else 1.055 * (c ** (1.0 / 2.4)) - 0.055


def _parse_color(value) -> tuple[float, float, float] | None:
    if value is None:
        return None
    if isinstance(value, (tuple, list)) and len(value) >= 3:
        rgb = (float(value[0]), float(value[1]), float(value[2]))
        return tuple(v / 255.0 for v in rgb) if max(rgb) > 1.0 else rgb
    if isinstance(value, str):
        s = value.strip()
        if s.startswith("#"):
            h = s[1:]
            if len(h) == 3:
                h = "".join(ch * 2 for ch in h)
            if len(h) >= 6:
                return (int(h[0:2], 16) / 255.0, int(h[2:4], 16) / 255.0, int(h[4:6], 16) / 255.0)
        try:
            rgb = webcolors.name_to_rgb(s)
            return (rgb.red / 255.0, rgb.green / 255.0, rgb.blue / 255.0)
        except ValueError:
            return None
    return None


class PbrProperties:
    """Color-only stand-in for threejs_materials.PbrProperties."""

    def __init__(
        self,
        base: tuple[float, float, float] = (0.5, 0.5, 0.5),
        *,
        color=None,
        alpha: float = 1.0,
        transmission: float = 0.0,
        opacity: float = 1.0,
        textured: bool = False,
        **_kwargs,
    ) -> None:
        self._base = base
        self._color = color
        self._alpha = alpha
        self._transmission = transmission
        self._opacity = opacity
        self._textured = textured
        self.normalize_uvs = True
        self.texture_repeat = None

    def override(self, **kwargs) -> PbrProperties:
        return PbrProperties(
            self._base,
            color=kwargs.get("color", self._color),
            alpha=self._alpha,
            transmission=kwargs.get("transmission", self._transmission),
            opacity=kwargs.get("opacity", self._opacity),
            textured=self._textured,
        )

    def scale(self, *_args, **_kwargs) -> PbrProperties:
        return self

    def interpolate_color(self, override_color=None) -> tuple[float, float, float, float]:
        tint = _parse_color(override_color if override_color is not None else self._color)
        if self._textured:
            r, g, b = self._base
            if tint is not None:
                r = _to_srgb(min(_to_lin(r) * _to_lin(tint[0]), 1.0))
                g = _to_srgb(min(_to_lin(g) * _to_lin(tint[1]), 1.0))
                b = _to_srgb(min(_to_lin(b) * _to_lin(tint[2]), 1.0))
        elif tint is not None:
            r, g, b = tint
        else:
            r, g, b = self._base
        if self._opacity < 1.0:
            a = float(self._opacity)
        elif self._transmission > 0.0:
            a = max(0.15, 1.0 - self._transmission * 0.7)
        else:
            a = float(self._alpha)
        return (round(r, 4), round(g, 4), round(b, 4), round(a, 4))


class _Category:
    def __init__(self, presets: dict[str, tuple[tuple[float, float, float], float, bool]], default: tuple[float, float, float]) -> None:
        self._presets = presets
        self._default = default

    def __getattr__(self, name: str):
        base, alpha, textured = self._presets.get(name, (self._default, 1.0, False))

        def factory(color=None, **_kwargs) -> PbrProperties:
            return PbrProperties(base, color=color, alpha=alpha, textured=textured)

        return factory


def _variants(items: dict[str, tuple[float, float, float]]) -> dict[str, tuple[tuple[float, float, float], float, bool]]:
    out: dict[str, tuple[tuple[float, float, float], float, bool]] = {}
    for name, rgb in items.items():
        for suffix in ("", "_brushed", "_matte"):
            out[f"{name}{suffix}"] = (rgb, 1.0, False)
    return out


coats = _Category(
    {
        "chrome": ((0.8289, 0.8461, 0.8548), 1.0, False),
        "coat_gloss": ((1.0, 1.0, 1.0), 1.0, False),
        "coat_matte": ((1.0, 1.0, 1.0), 1.0, False),
        "metallic_coat_gloss": ((1.0, 1.0, 1.0), 1.0, False),
        "metallic_coat_matte": ((1.0, 1.0, 1.0), 1.0, False),
    },
    (1.0, 1.0, 1.0),
)

glass = _Category({"glass": ((0.9929, 0.9978, 0.9978), 0.3, False)}, (0.9929, 0.9978, 0.9978))

metal = _Category(
    {
        **_variants(
            {
                "aluminum": (0.9621, 0.9654, 0.9658),
                "brass": (0.9593, 0.8952, 0.6822),
                "bronze": (0.8338, 0.6966, 0.5457),
                "copper": (0.9695, 0.8112, 0.7497),
                "gold": (1.0, 0.8927, 0.59),
                "nickel": (0.8527, 0.8215, 0.7754),
                "silver": (0.996, 0.9934, 0.9885),
                "stainless": (0.8373, 0.8204, 0.7966),
                "steel": (0.7548, 0.7439, 0.7314),
                "tin": (0.78, 0.8, 0.79),
                "titanium": (0.6951, 0.6652, 0.635),
                "zinc": (0.9103, 0.928, 0.9381),
            }
        ),
        "aluminum_anodized": ((0.7977, 0.0, 0.0), 1.0, False),
    },
    (0.7548, 0.7439, 0.7314),
)

paper = _Category(
    {
        "corrugated_cardboard": ((0.7294, 0.5647, 0.302), 1.0, True),
        "foamboard": ((0.9216, 0.9216, 0.9216), 1.0, True),
        "paper": ((0.9608, 0.9569, 0.949), 1.0, True),
    },
    (0.9608, 0.9569, 0.949),
)

plastic = _Category(
    {
        "acrylic": ((1.0, 1.0, 1.0), 0.3, False),
        "carbon_fiber": ((0.1843, 0.1843, 0.1843), 1.0, True),
        "plastic": ((1.0, 1.0, 1.0), 1.0, False),
        "plastic_clean": ((1.0, 1.0, 1.0), 1.0, False),
        "plastic_fdm": ((0.8784, 0.8784, 0.8784), 1.0, True),
        "plastic_fdm_skin": ((0.8784, 0.8784, 0.8784), 1.0, True),
        "plastic_rough": ((0.9216, 0.9216, 0.9216), 1.0, True),
    },
    (1.0, 1.0, 1.0),
)

textile = _Category(
    {
        "fabric_weave": ((0.9529, 0.9647, 0.9804), 1.0, True),
        "felt": ((0.6314, 0.6235, 0.6471), 1.0, True),
        "leather": ((0.4011, 0.267, 0.153), 1.0, True),
    },
    (0.9529, 0.9647, 0.9804),
)

wood = _Category(
    {
        "ash": ((0.8471, 0.7294, 0.6471), 1.0, True),
        "beech": ((0.7451, 0.5255, 0.302), 1.0, True),
        "birch": ((0.8941, 0.8235, 0.749), 1.0, True),
        "cherry": ((0.4431, 0.302, 0.1922), 1.0, True),
        "maple": ((0.9333, 0.8275, 0.702), 1.0, True),
        "mdf": ((0.5843, 0.3961, 0.2667), 1.0, True),
        "oak": ((0.4745, 0.3294, 0.2039), 1.0, True),
        "osb": ((0.8196, 0.6549, 0.451), 1.0, True),
        "pine": ((0.8235, 0.7255, 0.6314), 1.0, True),
        "spruce": ((0.9294, 0.898, 0.7765), 1.0, True),
        "walnut": ((0.349, 0.2392, 0.1647), 1.0, True),
    },
    (0.4745, 0.3294, 0.2039),
)


def inject_materials(*_args, **_kwargs):
    raise RuntimeError("threejs_materials PBR injection is not shipped in this runtime")

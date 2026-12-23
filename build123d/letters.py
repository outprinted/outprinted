# Where the program's Text ends up on the solids it shows, for the engine's wall check
# (engine/cad/printability.cpp): a stroke too thin to print there is said as the letters'
# size, and letters the part stands on as letters on the wrong face.
import sys

from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.GeomAbs import GeomAbs_Plane
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

# A glyph's face comes through an extrude, a move and a boolean as itself: its area and
# its outline's length the same to rounding, which another face of the part never is.
SAME = 1e-6

drawn = []
# The build under way: whether a file is the program's, a file's path as said, and its main file (`begin`).
program = [None, None, None]


def _area(face):
    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(face, props)
    return props.Mass()


def _length(face):
    props = GProp_GProps()
    BRepGProp.LinearProperties_s(face, props)
    return props.Mass()


def install(bd):
    """Keep each Text a program draws: its size, the line that draws it, and its glyphs' faces by area and outline.
    Once in a process, which may run build after build (warm.py `_serve_builds`): `begin` starts each."""
    if getattr(bd.Text.__init__, "_cad_letters", False):
        return
    plain = bd.Text.__init__

    def kept(self, txt, font_size, *args, **kwargs):
        plain(self, txt, font_size, *args, **kwargs)
        in_project, rel, main = program
        frame = sys._getframe(1)
        while frame is not None and not in_project(frame.f_code.co_filename):
            frame = frame.f_back
        said = {"size": round(float(font_size), 6)}
        if frame is not None:
            said["line"] = frame.f_lineno
            if frame.f_code.co_filename != main:
                said["file"] = rel(frame.f_code.co_filename)
        glyphs = [(_area(f.wrapped), _length(f.wrapped)) for f in self.faces()]
        drawn.append((said, [g for g in glyphs if g[0] > 0]))

    kept._cad_letters = True
    bd.Text.__init__ = kept


def begin(in_project, rel, main):
    """A build starts: the letters it draws are its own, whatever a build before it in the process drew."""
    drawn.clear()
    program[:] = [in_project, rel, main]


def _glyph_of(face):
    """The Text whose glyph this face is, by its index in `drawn`; None for any other face."""
    if BRepAdaptor_Surface(face).GetType() != GeomAbs_Plane:
        return None
    area = _area(face)
    length = None
    for i, (_, glyphs) in enumerate(drawn):
        for a, l in glyphs:
            if abs(area - a) > SAME * a:
                continue
            length = _length(face) if length is None else length
            if abs(length - l) <= SAME * l:
                return i
    return None


def _edges(face):
    out = []
    exp = TopExp_Explorer(face, TopAbs_EDGE)
    while exp.More():
        out.append(exp.Current())
        exp.Next()
    return out


def on(solid):
    """The letters on a solid, each Text's own: its size and line with its faces, numbered as the mesh numbers them
    (mesh.py `_weld_solid_raw`), each glyph's face and the faces beside it, the sides of its strokes; None for none."""
    if not drawn:
        return None
    faces = []
    exp = TopExp_Explorer(solid.wrapped, TopAbs_FACE)
    while exp.More():
        faces.append(TopoDS.Face(exp.Current()))
        exp.Next()
    glyph = [_glyph_of(f) for f in faces]
    if all(g is None for g in glyph):
        return None
    # By hash, which OCP takes of an edge as either face has it, and then IsSame: OCP's == is of the Python object.
    edge_of = {}
    for f, g in zip(faces, glyph):
        if g is not None:
            for e in _edges(f):
                edge_of.setdefault(hash(e), []).append((e, g))

    def beside(face):
        return next((g for e in _edges(face) for other, g in edge_of.get(hash(e), ()) if other.IsSame(e)), None)

    by_text = {}
    for i, f in enumerate(faces):
        g = glyph[i] if glyph[i] is not None else beside(f)
        if g is not None:
            by_text.setdefault(g, []).append(i)
    return [{**drawn[g][0], "faces": by_text[g]} for g in sorted(by_text)]

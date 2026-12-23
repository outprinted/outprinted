# Persistent Python AST reader for parameters, derived values, assertions,
# motions, and inactive-parameter analysis (src/cad/build123d/program.ts).
# Uses the Python standard library alone; speaks one JSON line per request on
# stdin/stdout and returns UTF-16 code-unit offsets for JS string slicing.
# The runner imports it too, as `_cad_runner.parse`, for the motions it plays.
import ast
import functools
import io
import json
import math
import operator
import re
import sys
import tokenize

PARAM_NAME = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
NUMBER_TEXT = re.compile(r"^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$")
GROUP_BRACKET = re.compile(r"^\[([^\]:,]*)\]$")
GROUP_RULE = re.compile(r"^[-=#*_]{2,}\s*(.+?)\s*[-=#*_]{2,}$")
VALUE_BUILTINS = frozenset(
    {"min", "max", "round", "abs", "int", "float", "len", "sum", "sqrt", "sin", "cos", "tan", "atan2", "radians", "degrees", "ceil", "floor", "pow", "fit", "measured"}
)
# A motion's range on its function's header, `# [from:to] what it does` or `# [from:step:to] ...`.
MOTION_RANGE = re.compile(r"#\s*\[\s*([-+0-9.eE]+)\s*:\s*([-+0-9.eE]+)\s*(?::\s*([-+0-9.eE]+)\s*)?\]\s*(.*)$")
# A range of what is not numbers, which a function was meant to be played over.
MEANT_RANGE = re.compile(r"#.*\[([^\]]*:[^\]]*)\]")
# A line as Python's tokenizer counts them, ended by \n, \r\n or \r alone: str.splitlines also ends one at
# U+2028, \x0c and the like, which a comment pasted from a datasheet carries, and every offset after it shifts.
SOURCE_LINE = re.compile(r"[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$")

UNKNOWN = object()
# Keep integer literals and arithmetic safely below IEEE-754 float64's 1024-bit exponent ceiling.
_MAX_INT_BITS = 1000


class SourceMap:
    """Converts Python (lineno, utf8_col) coordinates into JS UTF-16 code-unit offsets."""

    def __init__(self, src: str):
        self.src = src
        self.lines = SOURCE_LINE.findall(src)
        self.line_starts = [0]
        self.line_bytes = []
        for line in self.lines:
            self.line_starts.append(self.line_starts[-1] + len(line.encode("utf-16-le")) // 2)
            self.line_bytes.append(line.encode("utf-8"))

    def pos(self, lineno: int, col_byte: int) -> int:
        idx = lineno - 1
        if idx < 0:
            return 0
        if idx >= len(self.lines):
            return self.line_starts[-1]
        prefix = self.line_bytes[idx][:col_byte].decode("utf-8", errors="replace")
        return self.line_starts[idx] + len(prefix.encode("utf-16-le")) // 2

    def slice_node(self, node: ast.AST) -> tuple[int, int, str]:
        start = self.pos(node.lineno, node.col_offset)
        end = self.pos(node.end_lineno, node.end_col_offset)
        # Map back to Python str slice via line/col for exact raw text.
        s_line = node.lineno - 1
        e_line = node.end_lineno - 1
        if s_line == e_line:
            raw = self.line_bytes[s_line][node.col_offset : node.end_col_offset].decode("utf-8", errors="replace")
        else:
            parts = [self.line_bytes[s_line][node.col_offset :].decode("utf-8", errors="replace")]
            for i in range(s_line + 1, e_line):
                parts.append(self.lines[i])
            parts.append(self.line_bytes[e_line][: node.end_col_offset].decode("utf-8", errors="replace"))
            raw = "".join(parts)
        return start, end, raw


def _number_literal(node: ast.AST) -> float | int | None:
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool):
            return None
        if isinstance(node.value, int):
            return node.value if node.value.bit_length() <= _MAX_INT_BITS else None
        if isinstance(node.value, float) and math.isfinite(node.value):
            return node.value
        return None
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
        v = _number_literal(node.operand)
        if v is None:
            return None
        return -v if isinstance(node.op, ast.USub) else v
    return None


def literal_of(node: ast.AST, raw: str) -> dict | None:
    v = _number_literal(node)
    if v is not None:
        return {"kind": "number", "value": float(v) if isinstance(v, float) else v}
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool):
            return {"kind": "bool", "value": node.value}
        if isinstance(node.value, str):
            # Plain string literal only (no f/r/b prefix).
            stripped = raw.lstrip()
            if stripped.startswith(('"', "'")):
                return {"kind": "string", "value": node.value}
            return None
    if isinstance(node, (ast.List, ast.Tuple)):
        if len(node.elts) >= 1:
            nums = [_number_literal(el) for el in node.elts]
            if all(x is not None for x in nums):
                return {"kind": "vector", "values": nums}
    return None


def _part_setting(call: ast.Call, smap: SourceMap) -> dict | None:
    """A call `part("tray", width=40)` as the part it links and the setting it reads it at, each value written out; none for a call at the part's own setting, or one whose name or any value is not written out."""
    named = [kw.value for kw in call.keywords if kw.arg == "name"]
    name = call.args[0] if call.args else (named[0] if named else None)
    if not (isinstance(name, ast.Constant) and isinstance(name.value, str)):
        return None
    given = [kw for kw in call.keywords if kw.arg not in ("name", "piece")]
    if not given or any(kw.arg is None for kw in given):
        return None
    params = {}
    for kw in given:
        lit = literal_of(kw.value, smap.slice_node(kw.value)[2])
        if lit is None:
            return None
        params[kw.arg] = lit["values"] if lit["kind"] == "vector" else lit["value"]
    return {"name": name.value, "params": params}


def _setting_key(at: dict) -> tuple:
    """A setting as links.py tells settings apart (`_same`): True is not 1, as Python's == has it, while 40 and 40.0 are one."""

    def value(v):
        if isinstance(v, bool):
            return ("bool", v)
        if isinstance(v, (int, float)):
            return ("number", float(v))
        if isinstance(v, (list, tuple)):
            return ("list", tuple(value(x) for x in v))
        return (type(v).__name__, v)

    return (at["name"], tuple(sorted((k, value(v)) for k, v in at["params"].items())))


def is_value(node: ast.AST) -> bool:
    """True when an expression uses only arithmetic/literals/names/math calls (not shape builders)."""
    stack = [node]
    while stack:
        n = stack.pop()
        if isinstance(n, (ast.Lambda, ast.GeneratorExp, ast.ListComp, ast.SetComp, ast.DictComp)):
            return False
        if isinstance(n, ast.Call):
            fn = n.func
            ok = (isinstance(fn, ast.Name) and fn.id in VALUE_BUILTINS) or (
                isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name) and fn.value.id == "math"
            )
            if not ok:
                return False
            stack.extend(n.args)
            for kw in n.keywords:
                stack.append(kw.value)
            continue
        stack.extend(ast.iter_child_nodes(n))
    return True


def collect_reads(node: ast.AST) -> list[str]:
    """Unique identifier names read by an expression, excluding direct function call targets."""
    reads: list[str] = []
    seen: set[str] = set()
    # Pre-order iterative walk to preserve source order.
    stack = [node]
    while stack:
        n = stack.pop()
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load):
            if n.id not in seen:
                seen.add(n.id)
                reads.append(n.id)
            continue
        if isinstance(n, ast.Call):
            children = []
            if not isinstance(n.func, ast.Name):
                # Attribute call like math.sqrt(x): skip math itself if it is a simple module.attr.
                if not (isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Name)):
                    children.append(n.func)
            children.extend(n.args)
            children.extend(kw.value for kw in n.keywords)
            stack.extend(reversed(children))
            continue
        stack.extend(reversed(list(ast.iter_child_nodes(n))))
    return reads


def scan_comments(src: str) -> tuple[list[tuple[int, str]], dict[int, str]]:
    """Returns (full_line_comments, trailing_comments_by_line) using Python's tokenizer."""
    full_line: list[tuple[int, str]] = []
    trailing: dict[int, str] = {}
    code_lines: set[int] = set()
    try:
        for tok in tokenize.generate_tokens(io.StringIO(src).readline):
            ttype, text, (srow, _), (erow, _), _ = tok
            if ttype == tokenize.COMMENT:
                body = text[1:]
                if body.startswith(" "):
                    body = body[1:]
                if srow in code_lines:
                    trailing[srow] = body
                else:
                    full_line.append((srow, body.strip()))
            elif ttype not in (tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT, tokenize.ENCODING, tokenize.ENDMARKER):
                for r in range(srow, erow + 1):
                    code_lines.add(r)
    except (tokenize.TokenError, IndentationError):
        pass
    return full_line, trailing


def _plain_motion_arg(node: ast.FunctionDef) -> bool:
    a = node.args
    return len(a.args) == 1 and not a.posonlyargs and not a.kwonlyargs and a.vararg is None and a.kwarg is None


def _range_ends(m: re.Match) -> list[float] | None:
    try:
        return [float(g) for g in m.groups()[:3] if g is not None]
    except ValueError:
        return None


def motions_of_tree(tree: ast.Module, lines_no_eol: list[str]) -> tuple[list[dict], list[dict]]:
    """
    The program's motions, each a top-level function of one plain argument whose header's last
    range is of numbers: its name, ends, what it does and line (the runner plays them,
    `motions_of`); and the functions with a range that are not played, each with why:
    one that takes other arguments, or one whose range is not of numbers.
    """
    found: list[dict] = []
    unplayed: list[dict] = []
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef) or node.name in ("exploded", "printed") or not node.body:
            continue
        header = lines_no_eol[node.lineno - 1 : max(node.lineno, node.body[0].lineno - 1)]
        m = next((m for m in (MOTION_RANGE.search(line) for line in reversed(header)) if m), None)
        plain = _plain_motion_arg(node)
        ends = _range_ends(m) if m else None
        if ends is not None:
            if plain:
                found.append({"name": node.name, "from": ends[0], "to": ends[-1], "about": m.group(4).strip().replace('"', "'"), "line": node.lineno})
            else:
                unplayed.append({"name": node.name, "line": node.lineno, "takes": True})
        elif plain and (meant := next((b for b in (MEANT_RANGE.search(line) for line in reversed(header)) if b), None)):
            unplayed.append({"name": node.name, "line": node.lineno, "bracket": meant.group(1).strip()})
    return found, unplayed


def _lines_no_eol(src: str) -> list[str]:
    return src.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def assigned(node: ast.AST, attr: str) -> list[ast.expr]:
    """The values an assignment statement gives `.attr`, a tuple of targets paired with a tuple of values (`screw.label, screw.bought = "screw", True`)."""
    if isinstance(node, ast.Assign):
        targets = node.targets
    elif isinstance(node, ast.AnnAssign) and node.value is not None:
        targets = [node.target]
    else:
        return []
    pairs = []
    for target in targets:
        if isinstance(target, ast.Tuple) and isinstance(node.value, ast.Tuple) and len(target.elts) == len(node.value.elts):
            pairs += zip(target.elts, node.value.elts)
        else:
            pairs.append((target, node.value))
    return [v for t, v in pairs if isinstance(t, ast.Attribute) and t.attr == attr]


def _marks_bought(value: ast.expr) -> bool:
    return any(isinstance(n, ast.Constant) and (n.value is True or n.value == "after") for n in ast.walk(value))


@functools.lru_cache(maxsize=8)
def _read_parsed(src: str) -> tuple[dict, ast.Module | None, tuple[list[dict], list[dict]]]:
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return {"broken": True, "params": [], "groups": [], "derived": [], "asserts": [], "measured": [], "fits": [], "linked": [], "motions": [], "head": None, "bought": False, "loaded": [], "echoed": []}, None, ([], [])
    except RecursionError:
        # Pathological deeply nested expression: stay alive and still read simple top-level parameter lines.
        body = []
        for idx, line in enumerate(_lines_no_eol(src), 1):
            stripped = line.lstrip()
            if not stripped or stripped.startswith("#") or len(line) != len(stripped):
                continue
            try:
                sub = ast.parse(line)
                if len(sub.body) == 1 and isinstance(sub.body[0], (ast.Assign, ast.AnnAssign)):
                    st = sub.body[0]
                    ast.increment_lineno(st, idx - 1)
                    body.append(st)
            except (SyntaxError, RecursionError):
                continue
        return _read_tree(src, ast.Module(body=body, type_ignores=[]), broken=True)
    return _read_tree(src, tree)


def _read_tree(src: str, tree: ast.Module, broken: bool = False) -> tuple[dict, ast.Module | None, tuple[list[dict], list[dict]]]:
    smap = SourceMap(src)
    lines_no_eol = _lines_no_eol(src)
    full_comments, trailing = scan_comments(src)

    params: list[dict] = []
    groups: list[str] = []
    derived: list[dict] = []
    group = ""
    hidden = False
    pending_text: list[str] = []
    pending_line = -10
    c_idx = 0
    head: int | None = None

    def consume_comments_before(lineno: int):
        nonlocal c_idx, group, hidden, pending_text, pending_line
        while c_idx < len(full_comments) and full_comments[c_idx][0] < lineno:
            cline, text = full_comments[c_idx]
            c_idx += 1
            m_br = GROUP_BRACKET.match(text)
            m_ru = None if m_br else GROUP_RULE.match(text)
            m = m_br or m_ru
            if m and not NUMBER_TEXT.match(m.group(1).strip()):
                named = m.group(1).strip()
                if m_br:
                    hidden = named.lower() == "hidden"
                    group = named
                elif not hidden:
                    group = named
                if group not in groups:
                    groups.append(group)
                pending_text = []
                pending_line = -10
            else:
                if pending_text and cline == pending_line + 1:
                    pending_text.append(text)
                else:
                    pending_text = [text]
                pending_line = cline

    for stmt in tree.body:
        stmt_start = stmt.lineno
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and stmt.decorator_list:
            stmt_start = stmt.decorator_list[0].lineno
        consume_comments_before(stmt_start)
        description = "\n".join(pending_text) if pending_text and pending_line == stmt_start - 1 else None
        pending_text = []
        pending_line = -10

        if isinstance(stmt, (ast.Import, ast.ImportFrom)):
            head = smap.pos(stmt.end_lineno, stmt.end_col_offset)
            continue

        target = None
        value_node = None
        whole = False
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            target = stmt.targets[0].id
            value_node = stmt.value
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
            target = stmt.target.id
            value_node = stmt.value
            whole = isinstance(stmt.annotation, ast.Name) and stmt.annotation.id == "int"
        if target is None or value_node is None:
            continue

        v_start, v_end, raw = smap.slice_node(value_node)
        val = literal_of(value_node, raw)
        if val is None or not PARAM_NAME.match(target):
            if val is not None or is_value(value_node):
                derived.append({"name": target, "expr": raw, "line": stmt.lineno, "reads": collect_reads(value_node)})
            continue

        stmt_end_line = stmt.end_lineno
        # Advance past enclosing closing parens for multiline parenthesized literals like `x = (\n 2.5\n) # comment`.
        tail = smap.lines[stmt.end_lineno - 1][len(smap.line_bytes[stmt.end_lineno - 1][: stmt.end_col_offset].decode("utf-8", errors="replace")) :]
        if stmt.end_lineno < len(smap.lines):
            tail += "".join(smap.lines[stmt.end_lineno : stmt.end_lineno + 4])
        m_close = re.match(r"^(?:\s*\))+", tail)
        if m_close:
            stmt_end_line += m_close.group(0).count("\n")

        trail = trailing.get(stmt_end_line, "")
        param = {
            "name": target,
            "valueStart": v_start,
            "valueEnd": v_end,
            "line": stmt.lineno,
            "value": val,
            "raw": raw,
            "group": group,
            "hidden": hidden,
            "trailing": trail,
        }
        if description is not None:
            param["description"] = description
        if whole and val["kind"] == "number":
            param["whole"] = True
        if group not in groups:
            groups.append(group)
        again = next((i for i, p in enumerate(params) if p["name"] == target), -1)
        if again >= 0:
            params[again] = param
        else:
            params.append(param)

    asserts: list[list[str]] = []
    # The sizes the program reads from the measuring sheets, `measured("rim-depth")`, each once, where it first does.
    measured: list[dict] = []
    # The lines that keep a gap between printed pieces with fit(): a part with a fit to test.
    fits: list[int] = []
    # The other parts it reads at other settings, part("tray", width=40), each setting once: only names and values written out, as the app builds them (src/document/links.ts).
    linked: list[dict] = []
    settings: set = set()
    # The names the program reads anywhere (`wall += 1` reads wall), and whether it marks a part bought, as its code
    # has them: a comment or a string that says `.bought = True` marks nothing.
    loaded: set[str] = set()
    # The names it gives `echo(...)`, at any setting: one a branch echoes is echoed where that branch runs.
    echoed: set[str] = set()
    bought = False
    stack: list[ast.AST] = list(reversed(tree.body))
    while stack:
        n = stack.pop()
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load):
            loaded.add(n.id)
        elif isinstance(n, ast.AugAssign) and isinstance(n.target, ast.Name):
            loaded.add(n.target.id)
        elif isinstance(n, ast.Assert):
            asserts.append(collect_reads(n.test))
        elif isinstance(n, ast.Call) and isinstance(n.func, ast.Name):
            fn = n.func.id
            if fn == "measured" and n.args and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str):
                if all(m["step"] != n.args[0].value for m in measured):
                    measured.append({"step": n.args[0].value, "line": n.lineno})
            elif fn == "fit" and n.lineno not in fits:
                fits.append(n.lineno)
            elif fn == "echo":
                echoed.update(kw.arg for kw in n.keywords if kw.arg)
            elif fn == "part":
                at = _part_setting(n, smap)
                if at is not None and _setting_key(at) not in settings:
                    settings.add(_setting_key(at))
                    linked.append(at)
        if not bought and isinstance(n, (ast.Assign, ast.AnnAssign)):
            bought = any(_marks_bought(v) for v in assigned(n, "bought"))
        stack.extend(reversed(list(ast.iter_child_nodes(n))))

    motions = motions_of_tree(tree, lines_no_eol)
    return (
        {
            "broken": broken,
            "params": params,
            "groups": groups,
            "derived": derived,
            "asserts": asserts,
            "measured": measured,
            "fits": fits,
            "linked": linked,
            "motions": [m["name"] for m in motions[0]],
            "head": head,
            "bought": bought,
            "loaded": sorted(loaded),
            "echoed": sorted(echoed),
        },
        (None if broken else tree),
        motions,
    )


def read_python(src: str) -> dict:
    return _read_parsed(src)[0]


def _has_params(src: str, tree: ast.Module) -> bool:
    smap = None
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            target, val_node = stmt.targets[0].id, stmt.value
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
            target, val_node = stmt.target.id, stmt.value
        else:
            continue
        if not PARAM_NAME.match(target):
            continue
        if isinstance(val_node, ast.Constant) and isinstance(val_node.value, str):
            smap = smap or SourceMap(src)
            raw = smap.slice_node(val_node)[2]
        else:
            raw = ""
        if literal_of(val_node, raw) is not None:
            return True
    return False


def motions_of(src: str, tree: ast.Module) -> tuple[list[dict], list[dict], bool]:
    """The runner's, of the program it parsed: its motions and its unplayed functions, and whether it has a parameter."""
    found, unplayed = motions_of_tree(tree, _lines_no_eol(src))
    return found, unplayed, _has_params(src, tree)


# ------------------------------------------------------------------ idle --


def _truth(v):
    if v is UNKNOWN:
        return UNKNOWN
    return not (v is None or v is False or v == 0 or v == "")


def _equal(a, b):
    if a is UNKNOWN or b is UNKNOWN:
        return UNKNOWN
    if isinstance(a, str) or isinstance(b, str) or a is None or b is None:
        return a == b and type(a) is type(b)
    try:
        return float(a) == float(b)
    except (OverflowError, TypeError, ValueError):
        return UNKNOWN


_ORDER_OPS = {ast.Lt: operator.lt, ast.Gt: operator.gt, ast.LtE: operator.le, ast.GtE: operator.ge}
_ARITH_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}


def _compare_step(op: ast.cmpop, a, right: ast.AST, env) -> object:
    if isinstance(op, (ast.In, ast.NotIn)):
        if not isinstance(right, (ast.Tuple, ast.List, ast.Set)):
            return UNKNOWN
        each = [_equal(a, _eval(el, env)) for el in right.elts]
        k = True if any(x is True for x in each) else (False if all(x is False for x in each) else UNKNOWN)
        return UNKNOWN if k is UNKNOWN else (k if isinstance(op, ast.In) else not k)
    b = _eval(right, env)
    if isinstance(op, (ast.Eq, ast.NotEq)):
        k = _equal(a, b)
        return UNKNOWN if k is UNKNOWN else (k if isinstance(op, ast.Eq) else not k)
    if isinstance(op, (ast.Is, ast.IsNot)):
        if (a is None or isinstance(a, bool)) and (b is None or isinstance(b, bool)):
            return (a is b) if isinstance(op, ast.Is) else (a is not b)
        return UNKNOWN
    fn = _ORDER_OPS.get(type(op))
    if fn is not None and isinstance(a, (int, float, bool)) and isinstance(b, (int, float, bool)):
        try:
            return fn(float(a), float(b))
        except (OverflowError, TypeError, ValueError):
            return UNKNOWN
    return UNKNOWN


def _decide(node: ast.AST, env):
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
        k = _decide(node.operand, env)
        return UNKNOWN if k is UNKNOWN else not k
    if isinstance(node, ast.BoolOp):
        is_and = isinstance(node.op, ast.And)
        res: object = is_and
        for v in node.values:
            k = _decide(v, env)
            if k is (not is_and):
                return not is_and
            if k is UNKNOWN:
                res = UNKNOWN
        return res
    return _truth(_eval(node, env))


def _eval(node: ast.AST, env):
    if isinstance(node, ast.Name):
        return env(node)
    if isinstance(node, ast.Constant):
        v = node.value
        if v is None or isinstance(v, (bool, str)):
            return v
        if isinstance(v, int):
            return v if v.bit_length() <= _MAX_INT_BITS else UNKNOWN
        if isinstance(v, float):
            return v if math.isfinite(v) else UNKNOWN
        return UNKNOWN
    if isinstance(node, ast.UnaryOp):
        if isinstance(node.op, ast.Not):
            return _decide(node, env)
        v = _eval(node.operand, env)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return -v if isinstance(node.op, ast.USub) else (v if isinstance(node.op, ast.UAdd) else UNKNOWN)
        return UNKNOWN
    if isinstance(node, ast.BoolOp):
        is_and = isinstance(node.op, ast.And)
        val = None
        for v in node.values:
            val = _eval(v, env)
            k = _truth(val)
            if k is UNKNOWN:
                return UNKNOWN
            if k is (not is_and):
                return val
        return val
    if isinstance(node, ast.Compare):
        left, all_ok = _eval(node.left, env), True
        for op, comp in zip(node.ops, node.comparators):
            k = _compare_step(op, left, comp, env)
            if k is False:
                return False
            if k is UNKNOWN:
                all_ok = UNKNOWN
            left = _eval(comp, env)
        return all_ok
    if isinstance(node, ast.IfExp):
        k, a, b = _decide(node.test, env), _eval(node.body, env), _eval(node.orelse, env)
        if k is UNKNOWN:
            return a if a is not UNKNOWN and b is not UNKNOWN and a == b and type(a) is type(b) else UNKNOWN
        return a if k else b
    if isinstance(node, ast.BinOp):
        a, b = _eval(node.left, env), _eval(node.right, env)
        if isinstance(node.op, ast.Add) and isinstance(a, str) and isinstance(b, str):
            return UNKNOWN if len(a) + len(b) > 4096 else a + b
        fn = _ARITH_OPS.get(type(node.op))
        if fn is None or isinstance(a, bool) or isinstance(b, bool) or not isinstance(a, (int, float)) or not isinstance(b, (int, float)):
            return UNKNOWN
        if isinstance(node.op, (ast.Div, ast.FloorDiv, ast.Mod)) and b == 0:
            return UNKNOWN
        if isinstance(node.op, ast.Pow):
            if abs(b) > 1000:
                return UNKNOWN
            if isinstance(a, int) and a not in (-1, 0, 1) and a.bit_length() * abs(b) > _MAX_INT_BITS:
                return UNKNOWN
        try:
            r = fn(a, b)
            if isinstance(r, complex):
                return UNKNOWN
            if isinstance(r, int) and r.bit_length() > _MAX_INT_BITS:
                return UNKNOWN
            return UNKNOWN if isinstance(r, float) and not math.isfinite(r) else r
        except (ArithmeticError, ValueError, TypeError):
            return UNKNOWN
    return UNKNOWN


def _targets(node: ast.AST) -> list[str]:
    out: list[str] = []
    stack = [node]
    while stack:
        n = stack.pop()
        if isinstance(n, ast.Name):
            out.append(n.id)
        elif isinstance(n, (ast.Tuple, ast.List)):
            stack.extend(n.elts)
        elif isinstance(n, ast.Starred):
            stack.append(n.value)
    return out


def _param_names(args: ast.arguments) -> list[str]:
    names = [a.arg for a in (*args.posonlyargs, *args.args, *args.kwonlyargs)]
    if args.vararg:
        names.append(args.vararg.arg)
    if args.kwarg:
        names.append(args.kwarg.arg)
    return names


def _pattern_names(pat: ast.pattern) -> list[str]:
    out: list[str] = []
    stack = [pat]
    while stack:
        p = stack.pop()
        if isinstance(p, ast.MatchAs) and p.name:
            out.append(p.name)
            if p.pattern:
                stack.append(p.pattern)
        elif isinstance(p, ast.MatchStar) and p.name:
            out.append(p.name)
        elif isinstance(p, ast.MatchMapping):
            if p.rest:
                out.append(p.rest)
            stack.extend(p.patterns)
        elif isinstance(p, ast.MatchSequence):
            stack.extend(p.patterns)
        elif isinstance(p, ast.MatchClass):
            stack.extend(p.patterns)
            stack.extend(p.kwd_patterns)
        elif isinstance(p, ast.MatchOr):
            stack.extend(p.patterns)
    return out


def _value_of_param(v: dict):
    k = v.get("kind")
    if k in ("number", "bool", "string"):
        return v["value"]
    return UNKNOWN


@functools.lru_cache(maxsize=8)
def _idle_graph(src: str):
    read, tree, _ = _read_parsed(src)
    if read["broken"] or not read["params"] or tree is None:
        return None

    # Build lexical scopes, bindings, reads, holders, and branches in one traversal.
    # scope_id 0 is module scope; positive ints are function/lambda/class/comprehension scopes.
    scope_parent: dict[int, int] = {}
    scope_kind: dict[int, str] = {0: "module"}
    scopes_binds: dict[int, dict[str, bool]] = {0: {}}
    top_count: dict[str, int] = {}
    holders: list[dict] = []  # {id, name, node, value?}
    branches: list[ast.AST] = []  # ast.If or ast.IfExp

    next_scope = 1

    def bind(scope_id: int, name: str, sure: bool):
        if scope_id == 0:
            top_count[name] = top_count.get(name, 0) + 1
            scopes_binds[0][name] = scopes_binds[0].get(name, True) and sure
        else:
            d = scopes_binds.setdefault(scope_id, {})
            d[name] = d.get(name, True) and sure

    run_names = {"exploded", "printed", *read["motions"]}
    param_names_set = {p["name"] for p in read["params"]}

    # Identify top-level holders first.
    holder_by_node: dict[int, int] = {}
    for stmt in tree.body:
        nm, val = None, None
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            nm = None if stmt.name in run_names else stmt.name
        elif isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            nm, val = stmt.targets[0].id, stmt.value
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
            nm, val = stmt.target.id, stmt.value
        elif isinstance(stmt, ast.AugAssign) and isinstance(stmt.target, ast.Name):
            nm = stmt.target.id
        if nm is not None and nm not in param_names_set:
            holder_by_node[id(stmt)] = len(holders)
            holders.append({"id": len(holders), "name": nm, "node": stmt, "value": val})

    # Walk AST recursively (safe: RecursionError caught at top, normal code depth < 200).
    # Track enclosing holders and enclosing branch regions (off-regions / condition-regions).
    read_regions: list[tuple[ast.Name, int, list[int], list[int]]] = []
    if_chains: dict[int, list[ast.If]] = {}

    def new_scope(parent: int, kind: str, names=()):
        nonlocal next_scope
        sid = next_scope
        next_scope += 1
        scope_parent[sid] = parent
        scope_kind[sid] = kind
        for nm in names:
            bind(sid, nm, True)
        return sid

    def visit_all(nodes, scope: int, hs: list[int], rs: list[int]):
        for st in nodes:
            visit(st, scope, hs, rs)

    def visit(node: ast.AST, scope: int, cur_holders: list[int], cur_regions: list[int]):
        hid = holder_by_node.get(id(node))
        hs = [*cur_holders, hid] if hid is not None else cur_holders

        if isinstance(node, ast.Name):
            if isinstance(node.ctx, ast.Load):
                read_regions.append((node, scope, hs, list(cur_regions)))
            return
        if isinstance(node, ast.Assign):
            for t in node.targets:
                for nm in _targets(t):
                    bind(scope, nm, True)
                if not isinstance(t, ast.Name):
                    visit_all(ast.iter_child_nodes(t), scope, hs, cur_regions)
            visit(node.value, scope, hs, cur_regions)
            return
        if isinstance(node, ast.AnnAssign):
            if isinstance(node.target, ast.Name):
                bind(scope, node.target.id, True)
            else:
                visit_all(ast.iter_child_nodes(node.target), scope, hs, cur_regions)
            for part in (node.annotation, node.value):
                if part is not None:
                    visit(part, scope, hs, cur_regions)
            return
        if isinstance(node, ast.AugAssign):
            if isinstance(node.target, ast.Name):
                bind(scope, node.target.id, True)
                read_regions.append((node.target, scope, hs, list(cur_regions)))
            else:
                visit(node.target, scope, hs, cur_regions)
            visit(node.value, scope, hs, cur_regions)
            return
        if isinstance(node, ast.NamedExpr):
            s = scope
            while s != 0 and scope_kind[s] == "comp":
                s = scope_parent[s]
            bind(s, node.target.id, False)
            visit(node.value, scope, hs, cur_regions)
            return
        if isinstance(node, (ast.For, ast.AsyncFor)):
            visit(node.iter, scope, hs, cur_regions)
            for nm in _targets(node.target):
                bind(scope, nm, True)
            visit_all((*node.body, *node.orelse), scope, hs, cur_regions)
            return
        if isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                visit(item.context_expr, scope, hs, cur_regions)
                if item.optional_vars:
                    for nm in _targets(item.optional_vars):
                        bind(scope, nm, False)
            visit_all(node.body, scope, hs, cur_regions)
            return
        if isinstance(node, ast.ExceptHandler):
            if node.type:
                visit(node.type, scope, hs, cur_regions)
            if node.name:
                bind(scope, node.name, False)
            visit_all(node.body, scope, hs, cur_regions)
            return
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                nm = alias.asname or alias.name.split(".")[0]
                if nm != "*":
                    bind(scope, nm, False)
            return
        if isinstance(node, (ast.Global, ast.Nonlocal)):
            for nm in node.names:
                bind(scope, nm, False)
                if isinstance(node, ast.Global):
                    bind(0, nm, False)
            return
        if isinstance(node, ast.Delete):
            for t in node.targets:
                for nm in _targets(t):
                    bind(scope, nm, False)
            return
        if isinstance(node, ast.Match):
            visit(node.subject, scope, hs, cur_regions)
            for case in node.cases:
                for nm in _pattern_names(case.pattern):
                    bind(scope, nm, False)
                if case.guard:
                    visit(case.guard, scope, hs, cur_regions)
                visit_all(case.body, scope, hs, cur_regions)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            if not isinstance(node, ast.Lambda):
                bind(scope, node.name, True)
                visit_all(node.decorator_list, scope, hs, cur_regions)
            visit_all((*node.args.defaults, *(x for x in node.args.kw_defaults if x is not None)), scope, hs, cur_regions)
            inner = new_scope(scope, "fn", _param_names(node.args))
            visit(node.body, inner, hs, cur_regions) if isinstance(node, ast.Lambda) else visit_all(node.body, inner, hs, cur_regions)
            return
        if isinstance(node, ast.ClassDef):
            bind(scope, node.name, True)
            visit_all((*node.decorator_list, *node.bases, *(kw.value for kw in node.keywords)), scope, hs, cur_regions)
            visit_all(node.body, new_scope(scope, "class"), hs, cur_regions)
            return
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            inner = new_scope(scope, "comp")
            for idx, gen in enumerate(node.generators):
                visit(gen.iter, scope if idx == 0 else inner, hs, cur_regions)
                for nm in _targets(gen.target):
                    bind(inner, nm, True)
                visit_all(gen.ifs, inner, hs, cur_regions)
            visit_all((node.key, node.value) if isinstance(node, ast.DictComp) else (node.elt,), inner, hs, cur_regions)
            return
        if isinstance(node, ast.If):
            branches.append(node)
            cur: ast.If | None = node
            chain: list[ast.If] = []
            while cur is not None:
                chain.append(cur)
                clause_r = ("clause", id(cur))
                visit(cur.test, scope, hs, [*cur_regions, clause_r, id(cur.test)])
                visit_all(cur.body, scope, hs, [*cur_regions, clause_r, ("body", id(cur))])
                if len(cur.orelse) == 1 and isinstance(cur.orelse[0], ast.If):
                    cur = cur.orelse[0]
                else:
                    if cur.orelse:
                        visit_all(cur.orelse, scope, hs, [*cur_regions, ("else", id(cur))])
                    cur = None
            if_chains[id(node)] = chain
            return
        if isinstance(node, ast.IfExp):
            branches.append(node)
            for arm in (node.test, node.body, node.orelse):
                visit(arm, scope, hs, [*cur_regions, id(arm)])
            return
        visit_all(ast.iter_child_nodes(node), scope, hs, cur_regions)

    visit_all(tree.body, 0, [], [])

    def once(name: str) -> bool:
        return top_count.get(name, 0) == 1

    def origin(name: str, scope: int) -> str:
        s = scope
        while s != 0:
            sure = scopes_binds.get(s, {}).get(name)
            if sure is not None:
                return "local" if (sure and scope_kind[s] != "class") else "unsure"
            s = scope_parent[s]
        return "top"

    # Build top-level lookup set for reads that unambiguously refer to module globals.
    top_read_ids: set[int] = set()
    uses: dict[str, list[tuple[list[int], list[int]]]] = {}
    all_tracked = param_names_set | {h["name"] for h in holders}
    for name in all_tracked:
        uses[name] = []

    for node, scope, enc_holders, regions in read_regions:
        orig = origin(node.id, scope)
        if orig == "top":
            top_read_ids.add(id(node))
        if node.id in uses and orig != "local":
            # Exclude self-reference inside a holder of the same name.
            if any(holders[hid]["name"] == node.id for hid in enc_holders):
                continue
            uses[node.id].append((enc_holders, regions))

    # Only holders whose name is bound once at module level contribute to env.
    eval_holders = [h for h in holders if h["value"] is not None and once(h["name"])]

    # Collect which top-level names each expression/branch touches for fast per-param evaluation.
    def top_names_in(node: ast.AST) -> set[str]:
        found: set[str] = set()
        stack = [node]
        while stack:
            n = stack.pop()
            if isinstance(n, ast.Name) and id(n) in top_read_ids:
                found.add(n.id)
            else:
                stack.extend(ast.iter_child_nodes(n))
        return found

    holder_deps: dict[str, set[str]] = {}
    for h in eval_holders:
        deps = set()
        for nm in top_names_in(h["value"]):
            deps.add(nm)
            if nm in holder_deps:
                deps |= holder_deps[nm]
        holder_deps[h["name"]] = deps

    def expand_deps(names: set[str]) -> set[str]:
        out = set(names)
        for nm in list(names):
            if nm in holder_deps:
                out |= holder_deps[nm]
        return out

    param_branches: dict[str, list[int]] = {}
    param_holders: dict[str, list[int]] = {}
    for idx, h in enumerate(eval_holders):
        for dep in holder_deps[h["name"]]:
            param_holders.setdefault(dep, []).append(idx)
    for bidx, b in enumerate(branches):
        if isinstance(b, ast.IfExp):
            deps = expand_deps(top_names_in(b.test))
        else:
            deps = set()
            for c in if_chains[id(b)]:
                deps |= expand_deps(top_names_in(c.test))
        for dep in deps:
            param_branches.setdefault(dep, []).append(bidx)

    # Deduplicated candidate list for fixed-point reachability.
    seen_c: set[str] = set()
    holder_candidates: list[str] = []
    for h in holders:
        nm = h["name"]
        if uses.get(nm) and nm not in seen_c:
            seen_c.add(nm)
            holder_candidates.append(nm)

    return (read, top_count, holders, branches, if_chains, top_read_ids, uses, eval_holders, param_branches, param_holders, holder_candidates)


def idle_python(src: str, setting: dict, only: list[str] | None) -> list[str]:
    graph = _idle_graph(src)
    if graph is None:
        return []
    read, top_count, holders, branches, if_chains, top_read_ids, uses, eval_holders, param_branches, param_holders, holder_candidates = graph

    def once(name: str) -> bool:
        return top_count.get(name, 0) == 1

    base_env: dict[str, object] = {}
    for p in read["params"]:
        nm = p["name"]
        if once(nm):
            v = setting.get(nm, p["value"])
            base_env[nm] = _value_of_param(v)
    base_look = lambda n: base_env.get(n.id, UNKNOWN) if id(n) in top_read_ids else UNKNOWN
    for h in eval_holders:
        base_env[h["name"]] = _eval(h["value"], base_look)

    def eval_branch(b: ast.AST, look) -> tuple[list, list]:
        off = []
        decided = []
        if isinstance(b, ast.IfExp):
            k = _decide(b.test, look)
            if k is not UNKNOWN:
                decided.append(id(b.test))
                off.append(id(b.orelse) if k else id(b.body))
            return off, decided
        chain = if_chains[id(b)]
        taken = False
        for c in chain:
            if taken:
                off.append(("clause", id(c)))
                if c.orelse and not (len(c.orelse) == 1 and isinstance(c.orelse[0], ast.If)):
                    off.append(("else", id(c)))
                continue
            k = _decide(c.test, look)
            if k is UNKNOWN:
                continue
            decided.append(id(c.test))
            if k:
                taken = True
                if c.orelse and not (len(c.orelse) == 1 and isinstance(c.orelse[0], ast.If)):
                    off.append(("else", id(c)))
            else:
                off.append(("body", id(c)))
        return off, decided

    branch_base = [eval_branch(b, base_look) for b in branches]

    # Pre-compute base off/decided sets.
    base_off: set = set()
    base_decided: set = set()
    for off_l, dec_l in branch_base:
        base_off.update(off_l)
        base_decided.update(dec_l)

    # For each param `unknown`, recompute ONLY affected holders and affected branches.
    def is_idle(unknown: str) -> bool:
        if not uses.get(unknown):
            return False
        aff_b = param_branches.get(unknown, ())
        if not aff_b and not base_off and not base_decided:
            return False
        if aff_b:
            env = dict(base_env)
            if unknown in env:
                env[unknown] = UNKNOWN
            look = lambda n: env.get(n.id, UNKNOWN) if id(n) in top_read_ids else UNKNOWN
            for hidx in param_holders.get(unknown, ()):
                h = eval_holders[hidx]
                env[h["name"]] = UNKNOWN if h["name"] == unknown else _eval(h["value"], look)
            off = set(base_off)
            decided = set(base_decided)
            for bidx in aff_b:
                old_off, old_dec = branch_base[bidx]
                off.difference_update(old_off)
                decided.difference_update(old_dec)
                new_off, new_dec = eval_branch(branches[bidx], look)
                off.update(new_off)
                decided.update(new_dec)
        else:
            off = base_off
            decided = base_decided

        u_uses = uses[unknown]
        if all(not hs for hs, _ in u_uses):
            return all(any(r in off for r in rs) for _, rs in u_uses if not any(r in decided for r in rs))

        idle_names: set[str] = set()
        open_names = holder_candidates if unknown in holder_candidates else [*holder_candidates, unknown]
        grew = True
        while grew:
            grew = False
            for nm in open_names:
                if nm in idle_names:
                    continue
                if all(
                    any(r in off for r in rs) or any(holders[hid]["name"] in idle_names for hid in hs)
                    for hs, rs in uses[nm]
                    if not any(r in decided for r in rs)
                ):
                    idle_names.add(nm)
                    if nm == unknown:
                        return True
                    grew = True
        return unknown in idle_names

    targets = [p["name"] for p in read["params"] if only is None or p["name"] in only]
    return [nm for nm in targets if is_idle(nm)]


def first_active(src: str, name: str, trials: list[dict]) -> int:
    """Index of the first trial setting that activates `name`, skipping trials whose controls feed no branch test; -1 if none."""
    graph = _idle_graph(src)
    if graph is None:
        return -1
    controls = graph[8]
    for idx, setting in enumerate(trials):
        if any(k in controls for k in setting) and name not in idle_python(src, setting, [name]):
            return idx
    return -1


def main():
    sys.setrecursionlimit(2000)
    out = sys.stdout
    out.write('{"ready":true}\n')
    out.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            if not isinstance(req, dict) or "id" not in req:
                raise ValueError("malformed request")
            req_id = req["id"]
            op = req["op"]
            if op == "read":
                res = read_python(req["src"])
            elif op == "idle":
                res = idle_python(req["src"], req.get("setting") or {}, req.get("only"))
            elif op == "activate":
                res = first_active(req["src"], req["name"], req.get("trials") or [])
            else:
                raise ValueError(f"unknown op: {op}")
            out.write(json.dumps({"id": req_id, "result": res}, separators=(",", ":")) + "\n")
        except BaseException as e:
            out.write(json.dumps({"id": req_id, "error": f"{type(e).__name__}: {e}"}, separators=(",", ":")) + "\n")
        out.flush()


if __name__ == "__main__":
    main()

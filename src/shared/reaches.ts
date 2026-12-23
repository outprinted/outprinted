/**
 * What Python code reaches beyond drawing, read from its text: the modules
 * it imports, the few built-ins that open files or make code as it runs, and
 * the ways from an object to code's globals. Installing a kit or opening a shared part runs someone else's code
 * on this computer with no sandbox (src/commands/kits.ts, src/commands/open.ts),
 * and the site shows the same read on a kit's page,
 * so a person can see what it does before they decide. It is a guide, not a
 * guarantee: code written to hide what it does can get past a read of its
 * text, which is why every dialog that shows it says outprinted does not
 * check code for harm.
 */

/** What code reaches, each kind with the modules or calls that showed it, in the order they were met. */
export interface Reaches {
  /** Modules that only draw and count: build123d, math and the like. */
  draws: string[];
  /** Files on this computer: os, pathlib, open(), ... */
  files: string[];
  /** Other computers: socket, urllib, requests, ... */
  internet: string[];
  /** Other programs and the system itself: subprocess, ctypes, sys, ... */
  programs: string[];
  /** Code made as it runs, which a read of the text cannot see: eval, exec, importlib, ... */
  hidden: string[];
  /** Modules the app does not come with, so the code cannot run here. */
  missing: string[];
}

export type ReachKind = Exclude<keyof Reaches, "draws">;

/** Each kind beyond drawing, in the words the dialogs and the site show, most worrying first. */
export const REACH_WORDS: Record<ReachKind, string> = {
  hidden: "Makes code as it runs, which can't be read here",
  programs: "Runs other programs or reaches into the system",
  internet: "Talks to other computers over the internet",
  files: "Reads or writes files on this computer",
  missing: "Needs packages the app doesn't come with, so it won't build",
};

/** True when the code only draws: nothing of it reaches files, the internet, other programs, or code it hides, and it needs nothing missing. */
export const onlyDraws = (r: Reaches): boolean => (Object.keys(REACH_WORDS) as ReachKind[]).every((k) => r[k].length === 0);

/**
 * Every top-level module of the app's Python (3.13's sys.stdlib_module_names
 * and what build123d/requirements.lock installs), each under what it reaches.
 * A module of none of them is missing, but for the standard library's private
 * ones (`_socket`, `_posixsubprocess`, …), which reach the system.
 */
const DRAWS = new Set([
  "__future__", "abc", "array", "ast", "base64", "binascii", "bisect", "calendar", "cmath", "cmd", "collections", "colorsys",
  "contextlib", "contextvars", "copy", "copyreg", "csv", "dataclasses", "datetime", "decimal", "difflib", "encodings", "enum", "errno",
  "fnmatch", "fractions", "functools", "getopt", "graphlib", "hashlib", "heapq", "hmac", "html", "ipaddress", "itertools", "json", "keyword",
  "math", "numbers", "nturl2path", "opcode", "operator", "optparse", "pickletools", "pprint", "pydoc_data", "pyexpat", "queue", "quopri",
  "random", "re", "reprlib", "sched", "secrets", "shlex", "sre_compile", "sre_constants", "sre_parse", "stat", "statistics", "string",
  "stringprep", "struct", "symtable", "textwrap", "this", "threading", "time", "token", "tomllib", "traceback", "types", "typing",
  "unicodedata", "uuid", "warnings", "weakref", "xml", "zlib", "zoneinfo",
  "build123d", "bd_warehouse", "bd_materials", "OCP", "ocp_gordon", "ocpsvg", "ocp_vscode", "cadquery_ocp_proxy", "numpy", "scipy",
  "ezdxf", "svgpathtools", "svgelements", "svgwrite", "fontTools", "trianglesolver", "anytree", "lib3mf", "webcolors",
  "typing_extensions", "pyparsing",
]);

const FILES = new Set([
  "argparse", "os", "pathlib", "shutil", "glob", "io", "tempfile", "pickle", "shelve", "sqlite3", "zipfile", "tarfile", "gzip", "bz2", "lzma", "fileinput",
  "filecmp", "mmap", "dbm", "platformdirs", "PIL", "cloudpickle", "configparser", "plistlib", "netrc", "mailbox", "logging", "codecs",
  "tokenize", "gettext", "mimetypes", "wave", "linecache", "genericpath", "posixpath", "ntpath", "modulefinder", "pyclbr", "tabnanny",
  "zipapp", "pstats",
]);

const INTERNET = new Set([
  "socket", "ssl", "http", "urllib", "urllib3", "requests", "httpx", "aiohttp", "ftplib", "smtplib", "poplib", "imaplib", "telnetlib", "xmlrpc",
  "websocket", "websockets", "asyncio", "select", "selectors", "socketserver", "certifi", "idna", "charset_normalizer", "email", "nntplib",
  "wsgiref",
]);

const PROGRAMS = new Set([
  "subprocess", "multiprocessing", "concurrent", "ctypes", "cffi", "signal", "pty", "pexpect", "ptyprocess", "psutil", "sys", "webbrowser",
  "joblib", "threadpoolctl", "resource", "fcntl", "termios", "winreg", "msvcrt", "posix", "nt", "atexit", "gc", "faulthandler",
  "sysconfig", "site", "platform", "getpass", "pwd", "grp", "IPython", "jedi", "pdb", "trace", "tracemalloc", "locale", "readline",
  "rlcompleter", "curses", "tty", "tkinter", "turtle", "turtledemo", "idlelib", "antigravity", "pydoc", "unittest", "venv", "ensurepip",
  "syslog", "winsound", "pip", "prompt_toolkit", "matplotlib_inline", "ipython_pygments_lexers", "isympy",
]);

const HIDDEN = new Set([
  "importlib", "builtins", "marshal", "code", "codeop", "runpy", "pkgutil", "zipimport", "imp", "dis", "inspect", "timeit", "doctest", "cProfile",
  "profile", "bdb", "compileall", "py_compile",
]);

/**
 * Names that reach beyond drawing by themselves, with nothing imported:
 * built-ins called or only named (`o = open`), and the ways from any object
 * to a module's globals or a frame's, written as attributes.
 */
const NAMED: Array<[RegExp, ReachKind, (name: string) => string]> = [
  [/(?<![\w.])(open)\b/g, "files", (n) => `${n}()`],
  [/(?<![\w.])(eval|exec|compile|__import__|globals|vars|__builtins__)\b/g, "hidden", (n) => (n.startsWith("__b") ? n : `${n}()`)],
  [/\b(__subclasses__|__globals__|__code__|__closure__|__loader__|__spec__|f_globals|f_builtins|f_locals|f_back|tb_frame|gi_frame|cr_frame|ag_frame|CodeType|FunctionType)\b/g, "hidden", (n) => n],
  [/(?<![\w.])(breakpoint)\b/g, "programs", (n) => `${n}()`],
  [/\b(OSD_Process|OSD_Environment)\b/g, "programs", (n) => n],
];

/**
 * Python's text with its comments and the insides of its strings blanked, so
 * an import written in a docstring is not read as one; what an f-string (or a
 * t-string) runs between its braces is kept, as it is code.
 */
function codeOnly(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const formatted = /[fFtT]/.test(/(?:^|\W)([A-Za-z]{1,2})$/.exec(out.slice(-3))?.[1] ?? "");
      const triple = text.startsWith(c.repeat(3), i);
      const end = triple ? c.repeat(3) : c;
      out += '""';
      i += end.length;
      let depth = 0;
      while (i < text.length && !(depth === 0 && text.startsWith(end, i))) {
        const at = text[i]!;
        if (formatted && at === "{" && depth === 0 && text[i + 1] === "{") i += 2;
        else if (formatted && (depth > 0 || at === "{")) {
          depth += at === "{" ? 1 : at === "}" ? -1 : 0;
          out += depth > 0 ? at : " ";
          i++;
        } else if (at === "\\") i += 2;
        else if (!triple && at === "\n") break;
        else {
          if (at === "\n") out += "\n";
          i++;
        }
      }
      i += end.length;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** The modules a program's text imports, top-level names, with relative imports (`from . import x`) left out: those are its own. */
function importsOf(text: string): string[] {
  const code = codeOnly(text)
    .replace(/\\\r?\n/g, " ")
    .replace(/\(([^()]*)\)/g, (whole: string, inside: string) => (inside.includes("\n") ? `(${inside.replace(/\r?\n/g, " ")})` : whole));
  const found: string[] = [];
  // A colon starts a statement as well: `if x: import os`.
  for (const statement of code.split(/\r?\n|;|:/)) {
    const line = statement.trim();
    const from = /^from\s+([\w.]+)\s+import\b/.exec(line);
    if (from) {
      if (!from[1]!.startsWith(".")) found.push(from[1]!.split(".")[0]!);
      continue;
    }
    const plain = /^import\s+(.+)$/.exec(line);
    if (plain) for (const part of plain[1]!.split(",")) {
      const name = /^\s*([\w.]+)/.exec(part)?.[1];
      if (name) found.push(name.split(".")[0]!);
    }
  }
  return [...new Set(found)];
}

/** What a set of Python files reaches, `own` naming the top-level modules that are theirs (the kit's own package, the project's own files): what they import of each other is no reach. */
export function reachesOf(files: Array<{ path: string; text: string }>, own: Iterable<string> = []): Reaches {
  const mine = new Set(own);
  for (const f of files) {
    const top = f.path.split("/")[0]!;
    mine.add(top.endsWith(".py") ? top.slice(0, -3) : top);
  }
  const r: Reaches = { draws: [], files: [], internet: [], programs: [], hidden: [], missing: [] };
  const add = (kind: keyof Reaches, what: string) => {
    if (!r[kind].includes(what)) r[kind].push(what);
  };
  for (const f of files) {
    if (!f.path.endsWith(".py")) continue;
    // Python normalizes identifiers with NFKC (PEP 3131), so normalize before scanning.
    const text = f.text.normalize("NFKC");
    // A module of the app's Python is read as what it is even where a file of the code has its name.
    for (const name of importsOf(text)) {
      if (DRAWS.has(name)) add("draws", name);
      else if (HIDDEN.has(name)) add("hidden", name);
      else if (PROGRAMS.has(name)) add("programs", name);
      else if (INTERNET.has(name)) add("internet", name);
      else if (FILES.has(name)) add("files", name);
      else if (mine.has(name)) continue;
      else if (name.startsWith("_")) add("programs", name);
      else add("missing", name);
    }
    const code = codeOnly(text);
    for (const [pattern, kind, what] of NAMED) for (const m of code.matchAll(pattern)) add(kind, what(m[1]!));
  }
  return r;
}

/** Top-level module names a kit may not take, since a part that installs it would hide one the app's Python already has. */
export const takenModule = (name: string): boolean => DRAWS.has(name) || FILES.has(name) || INTERNET.has(name) || PROGRAMS.has(name) || HIDDEN.has(name) || name === "main";

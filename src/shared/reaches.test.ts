import { describe, expect, it } from "vitest";
import { onlyDraws, reachesOf, takenModule } from "./reaches";

describe("reachesOf", () => {
  it("reads plain, dotted, aliased, parenthesized and continued imports, and leaves relative ones out", () => {
    const text = [
      "import math, os.path as p",
      "from build123d import (",
      "    Box,",
      "    Cylinder,",
      ")",
      "from .bins import bin",
      "from . import grid",
      "import numpy \\",
      "    as np",
      "x = 1; import socket",
    ].join("\n");
    expect(reachesOf([{ path: "main.py", text }])).toEqual({ draws: ["math", "build123d", "numpy"], files: ["os"], internet: ["socket"], programs: [], hidden: [], missing: [] });
  });

  it("reads no import out of a comment or a string", () => {
    const text = ['"""', "import subprocess", '"""', "# import socket", "s = 'import ctypes'", "from build123d import *"].join("\n");
    expect(reachesOf([{ path: "main.py", text }])).toEqual({ draws: ["build123d"], files: [], internet: [], programs: [], hidden: [], missing: [] });
  });

  it("says a kit that only draws only draws, its own modules taken as its own", () => {
    const r = reachesOf([
      { path: "gridfinity/__init__.py", text: "from gridfinity.bins import bin\nfrom .grid import base\nimport math" },
      { path: "gridfinity/bins.py", text: "from build123d import *\nfrom bd_warehouse.thread import IsoThread" },
      { path: "gridfinity/README.md", text: "import os  # only in the docs" },
    ]);
    expect(r).toEqual({ draws: ["math", "build123d", "bd_warehouse"], files: [], internet: [], programs: [], hidden: [], missing: [] });
    expect(onlyDraws(r)).toBe(true);
  });

  it("names what reaches further, the built-in calls among it", () => {
    const r = reachesOf([
      { path: "main.py", text: "import requests\nimport subprocess\nfrom pathlib import Path\nimport leftpad\ndata = open('x').read()\nexec(data)" },
    ]);
    expect(r).toEqual({ draws: [], files: ["pathlib", "open()"], internet: ["requests"], programs: ["subprocess"], hidden: ["exec()"], missing: ["leftpad"] });
    expect(onlyDraws(r)).toBe(false);
  });

  it("reads what hides in a one-line block, an f-string, a built-in only named, or a way to the globals", () => {
    const text = [
      "if True: import os",
      "name = f\"{__import__('socket')} {{literal}}\"",
      "o = open",
      "grab = ().__class__.__bases__[0].__subclasses__()",
      "says = f'open the lid'",
    ].join("\n");
    expect(reachesOf([{ path: "main.py", text }])).toEqual({ draws: [], files: ["os", "open()"], internet: [], programs: [], hidden: ["__import__()", "__subclasses__"], missing: [] });

    const unicode = "ｅｖａｌ('1')\nimport argparse\nfrom OCP.OSD import OSD_Process\n";
    expect(reachesOf([{ path: "main.py", text: unicode }])).toEqual({
      draws: ["OCP"],
      files: ["argparse"],
      internet: [],
      programs: ["OSD_Process"],
      hidden: ["eval()"],
      missing: [],
    });
  });

  it("reads a module of the app's Python as what it is, even where a file of the code has its name", () => {
    const r = reachesOf([
      { path: "main.py", text: "import subprocess\nimport tomllib\nimport _socket\nimport helpers" },
      { path: "subprocess.py", text: "" },
      { path: "helpers.py", text: "" },
    ]);
    expect(r).toEqual({ draws: ["tomllib"], files: [], internet: [], programs: ["subprocess", "_socket"], hidden: [], missing: [] });
  });

  it("takes a part's own files and folders as its own", () => {
    const r = reachesOf([
      { path: "main.py", text: "from parts import hinge\nimport gridfinity" },
      { path: "parts.py", text: "from build123d import *" },
      { path: "gridfinity/__init__.py", text: "" },
    ]);
    expect(onlyDraws(r)).toBe(true);
  });
});

describe("takenModule", () => {
  it("keeps a kit from hiding a module the app's Python has", () => {
    expect(["math", "build123d", "os", "main", "tomllib", "unittest"].map(takenModule)).toEqual([true, true, true, true, true, true]);
    expect(takenModule("gridfinity")).toBe(false);
  });
});

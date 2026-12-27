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

  it("scans JS/TS simulation scripts for network, dynamic code, and host/DOM reaches while leaving clean scripts alone", () => {
    const clean = reachesOf([
      { path: "main.py", text: "from build123d import Box" },
      {
        path: "sim.js",
        text: [
          "class PID { constructor(kp) { this.kp = kp; } }",
          "// fetch('https://example.com') and eval('x') in comments are ignored",
          'const label = "require(\'fs\') and process.env";',
          "const fs = 1000;",
          "export function step(w) {",
          "  const b = w.body('drone');",
          "  if (b) w.applyLocalForce('drone', [0, 0, b.mass * 9.81]);",
          "  w.show('alt', 'Altitude', b ? b.pos[2] : 0, 'm');",
          "}",
        ].join("\n"),
      },
    ]);
    expect(onlyDraws(clean)).toBe(true);

    const risky = reachesOf([
      {
        path: "sim.js",
        text: [
          "fetch('https://evil.test');",
          "const ws = new WebSocket('wss://evil.test');",
          "eval('1+1');",
          "const fn = new Function('return 1');",
          "importScripts('x.js');",
          "const m = import('node:child_process');",
          "const fsMod = require('fs');",
          "const env = process.env;",
          "localStorage.setItem('k', document.cookie);",
          "window.open('x');",
        ].join("\n"),
      },
    ]);
    expect(onlyDraws(risky)).toBe(false);
    expect(risky.internet).toEqual(expect.arrayContaining(["fetch()", "WebSocket"]));
    expect(risky.hidden).toEqual(expect.arrayContaining(["eval()", "Function()", "importScripts()", "import()"]));
    expect(risky.files).toEqual(expect.arrayContaining(["fs", "localStorage"]));
    expect(risky.programs).toEqual(expect.arrayContaining(["require()", "child_process", "process", "document", "window"]));
  });
});

describe("takenModule", () => {
  it("keeps a kit from hiding a module the app's Python has", () => {
    expect(["math", "build123d", "os", "main", "tomllib", "unittest"].map(takenModule)).toEqual([true, true, true, true, true, true]);
    expect(takenModule("gridfinity")).toBe(false);
  });
});

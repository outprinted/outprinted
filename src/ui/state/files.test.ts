import { describe, expect, it } from "vitest";
import { linkedPath } from "./files";

const ID = "6c1f0a52-3b7e-4d19-9a84-5e2d7c90b1f3";
const HOME = "/home/me/.app/documents/workspaces";
const named = (address: string) => linkedPath(address, ID);

describe("the project's file an address in a reply names", () => {
  it("is the one at that place in the document's folder, however the computer writes it", () => {
    expect(named(`file://${HOME}/${ID}/main.py`)).toBe("main.py");
    expect(named(`file://${HOME}/${ID}/firmware/src/main.cpp`)).toBe("firmware/src/main.cpp");
    expect(named(`${HOME}/${ID}/notes/fit.md`)).toBe("notes/fit.md");
    expect(named(`file:///C:/Users/me/.app/documents/workspaces/${ID}/main.py`)).toBe("main.py");
    expect(named(`C:\\Users\\me\\.app\\documents\\workspaces\\${ID}\\notes\\fit.md`)).toBe("notes/fit.md");
    expect(named(`file://wsl.localhost/Ubuntu${HOME}/${ID}/main.py`)).toBe("main.py");
  });

  it("is one named from the top of the project, its steps up and down followed", () => {
    expect(named("main.py")).toBe("main.py");
    expect(named("./notes/fit.md")).toBe("notes/fit.md");
    expect(named("docs/../images/fit.png")).toBe("images/fit.png");
  });

  it("is read without its line, and with its spaces and letters as the file has them", () => {
    expect(named("main.py:42")).toBe("main.py");
    expect(named(`file://${HOME}/${ID}/main.py#L12-L20`)).toBe("main.py");
    expect(named(`${HOME}/${ID}/main.py:12:3`)).toBe("main.py");
    expect(named("assets/front%20view%20%C3%B85.png")).toBe("assets/front view ø5.png");
    expect(named("notes/100%.md")).toBe("notes/100%.md");
  });

  it("is none for a folder, another document's file, and a file of anywhere else", () => {
    expect(named(`file://${HOME}/${ID}/firmware/`)).toBeUndefined();
    expect(named(`file://${HOME}/${ID}/`)).toBeUndefined();
    expect(named(`file://${HOME}/0f81a9d1-0000-4000-8000-000000000000/main.py`)).toBeUndefined();
    expect(named("/etc/hosts")).toBeUndefined();
    expect(named("file:///C:/Windows/win.ini")).toBeUndefined();
    expect(named("../other/main.py")).toBeUndefined();
    expect(named("")).toBeUndefined();
  });
});

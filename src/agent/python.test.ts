import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { siteIn } from "../cad/build123d/locate";
import { locatePython } from "../cad/build123d/run";
import { agentsPython } from "./python";

const run = promisify(execFile);
const python = locatePython();
const home = mkdtempSync(join(tmpdir(), "agents-python-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** What a command of an agent's prints, run as the agent runs it: by name from its PATH, in the environment it is given; not what the machine's fontconfig says of its own files. */
async function said(env: NodeJS.ProcessEnv, command: string, args: string[]): Promise<{ out: string; err: string }> {
  const { stdout, stderr } = await run(command, args, { env, cwd: home }).catch((e: { stdout: string; stderr: string }) => e);
  const err = stderr.split("\n").filter((line) => !line.startsWith("Fontconfig "));
  return { out: stdout.trim(), err: err.join("\n").trim() };
}

const IMPORTED = "import build123d, sys; print(build123d.__version__, build123d.__file__, getattr(build123d, '_cad_fixed', False), sys.base_prefix)";

/** The build123d the lock pins. */
const VERSION = /^build123d==(\S+)/m.exec(readFileSync(join(import.meta.dirname, "..", "..", "build123d", "requirements.lock"), "utf8"))?.[1];

describe.skipIf(!python)("the coding agents' Python", () => {
  const site = python ? siteIn(python.dir)! : "";
  const base: NodeJS.ProcessEnv = { PATH: ["/usr/bin", "/bin"].join(delimiter), HOME: home };
  const agents = join(home, "agents");

  it("holds each package of the lock as a program imports it, with its distribution's version", async () => {
    const env = { ...base, ...(await agentsPython(agents, base, python)) };
    const held = JSON.parse((await said(env, "python3", ["-c", "import json, sys; print(json.dumps(sys.meta_path[0].pinned))"])).out) as Record<string, [string, string]>;
    expect(held.build123d).toEqual(["build123d", VERSION]);
    expect(held.OCP?.[0]).toBe("cadquery_ocp_novtk");
    expect(Object.keys(held)).toEqual(expect.arrayContaining(["bd_warehouse", "numpy", "scipy", "typing_extensions", "pypdfium2_raw"]));
    // Not svgelements' tests, which would hide the standard library's, nor the stand-ins setup.sh adds, which a real copy replaces.
    expect(Object.keys(held)).not.toEqual(expect.arrayContaining(["test"]));
    expect(Object.keys(held)).not.toEqual(expect.arrayContaining(["requests"]));
  });

  it("runs python and python3 as the app's own, with the build123d, fonts and fixes a build has", async () => {
    const env = { ...base, ...(await agentsPython(agents, base, python)) };
    expect(env.PATH?.split(delimiter)).toEqual([join(agents, "venv", "bin"), "/usr/bin", "/bin"]);
    expect(env.VIRTUAL_ENV).toBe(join(agents, "venv"));
    expect(env.PYTHONPATH).toBe(join(agents, "site"));
    for (const command of ["python", "python3"]) {
      const { out, err } = await said(env, command, ["-c", IMPORTED]);
      const [version, file, fixed, prefix] = out.split(" ");
      expect({ version, theirs: file?.startsWith(site), fixed, prefix, err }).toEqual({ version: VERSION, theirs: true, fixed: "True", prefix: dirname(dirname(python!.bin)), err: "" });
    }
    const fonts = await said(env, "python3", ["-c", "import build123d.text as t; print(t.FontManager._shipped_ready)"]);
    expect(fonts.out).toBe("True");
  });

  it("sets aside a copy of another version an environment made from it holds, and says so", async () => {
    const env = { ...base, ...(await agentsPython(agents, base, python)) };
    const own = (await said(env, "python3", ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"])).out;
    mkdirSync(join(own, "build123d"), { recursive: true });
    writeFileSync(join(own, "build123d", "__init__.py"), "__version__ = '0.15.0'\n");
    mkdirSync(join(own, "build123d-0.15.0.dist-info"), { recursive: true });
    const { out, err } = await said(env, "python3", ["-c", IMPORTED]);
    expect(out.split(" ")[0]).toBe(VERSION);
    expect(err).toBe(`build123d is the app's own ${VERSION}, the one build_project builds with: the 0.15.0 in ${own} is not used.`);
    rmSync(join(own, "build123d"), { recursive: true });
    rmSync(join(own, "build123d-0.15.0.dist-info"), { recursive: true });
  });

  it("gives an environment made from it without the app's packages, as uv makes a script's, the app's after its own", async () => {
    const env = { ...base, ...(await agentsPython(agents, base, python)) };
    const script = join(home, "script");
    await run(python!.bin, ["-I", "-m", "venv", "--without-pip", script]);
    const { out, err } = await said(env, join(script, "bin", "python"), ["-c", `${IMPORTED}; import sklearn`]);
    expect({ version: out.split(" ")[0], err }).toEqual({ version: VERSION, err: "" });
  });

  it("keeps build123d and OCP out of any other Python, and runs the sitecustomize that Python has", async () => {
    const env = { ...base, ...(await agentsPython(agents, base, python)) };
    // The app's Python as another: its sitecustomize told the app's is elsewhere.
    const held = join(home, "other");
    const theirs = join(home, "theirs");
    mkdirSync(held, { recursive: true });
    mkdirSync(theirs, { recursive: true });
    const ours = readFileSync(join(agents, "site", "sitecustomize.py"), "utf8");
    writeFileSync(join(held, "sitecustomize.py"), ours.replace(JSON.stringify(dirname(dirname(python!.bin))), JSON.stringify(join(home, "elsewhere"))));
    writeFileSync(join(theirs, "sitecustomize.py"), "print('theirs ran')\n");
    const other = { ...env, PYTHONPATH: [held, theirs].join(delimiter) };
    const refused = await said(other, "python3", ["-c", "import build123d"]);
    expect(refused.out).toBe("theirs ran");
    expect(refused.err).toContain(`ModuleNotFoundError: build123d and OCP are the app's own, in its Python: run this with python3 (${join(agents, "venv", "bin", "python3")})`);
    expect((await said(other, "python3", ["-c", "import json, numpy; print('fine')"])).out).toBe("theirs ran\nfine");
  });
});

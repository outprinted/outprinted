import { expect, it } from "vitest";
import { loginPath } from "./shellPath.ts";

/**
 * The PATH the server and its agents start with on a Mac opened from
 * Finder: the login shell's, between the marks, whatever its profile
 * prints around it, then the app's own entries it lacks; a shell slow to
 * answer is waited for once more; launchctl's where no shell answers;
 * Windows's own as it is.
 */
const LAUNCHD = "/usr/bin:/bin:/usr/sbin:/sbin";

it("takes the login shell's PATH, whatever its profile prints, before launchd's", async () => {
  const asked: string[] = [];
  const path = await loginPath({
    platform: "darwin",
    shell: "/bin/zsh",
    path: LAUNCHD,
    run: async (file, args) => {
      asked.push(`${file} ${args[0]}`);
      return `Welcome back!\n__PATH_FROM_THE_LOGIN_SHELL__/opt/homebrew/bin:/Users/a/.local/bin:/usr/bin:/bin__PATH_FROM_THE_LOGIN_SHELL__`;
    },
  });
  expect(path).toBe("/opt/homebrew/bin:/Users/a/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  expect(asked).toEqual(["/bin/zsh -ilc"]);
});

it("waits once more for a slow shell, then takes launchctl's; and on Windows asks nothing", async () => {
  const waits: number[] = [];
  const path = await loginPath({
    platform: "darwin",
    shell: undefined,
    path: LAUNCHD,
    run: async (file, _args, timeoutMs) => {
      waits.push(timeoutMs);
      return file === "/bin/launchctl" ? "/usr/local/bin:/usr/bin\n" : null;
    },
  });
  expect(waits).toEqual([5_000, 20_000, 2_000]);
  expect(path).toBe("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  expect(await loginPath({ platform: "win32", shell: undefined, path: "C:\\Windows", run: async () => "x" })).toBe("C:\\Windows");
});

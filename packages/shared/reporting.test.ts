import { describe, expect, it, vi } from "vitest";

import { githubIssuesUrl, githubIssueUrl, newIds, postReport, scrubbed, scrubbedBody, sendReport, withdrawSent } from "./reporting.ts";

describe("what a report sends", () => {
  it("says a path under the home folder from ~, on each system and as Windows names WSL's, this computer's home whatever its name", () => {
    expect(scrubbed("could not read /home/alex/.app/store/current.json")).toBe("could not read ~/.app/store/current.json");
    expect(scrubbed("/Users/alex/Library/Caches/x and /Users/alex")).toBe("~/Library/Caches/x and ~");
    expect(scrubbed(String.raw`C:\Users\Alex\AppData\Local\app\runtime.log`)).toBe(String.raw`~\AppData\Local\app\runtime.log`);
    expect(scrubbed("C:/Users/Alex/AppData/Local/app/runtime.log")).toBe("~/AppData/Local/app/runtime.log");
    expect(scrubbed(String.raw`\\wsl.localhost\Ubuntu\home\alex\.app`)).toBe(String.raw`~\.app`);
    expect(scrubbed("//wsl.localhost/Ubuntu/home/alex/.app")).toBe("~/.app");
    expect(scrubbed("/mnt/c/Users/Alex/AppData/Roaming/SomeTool/SomeTool.conf")).toBe("~/AppData/Roaming/SomeTool/SomeTool.conf");
    expect(scrubbed("/srv/people/ana/.app/key", ["/srv/people/ana"])).toBe("~/.app/key");
  });

  it("scrubs forward-slash Windows paths and usernames with spaces without eating adjacent prose", () => {
    expect(scrubbed(String.raw`C:\Users\Jane Doe\AppData\Local\app\runtime.log`)).toBe(String.raw`~\AppData\Local\app\runtime.log`);
    expect(scrubbed("C:/Users/Jane Doe/AppData/Local/app/runtime.log")).toBe("~/AppData/Local/app/runtime.log");
    expect(scrubbed("c:/users/Jane Doe/AppData/Local/app/runtime.log")).toBe("~/AppData/Local/app/runtime.log");
    expect(scrubbed(String.raw`C:\Users\Jane Doe/main.py`)).toBe("~/main.py");
    expect(scrubbed("/Users/Jane Doe/Library/Caches/app")).toBe("~/Library/Caches/app");
    expect(scrubbed("/home/jane doe/.app/store/current.json")).toBe("~/.app/store/current.json");
    expect(scrubbed(String.raw`\\wsl.localhost\Ubuntu\home\jane doe\.app`)).toBe(String.raw`~\.app`);
    expect(scrubbed("//wsl.localhost/Ubuntu/home/jane doe/.app")).toBe("~/.app");
    expect(scrubbed("C:/srv/Jane Doe/project/main.py", [String.raw`C:\srv\Jane Doe`])).toBe("~/project/main.py");
    expect(scrubbed(String.raw`C:\Users\JANE~1\AppData\Local`)).toBe(String.raw`~\AppData\Local`);
    expect(scrubbed("could not read /Users/alex and /home/bob/x")).toBe("could not read ~ and ~/x");
    expect(scrubbed("could not read /Users/alex and ~/x")).toBe("could not read ~ and ~/x");
    expect(scrubbed('missing "/Users/alex" in log')).toBe('missing "~" in log');
  });

  it("sends no web address, no e-mail address, and no network address", () => {
    expect(scrubbed("fetch https://downloads.example.com/app/manifest.json?key=abc failed")).toBe("fetch <address> failed");
    expect(scrubbed("fetch https://alice:secret@host.example/path?token=xyz failed")).toBe("fetch <address> failed");
    expect(scrubbed("the app at http://127.0.0.1:47123/api/enter?code=1 and 192.168.1.20:8883")).toBe("the app at <address> and <address>");
    expect(scrubbed("ipv6 [fd7a:115c:a1e0::1]:47123 and fe80::1 and box.tailnet.ts.net and printer.local")).toBe("ipv6 <address> and <address> and <address> and <address>");
    expect(scrubbed("mail ana.b@example.org or root@192.168.1.5 or hi@sub.xn--bcher-kva.example")).toBe("mail <e-mail> or <e-mail> or <e-mail>");
  });

  it("scrubs JSON-escaped Windows paths, UNC shares, lowercase user paths, spaced HOME values, API keys, JWTs, and printer serials", () => {
    expect(scrubbed('{"path":"C:\\\\Users\\\\Alice\\\\AppData\\\\Local\\\\app"}')).toBe('{"path":"~\\\\AppData\\\\Local\\\\app"}');
    expect(scrubbed(String.raw`\\DESKTOP-BOX\Users\Alice\file.step and \\FILESERVER\share\doc.3mf`)).toBe(String.raw`~\file.step and <unc-path>`);
    expect(scrubbed("/users/alice/docs/a.py and /HOME/bob/b.py")).toBe("~/docs/a.py and ~/b.py");
    expect(scrubbed("HOME=C:\\Users\\Jane Doe\nnext")).toBe("HOME=~\nnext");
    expect(scrubbed("c:/srv/jane doe/main.py", [String.raw`C:\srv\Jane Doe`])).toBe("~/main.py");
    const fakeBearer = `${"Bearer"} ${"tok_1234567890abcdef"}`;
    const fakeKey = `${"sk-"}${"proj1234567890abcdef"}`;
    const fakeJwt = `${"eyJhbGciOiJIUzI1NiJ9"}.${"eyJzdWIiOiIxMjM0NTY3ODkwIn0"}.${"signature12345"}`;
    expect(scrubbed(`Authorization: ${fakeBearer} and key ${fakeKey}`)).toBe("Authorization: Bearer <redacted> and key <redacted>");
    expect(scrubbed(`jwt ${fakeJwt}`)).toBe("jwt <redacted>");
    expect(scrubbed("printer 09400ATEST00001 access_code=12345678")).toBe("printer <printer-serial> access_code=<redacted>");
    expect(scrubbed("printer 22E00ATEST00001 and 31b00atest00002")).toBe("printer <printer-serial> and <printer-serial>");
    expect(scrubbed('{"access_code":"12345678","url":"https://a.test/x"}')).toBe('{"access_code":"<redacted>","url":"<address>"}');
    expect(scrubbed("see (https://example.com/a?key=1).")).toBe("see (<address>).");
    expect(scrubbed("HOME=/Users/Jane Doe PATH=/usr/bin USER=alice")).toBe("HOME=~ PATH=/usr/bin USER=<redacted>");
    expect(scrubbed(String.raw`USERPROFILE=D:\Profiles\Alice`)).toBe("USERPROFILE=~");
    expect(scrubbed(String.raw`{"p":"\/home\/alice\/.app"}`)).toBe(String.raw`{"p":"~\/.app"}`);
    expect(scrubbed('dir "C:\\Users\\Jane Doe" failed')).toBe('dir "~" failed');
    expect(scrubbed("WSL (CorpDistro) did not answer")).toBe("WSL did not answer");
    const trailingBearer = `${"Bearer"} ${"abc12345="}`;
    const fakeBasic = `${"Authorization:"} ${"Basic"} ${"YWxpY2U6c2VjcmV0"}`;
    const fakePem = `${"-----BEGIN"} ${"PRIVATE KEY-----"}\nMIIEvQIBADANBg\n${"-----END"} ${"PRIVATE KEY-----"}`;
    expect(scrubbed(`hdr ${trailingBearer} and ${fakeBasic}`)).toBe("hdr Bearer <redacted> and Authorization: Basic <redacted>");
    expect(scrubbed(`pem ${fakePem} done`)).toBe("pem <redacted> done");
    expect(scrubbed("GET /api/enter?code=secret123&token=xyz999&other=1")).toBe("GET /api/enter?code=<redacted>&token=<redacted>&other=1");
    expect(scrubbed("fe80::1: refused; fd7a:115c:a1e0::1/64; fd7a:115c:a1e0::42.; <fd7a::1>")).toBe("<address>: refused; <address>/64; <address>.; <<address>>");
  });

  it("preserves C++ symbols, Python slices, and code stack frames while running linearly on adversarial inputs", () => {
    expect(scrubbed("TopoDS::Face Mesh::Add face::0 :: a[::2] xs[::1] arr[::] render@app.js:42 build@main.py")).toBe(
      "TopoDS::Face Mesh::Add face::0 :: a[::2] xs[::1] arr[::] render@app.js:42 build@main.py",
    );
    const start = performance.now();
    const evil = `${"a.a.".repeat(10_000)} ${"0:".repeat(10_000)} ${"x@".repeat(10_000)}`;
    scrubbed(evil);
    expect(performance.now() - start).toBeLessThan(250);
  });

  it("keeps versions, numbers, timestamps, and words as they are", () => {
    expect(scrubbedBody({ reason: "2026-12-22T00:41:40.656Z numpy 2.1.0 on python3.13 ended: PermissionError", times: 2, gone: undefined })).toEqual({
      reason: "2026-12-22T00:41:40.656Z numpy 2.1.0 on python3.13 ended: PermissionError",
      times: 2,
    });
  });

  it("surfaces receiver HTTP status and error messages in postReport while keeping sendReport boolean", async () => {
    const report = { ...newIds(), kind: "bug" as const, version: "0.1.0", system: "linux-x64", title: "Bug", body: { happened: "oops" } };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockResolvedValueOnce(Response.json({ ok: true }, { status: 200 }));
      expect(await postReport("https://receiver.test/api/reports", report)).toEqual({ ok: true });

      fetchSpy.mockResolvedValueOnce(Response.json({ ok: false, error: "Too many reports from this network this hour: try again later." }, { status: 429 }));
      expect(await postReport("https://receiver.test/api/reports", report)).toEqual({
        ok: false,
        status: 429,
        error: "Too many reports from this network this hour: try again later.",
      });

      fetchSpy.mockResolvedValueOnce(new Response("down", { status: 503 }));
      expect(await postReport("https://receiver.test/api/reports", report)).toEqual({ ok: false, status: 503 });

      fetchSpy.mockRejectedValueOnce(new Error("offline"));
      expect(await sendReport("https://receiver.test/api/reports", report)).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("treats only 2xx and 404 as withdrawn in withdrawSent, never 403 token mismatch", async () => {
    const { id, token } = newIds();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockResolvedValueOnce(Response.json({ ok: true }, { status: 200 }));
      expect(await withdrawSent("https://receiver.test/api/reports", id, token)).toBe(true);

      fetchSpy.mockResolvedValueOnce(Response.json({ ok: false, error: "No report has that id." }, { status: 404 }));
      expect(await withdrawSent("https://receiver.test/api/reports", id, token)).toBe(true);

      fetchSpy.mockResolvedValueOnce(Response.json({ ok: false, error: "Invalid report token." }, { status: 403 }));
      expect(await withdrawSent("https://receiver.test/api/reports", id, token)).toBe(false);

      fetchSpy.mockResolvedValueOnce(new Response("error", { status: 502 }));
      expect(await withdrawSent("https://receiver.test/api/reports", id, token)).toBe(false);

      fetchSpy.mockRejectedValueOnce(new Error("offline"));
      expect(await withdrawSent("https://receiver.test/api/reports", id, token)).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("builds scrubbed, Markdown-safe GitHub issue URLs using bug.yml and idea.yml without leaking user quotes or local metadata", () => {
    const baseReport = {
      id: "11111111-2222-4333-8444-555555555555",
      kind: "bug" as const,
      title: "Text reverses at /data/alice/project",
      happened:
        "  # indented heading\n# top heading\n`(l1 @name)` *@star* ,@comma :@colon /@slash @dataclass failed reading D:\\Profiles\\Alice\\part.py from 192.168.1.9 with user@example.org.",
      said: '"my secret client Acme Corp wants this fixed"',
      repro: '```py\n# comment\n@dataclass\nopen("/data/alice/test.py")\n```',
      workaround: "Reverse RTL characters manually.",
      by: { harness: "a-client", harnessVersion: "1.2", model: "test-model", effort: "high" },
      commit: "abcdef0123456789abcdef0123456789abcdef01",
      outgoing: "sent" as const,
    };

    const homes = ["/data/alice", String.raw`D:\Profiles\Alice`];
    const bugUrl = githubIssueUrl("https://github.com/example/app/", baseReport, { version: "0.4.2", system: "linux-x64" }, { homes });
    expect(bugUrl).toBeDefined();
    const parsed = new URL(bugUrl!);
    expect(`${parsed.origin}${parsed.pathname}`).toBe("https://github.com/example/app/issues/new");
    expect(parsed.searchParams.get("template")).toBe("bug.yml");
    expect(parsed.searchParams.get("title")).toBe("Text reverses at ~/project");
    // Repro with triple backticks is wrapped in a 4-backtick fence and scrubs custom home paths.
    expect(parsed.searchParams.get("asked")).toBe('````text\n```py\n# comment\n@dataclass\nopen("~/test.py")\n```\n````');
    const came = parsed.searchParams.get("came")!;
    expect(came).toContain("  \\# indented heading\n\\# top heading");
    expect(came).toContain("`(l1 @\u200bname)` *@\u200bstar* ,@\u200bcomma :@\u200bcolon /@\u200bslash @\u200bdataclass failed reading ~\\part.py from [address] with [e-mail].");
    expect(came).not.toMatch(/(?<![A-Za-z0-9_])@[A-Za-z0-9]/);
    expect(came).not.toContain("<address>");
    expect(came).not.toContain("<e-mail>");
    expect(came).toContain("Workaround:\nReverse RTL characters manually.");
    expect(came).toContain("Private report reference: 11111111-2222-4333-8444-555555555555");
    expect(parsed.searchParams.get("version")).toBe("0.4.2 (abcdef012345)");
    expect(parsed.searchParams.get("system")).toBe("Linux");
    expect(parsed.searchParams.get("agent")).toBe("a-client · 1.2 · test-model · high");
    expect(bugUrl).not.toContain("Acme Corp");
    expect(bugUrl).not.toContain("/data/alice");
    expect(bugUrl).not.toContain("Profiles");

    // Drafts omit the private report reference line since nothing was sent privately, and standalone 40-char commit versions are shortened.
    const draftUrl = new URL(
      githubIssueUrl(
        "https://github.com/example/app.git",
        { ...baseReport, outgoing: "draft" },
        { version: baseReport.commit, system: "darwin-arm64" },
        { homes },
      )!,
    );
    expect(draftUrl.searchParams.get("system")).toBe("macOS");
    expect(draftUrl.searchParams.get("version")).toBe("abcdef012345");
    expect(draftUrl.searchParams.get("came")).not.toContain("Private report reference:");

    expect(new URL(githubIssueUrl("https://github.com/example/app", baseReport, { version: "0.4.2", system: "win32-x64" })!).searchParams.get("system")).toBe("Windows");
    expect(new URL(githubIssueUrl("https://github.com/example/app", baseReport, { version: "0.4.2", system: "win32-x64" }, { wsl: true })!).searchParams.get("system")).toBe("Windows with WSL");
    expect(new URL(githubIssueUrl("https://github.com/example/app", baseReport, { version: "0.4.2", system: "linux-x64" }, { wsl: true })!).searchParams.get("system")).toBe("Windows with WSL");
    expect(new URL(githubIssueUrl("https://github.com/example/app", baseReport, { version: "0.4.2", system: "freebsd-x64" })!).searchParams.get("system")).toBeNull();

    // Missing and idea reports use idea.yml and keep the private reference when sent.
    for (const kind of ["missing", "idea"] as const) {
      const ideaUrl = new URL(githubIssueUrl("https://github.com/example/app", { ...baseReport, kind }, { version: "0.4.2", system: "linux-x64" }, { homes })!);
      expect(ideaUrl.searchParams.get("template")).toBe("idea.yml");
      expect(ideaUrl.searchParams.get("want")).toBe('````text\n```py\n# comment\n@dataclass\nopen("~/test.py")\n```\n````');
      expect(ideaUrl.searchParams.get("now")).toContain("Private report reference: 11111111-2222-4333-8444-555555555555");
      expect(ideaUrl.searchParams.get("system")).toBeNull();
    }

    // Repo URL validation accepts only https://github.com/<owner>/<repo>.
    expect(githubIssuesUrl("https://github.com/example/app/")).toBe("https://github.com/example/app/issues");
    expect(githubIssuesUrl("https://github.com/example/app.git")).toBe("https://github.com/example/app/issues");
    expect(githubIssuesUrl(undefined)).toBeUndefined();
    expect(githubIssuesUrl("https://gitlab.com/example/app")).toBeUndefined();
    expect(githubIssueUrl("https://gitlab.com/example/app", baseReport)).toBeUndefined();
    expect(githubIssuesUrl("javascript:alert(1)")).toBeUndefined();
    expect(githubIssuesUrl("http://github.com/example/app")).toBeUndefined();
    expect(githubIssuesUrl("https://user:pass@github.com/example/app")).toBeUndefined();
    expect(githubIssueUrl("https://github.com/example/app?x=1", baseReport)).toBeUndefined();
  });

  it("caps long multi-byte GitHub issue URLs below Windows shell.openExternal's 2081-char limit while preserving fences, reference, and UTF-16 pairs", () => {
    const longEmoji = "🔧".repeat(1200);
    const url = githubIssueUrl(
      "https://github.com/example/app",
      {
        id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        kind: "bug",
        title: "Long report",
        happened: longEmoji,
        repro: "שלום ".repeat(800),
        outgoing: "sent",
      },
      { version: "1.0.0", system: "linux-x64" },
    )!;
    expect(url.length).toBeLessThanOrEqual(2000);
    const parsed = new URL(url);
    expect(parsed.searchParams.get("template")).toBe("bug.yml");
    const asked = parsed.searchParams.get("asked")!;
    expect(asked.startsWith("```text\n")).toBe(true);
    expect(asked.endsWith("\n```")).toBe(true);
    expect(asked).toContain("… (truncated)");
    const came = parsed.searchParams.get("came")!;
    expect(came).toContain("… (truncated)");
    expect(came).toContain("Private report reference: aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    // Ensure truncation never left a lone UTF-16 surrogate.
    expect(came).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(asked).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

    // Extreme agent/version/title metadata still stays strictly within 2000 characters.
    const extreme = githubIssueUrl(
      "https://github.com/example/app",
      {
        id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        kind: "bug",
        title: "中文".repeat(60),
        happened: "@user ".repeat(500),
        repro: "repro",
        by: { harness: "h".repeat(1000), model: "m".repeat(1000), effort: "high" },
        outgoing: "sent",
      },
      { version: "v".repeat(500), system: "linux-x64" },
    )!;
    expect(extreme.length).toBeLessThanOrEqual(2000);
    const extremeParsed = new URL(extreme);
    expect(extremeParsed.searchParams.get("came")).toContain("Private report reference: aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(extremeParsed.searchParams.get("came")).not.toMatch(/(?<![A-Za-z0-9_])@[A-Za-z0-9]/);
  });
});

import { describe, expect, it, vi } from "vitest";
import { botCheck, guardedFetch, readBytes } from "./outside";

/**
 * SSRF guard tests for guardedFetch: verifies scheme checks, literal IP and
 * hostname filtering, DNS resolution verification, manual redirect validation,
 * and continued reachability of public, private LAN, and tailnet destinations.
 */

const okFetch = () => vi.fn<typeof fetch>(async () => new Response("ok", { status: 200 }));
const publicLookup = () => vi.fn(async () => [{ address: "93.184.216.34" }]);

describe("guardedFetch", () => {
  it("blocks non-http(s) protocols before touching DNS or the network", async () => {
    const rawFetch = okFetch();
    const lookup = publicLookup();
    for (const url of ["file:///etc/passwd", "ftp://example.com/file.step", "data:text/plain,hello", "gopher://example.com/1"]) {
      await expect(guardedFetch(url, undefined, { fetch: rawFetch, lookup })).rejects.toThrow(/refused protocol/);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it("blocks localhost and *.localhost hostnames, including uppercase and trailing dots", async () => {
    const rawFetch = okFetch();
    const lookup = publicLookup();
    for (const url of ["http://localhost/secret", "https://LOCALHOST:8443/", "http://localhost./", "http://foo.localhost/a", "http://a.b.localhost.:3000/"]) {
      await expect(guardedFetch(url, undefined, { fetch: rawFetch, lookup })).rejects.toThrow(/refused loopback host/);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it("blocks loopback, unspecified, link-local, metadata, and mapped IPv6 literals", async () => {
    const rawFetch = okFetch();
    const lookup = publicLookup();
    const blocked = [
      "http://127.0.0.1/",
      "http://127.255.255.254:8080/admin",
      "http://127.1/",
      "http://0x7f000001/",
      "http://2130706433/",
      "http://0.0.0.0/",
      "http://0.1.2.3/",
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.0.1/",
      "http://[::1]:3000/",
      "http://[::]/",
      "http://[0:0:0:0:0:0:0:1]/",
      "http://[fe80::1]/",
      "http://[febf::1234]/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:0.0.0.0]/",
      "http://[::ffff:0.1.2.3]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://[64:ff9b::127.0.0.1]/",
      "http://[64:ff9b::169.254.169.254]/",
    ];
    for (const url of blocked) {
      await expect(guardedFetch(url, undefined, { fetch: rawFetch, lookup })).rejects.toThrow(/refused loopback or link-local address/);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it("blocks hostnames whose DNS lookup returns any loopback or link-local IP", async () => {
    const rawFetch = okFetch();
    const cases = [
      [{ address: "127.0.0.1" }],
      [{ address: "0.0.0.0" }],
      [{ address: "169.254.169.254" }],
      [{ address: "::1" }],
      [{ address: "fe80::1%eth0" }],
      [{ address: "::ffff:127.0.0.1" }],
      [{ address: "::ffff:169.254.169.254" }],
      [{ address: "93.184.216.34" }, { address: "127.0.0.1" }],
    ];
    for (const answers of cases) {
      await expect(guardedFetch("https://rebind.example/file.zip", undefined, { fetch: rawFetch, lookup: async () => answers })).rejects.toThrow(/resolved to blocked address/);
    }
    await expect(guardedFetch("https://missing.example/file.zip", undefined, { fetch: rawFetch, lookup: async () => [] })).rejects.toThrow(/could not resolve host/);
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it("allows public, private LAN, and tailnet IP literals and hostnames", async () => {
    const allowedUrls = [
      "https://93.184.216.34/file.zip",
      "https://[2606:4700::1111]/file.zip",
      "http://192.168.1.50:8080/file.zip",
      "http://10.0.0.12/file.zip",
      "http://172.16.4.2/file.zip",
      "http://172.31.255.1/file.zip",
      "http://100.64.0.1/file.zip",
      "http://100.100.100.100/file.zip",
      "http://[fc00::1]/file.zip",
      "http://[fd7a:115c:a1e0::1]/file.zip",
      "http://[::ffff:192.168.1.50]/file.zip",
    ];
    const rawFetch = okFetch();
    const lookup = publicLookup();
    for (const url of allowedUrls) {
      const res = await guardedFetch(url, undefined, { fetch: rawFetch, lookup });
      expect(res.status).toBe(200);
    }
    expect(lookup).not.toHaveBeenCalled();

    for (const address of ["93.184.216.34", "192.168.1.25", "10.20.30.40", "172.20.0.5", "100.88.12.34", "fd7a:115c:a1e0::42"]) {
      const res = await guardedFetch("https://nas.tailnet.example/file.zip", undefined, {
        fetch: rawFetch,
        lookup: async () => [{ address }],
      });
      expect(res.status).toBe(200);
    }
    expect(rawFetch).toHaveBeenCalledTimes(allowedUrls.length + 6);
  });

  it("handles redirects manually and blocks redirects to loopback, metadata, or disallowed schemes", async () => {
    const blockedTargets = [
      "http://127.0.0.1:47123/api/sessions",
      "http://localhost:3010/api/reports",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:3010/",
      "file:///etc/passwd",
    ];
    for (const location of blockedTargets) {
      const rawFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location } }));
      await expect(guardedFetch("https://cdn.example/start", undefined, { fetch: rawFetch, lookup: publicLookup() })).rejects.toThrow(/refused/);
      expect(rawFetch).toHaveBeenCalledTimes(1);
      expect(rawFetch.mock.calls[0]?.[1]?.redirect).toBe("manual");
    }

    // Redirect to a hostname whose DNS resolves to loopback.
    const rawFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location: "http://evil-rebind.example/secret" } }));
    const lookup = vi.fn(async (host: string) => (host === "evil-rebind.example" ? [{ address: "127.0.0.1" }] : [{ address: "93.184.216.34" }]));
    await expect(guardedFetch("https://cdn.example/start", undefined, { fetch: rawFetch, lookup })).rejects.toThrow(/resolved to blocked address/);
    expect(rawFetch).toHaveBeenCalledTimes(1);
  });

  it("follows valid redirects up to 10 hops, strips cross-origin credentials, and stops past 10", async () => {
    // 10 redirects followed cleanly, dropping Authorization on cross-origin hop.
    const seenHeaders: Array<Record<string, string>> = [];
    const rawFetch = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push(Object.fromEntries(headers.entries()));
      const n = Number(new URL(String(url)).searchParams.get("hop") ?? "0");
      if (n < 10) {
        const nextHost = n === 0 ? "mirror.example" : new URL(String(url)).host;
        return new Response(null, { status: 302, headers: { location: `https://${nextHost}/file?hop=${n + 1}` } });
      }
      return new Response("final", { status: 200 });
    });
    const res = await guardedFetch("https://origin.example/file?hop=0", { headers: { authorization: "Bearer secret", "x-custom": "1" } }, { fetch: rawFetch, lookup: publicLookup() });
    expect(await res.text()).toBe("final");
    expect(rawFetch).toHaveBeenCalledTimes(11);
    expect(seenHeaders[0]?.authorization).toBe("Bearer secret");
    expect(seenHeaders[1]?.authorization).toBeUndefined();
    expect(seenHeaders[1]?.["x-custom"]).toBe("1");

    // 11th redirect is rejected.
    const loopFetch = vi.fn<typeof fetch>(async (url) => new Response(null, { status: 302, headers: { location: String(url) } }));
    await expect(guardedFetch("https://loop.example/", undefined, { fetch: loopFetch, lookup: publicLookup() })).rejects.toThrow(/too many redirects/);
    expect(loopFetch).toHaveBeenCalledTimes(11);
  });

  it("respects manual and error redirect modes", async () => {
    const rawFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location: "https://cdn.example/next" } }));
    const manual = await guardedFetch("https://cdn.example/start", { redirect: "manual" }, { fetch: rawFetch, lookup: publicLookup() });
    expect(manual.status).toBe(302);
    await expect(guardedFetch("https://cdn.example/start", { redirect: "error" }, { fetch: rawFetch, lookup: publicLookup() })).rejects.toThrow(/redirect refused/);
  });
});

describe("botCheck", () => {
  it("tells a site's bot check from a plain refusal, by its status and words, or its status where no words were read", () => {
    const moment = "<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script src=\"/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1\"></script>";
    const datadome = "<html><body><script src=\"https://ct.captcha-delivery.com/c.js\"></script>";
    expect([botCheck(403, moment), botCheck(503, moment), botCheck(429, datadome), botCheck(undefined, moment), botCheck(403, undefined)]).toEqual([true, true, true, true, true]);
    expect([botCheck(403, "<h1>Forbidden</h1>"), botCheck(404, moment), botCheck(404, undefined), botCheck(undefined, "# Standalone Touch ID module"), botCheck(undefined, undefined)]).toEqual([false, false, false, false, false]);
  });
});

describe("readBytes", () => {
  it("returns null past the limit by default, or the prefix with truncate", async () => {
    const body = () => new Response("abcdefghij");
    expect(await readBytes(body(), 5)).toBeNull();
    expect(new TextDecoder().decode((await readBytes(body(), 5, true))!)).toBe("abcde");
    expect(new TextDecoder().decode((await readBytes(body(), 20, true))!)).toBe("abcdefghij");
  });
});

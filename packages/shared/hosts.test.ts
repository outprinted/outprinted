import { describe, expect, it } from "vitest";
import { answeredHosts, hostAnswered } from "./hosts.ts";

describe("answeredHosts and hostAnswered", () => {
  it("matches loopback hosts, exact APP_HOSTS entries, and leading-dot wildcards like .ts.net", () => {
    const hosts = answeredHosts(" Machine.Tailnet.Example , .ts.net , .lan ");
    expect(hosts).toEqual(["localhost", "127.0.0.1", "[::1]", ".localhost", "machine.tailnet.example", ".ts.net", ".lan"]);

    for (const ok of [
      "localhost",
      "localhost:3010",
      "127.0.0.1:47123",
      "[::1]:3010",
      "app.localhost",
      "machine.tailnet.example",
      "MACHINE.TAILNET.EXAMPLE:8080",
      "workstation.tail1234.ts.net",
      "workstation.tail1234.ts.net:47123",
      "ts.net",
      "printer.lan",
    ]) {
      expect(hostAnswered(ok, hosts)).toBe(true);
    }

    for (const no of ["rebind.example", "other.tailnet.example", "evil-ts.net", "workstation.tail1234.ts.net.evil.com", "notlan"]) {
      expect(hostAnswered(no, hosts)).toBe(false);
    }
  });
});

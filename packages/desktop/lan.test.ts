import { expect, it } from "vitest";

import { lanAddress } from "./lan.ts";

it("is the home network's address a phone reaches, never a virtual machine's, a container's or a VPN's", () => {
  const ip = (address: string, internal = false) => ({ address, family: "IPv4" as const, internal, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null });
  expect(
    lanAddress({
      "Loopback Pseudo-Interface 1": [ip("127.0.0.1", true)],
      "vEthernet (WSL (Hyper-V firewall))": [ip("172.29.144.1")],
      Tailscale: [ip("100.101.1.2")],
      Ethernet: [ip("10.0.0.7")],
      "Wi-Fi": [ip("192.168.1.23")],
    }),
  ).toBe("192.168.1.23");
  expect(lanAddress({ lo: [ip("127.0.0.1", true)], eth0: [ip("10.0.0.7")], docker0: [ip("172.17.0.1")] })).toBe("10.0.0.7");
  expect(lanAddress({ docker0: [ip("172.17.0.1")], en0: [ip("203.0.113.9")] })).toBeUndefined();
});

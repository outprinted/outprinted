import * as NodeOS from "node:os";

/**
 * This computer's address on its home network, as a phone on the same Wi-Fi
 * reaches it: a private IPv4 address, a home router's 192.168 first, of an
 * adapter that is not a virtual machine's, a container's or a VPN's (WSL's
 * vEthernet, Docker's, Tailscale's), which a phone cannot reach.
 */
export function lanAddress(interfaces: NodeJS.Dict<NodeOS.NetworkInterfaceInfo[]> = NodeOS.networkInterfaces()): string | undefined {
  const rank = (ip: string) => (ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : undefined);
  const found: Array<{ ip: string; rank: number }> = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (/vEthernet|WSL|docker|veth|^br-|virbr|vmnet|VirtualBox|Hyper-V|tailscale|zerotier|utun|^tun|^tap|wg\d/i.test(name)) continue;
    for (const one of list ?? []) {
      const r = one.family === "IPv4" && !one.internal ? rank(one.address) : undefined;
      if (r !== undefined) found.push({ ip: one.address, rank: r });
    }
  }
  return found.sort((a, b) => a.rank - b.rank)[0]?.ip;
}

/**
 * The host names a server of the person's own answers: this machine's own
 * (`localhost`, its loopback addresses, any `.localhost` name, which a
 * browser sends nowhere else), and the names `APP_HOSTS` lists,
 * comma-separated, a leading dot for a name and every name under it — a
 * tailnet's name for the machine, where a VPN forwards to it. A request for
 * any other name is a page that had its domain's address switched to this
 * machine's (DNS rebinding), and is not answered.
 */

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]", ".localhost"];

/** The names answered, as Vite's `allowedHosts` takes them: a name, or a leading dot for it and every name under it; `listed` is APP_HOSTS's value. */
export function answeredHosts(listed: string | undefined = process.env.APP_HOSTS): string[] {
  const own = (listed ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [...LOOPBACK, ...own];
}

/** Whether a Host header (a name, with a port or without) is one this server answers. */
export function hostAnswered(host: string, hosts: readonly string[] = answeredHosts()): boolean {
  const name = host.toLowerCase().replace(/:\d+$/, "");
  return hosts.some((h) => (h.startsWith(".") ? name === h.slice(1) || name.endsWith(h) : name === h));
}

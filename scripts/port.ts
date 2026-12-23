import { createServer } from "node:net";

/**
 * A port to start a server of a test or a try on, nothing listening on it now: below every system's range of
 * ephemeral ports (Linux's from 32768, macOS's and Windows's from 49152), which the system takes the outgoing
 * connections of a busy machine from, by the hundred. Port 0's pick is from that range, and one of them may take it
 * between the probe and the server's start.
 */
export async function freePort(host = "127.0.0.1"): Promise<number> {
  for (let tried = 0; tried < 200; tried++) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const bound = await new Promise<boolean>((done) => {
      const probe = createServer().once("error", () => done(false));
      probe.listen(port, host, () => probe.close(() => done(true)));
    });
    if (bound) return port;
  }
  throw new Error(`no free port from 20000 to 31999 on ${host}`);
}

import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { encode } from "./values";

const frame = (head: Record<string, unknown>, body?: Uint8Array): Buffer => {
  const text = Buffer.from(JSON.stringify(body ? { ...head, size: body.byteLength } : head));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length);
  return Buffer.concat(body ? [length, text, body] : [length, text]);
};

/**
 * The engine stood in for, for a program that forks a job's children
 * (build123d/warm.py) to connect to as the engine takes one
 * (engine/core/engine.hpp `zygote`): where it listens in `dir` (a named pipe
 * on Windows), its hello, and the last to say it is a zygote taken for it.
 * It sends the zygote what the engine would (`send`, its arguments as values:
 * values.ts), hands on what the zygote says (`told`), and says when the
 * zygote's connection closed (`closed`), so the zygote is tested apart from
 * the engine's line.
 */
export async function standInEngine(dir: string, told: (head: Record<string, unknown>) => void = () => undefined) {
  const address = process.platform === "win32" ? `\\\\.\\pipe\\cad-standin-${randomBytes(6).toString("hex")}` : join(dir, `engine-${randomBytes(4).toString("hex")}`);
  let zygote: Socket | undefined;
  let closed!: () => void;
  const zygoteClosed = new Promise<void>((done) => {
    closed = done;
  });
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => undefined);
    socket.write(frame({ hello: { engine: "stand-in" } }));
    let held = Buffer.alloc(0);
    socket.on("data", (piece: Buffer) => {
      held = Buffer.concat([held, piece]);
      // What a zygote says has no body.
      while (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
        const n = held.readUInt32BE(0);
        const head = JSON.parse(held.subarray(4, 4 + n).toString("utf8")) as Record<string, unknown>;
        held = held.subarray(4 + n);
        if (typeof head.zygote !== "string") told(head);
        else {
          zygote = socket;
          socket.once("close", closed);
          socket.write(frame({ zygote: true }));
        }
      }
    });
  });
  await new Promise<void>((done) => server.listen(address, done));
  return {
    address,
    closed: zygoteClosed,
    send: (head: Record<string, unknown>, args?: unknown[]) => void zygote?.write(frame(head, args && encode(args))),
    close: () => {
      for (const socket of connections) socket.destroy();
      server.close();
    },
  };
}

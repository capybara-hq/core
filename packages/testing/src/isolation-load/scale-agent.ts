import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type Server } from "node:net";
import type { Readable, Writable } from "node:stream";

// Keep these destinations in sync with the mandatory SSH permitopen rules.
export const scalePorts = { postgres: 29451, valkey: 29452, agent: 29453 } as const;
export class ScalePortUnavailable extends Error {
  constructor(readonly port: number) {
    super(`Scale requires free 127.0.0.1:${port}`);
  }
}

async function bindReserved(server: Server, port: number) {
  server.listen({ host: "127.0.0.1", port, exclusive: true });
  try {
    await once(server, "listening");
  } catch {
    throw new ScalePortUnavailable(port);
  }
}

export function agentTarget(port: number) {
  if (port !== scalePorts.agent) throw new Error("Invalid agent port");
  return `127.0.0.1:${scalePorts.agent}`;
}
export const agentToken = () => randomBytes(32).toString("hex");
export function alias(value: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(value))
    throw new Error("Use an SSH configuration alias");
  return value;
}
export function aliases(names: string) {
  const list = names.split(",").map(alias);
  if (![2, 3].includes(list.length) || new Set(list).size !== list.length)
    throw new Error("Use two or three distinct replica aliases");
  return list;
}

const closed = () => new Error("Scale connection closed");
const limit = 2 ** 20;
export class Peer {
  readonly disconnected = new AbortController();
  private readonly iterator: AsyncIterator<Buffer>;
  private buffer = Buffer.alloc(0);
  constructor(
    input: Readable,
    private output: Writable,
    private stop: () => void,
  ) {
    this.iterator = input[Symbol.asyncIterator]();
    input.once("close", () => this.disconnected.abort());
    input.once("end", () => this.disconnected.abort());
    output.on("error", () => input.destroy());
  }
  close() {
    this.stop();
  }
  async write(value: unknown) {
    const data = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(data) > limit) throw new Error("Scale frame too large");
    if (!this.output.write(data)) await once(this.output, "drain");
  }
  async read<T = unknown>(timeout = 45 * 60_000): Promise<T> {
    const timer = setTimeout(() => this.close(), timeout);
    try {
      for (;;) {
        const end = this.buffer.indexOf(10);
        if (end > limit || (end < 0 && this.buffer.length > limit)) throw closed();
        if (end >= 0) {
          const data = this.buffer.subarray(0, end);
          this.buffer = this.buffer.subarray(end + 1);
          try {
            return JSON.parse(data.toString()) as T;
          } catch {
            throw closed();
          }
        }
        const chunk = await this.iterator.next();
        if (chunk.done) throw closed();
        this.buffer = Buffer.concat([this.buffer, chunk.value]);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
function proof(token: string, label: string, nonce: string) {
  return createHmac("sha256", token)
    .update(label + nonce)
    .digest("hex");
}
function matches(expected: string, actual: unknown) {
  return (
    typeof actual === "string" &&
    /^[a-f0-9]{64}$/.test(actual) &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
  );
}
async function authenticate(peer: Peer, token: string) {
  try {
    const nonce = await peer.read<string>(15000);
    if (typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce)) throw closed();
    const challenge = agentToken();
    await peer.write({ challenge, signature: proof(token, "client", nonce + challenge) });
    if (!matches(proof(token, "server", challenge + nonce), await peer.read(15000))) throw closed();
    return peer;
  } catch {
    peer.close();
    throw closed();
  }
}
export async function connectAgent(port: number, token: string) {
  const socket = createConnection({ host: "127.0.0.1", port });
  await once(socket, "connect");
  return authenticate(new Peer(socket, socket, () => socket.destroy()), token);
}
export async function listenAgent(
  token: string,
  run: (peer: Peer) => Promise<void>,
  port: 0 | typeof scalePorts.agent = 0,
  serviceHost = false,
) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid scale bootstrap");
  const host = "127.0.0.1";
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const pending = new Set<Peer>();
  let used = false;
  const server = createServer((socket) => {
    if (used || pending.size >= 8) {
      socket.destroy();
      return;
    }
    const peer = new Peer(socket, socket, () => socket.destroy());
    pending.add(peer);
    void (async () => {
      let accepted = false;
      try {
        const nonce = agentToken();
        await peer.write(nonce);
        const { challenge, signature } = await peer.read<{ challenge: string; signature: string }>(
          10000,
        );
        if (
          used ||
          typeof challenge !== "string" ||
          !/^[a-f0-9]{64}$/.test(challenge) ||
          !matches(proof(token, "client", nonce + challenge), signature)
        )
          return;
        accepted = true;
        used = true;
        clearTimeout(expiry);
        server.close();
        pending.delete(peer);
        for (const other of pending) other.close();
        await peer.write(proof(token, "server", challenge + nonce));
        await run(peer);
        finish();
      } catch {
        if (accepted) fail(closed());
      } finally {
        pending.delete(peer);
        socket.end();
      }
    })();
  });
  // Probe without connecting to any existing service. Docker must still bind the exact pair.
  if (serviceHost) {
    for (const target of [scalePorts.postgres, scalePorts.valkey]) {
      const probe = createServer((socket) => socket.destroy());
      await bindReserved(probe, target);
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
  }
  await bindReserved(server, port);
  const address = server.address();
  if (!address || typeof address === "string") throw closed();
  const expiry = setTimeout(() => {
    used = true;
    server.close();
    for (const peer of pending) peer.close();
    fail(closed());
  }, 60000);
  return { host, port: address.port, done };
}

export const sshOptions = [
  "-T",
  "-o",
  "BatchMode=yes",
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "ControlPath=none",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "ForwardAgent=no",
  "-o",
  "ConnectTimeout=15",
];
/** Bootstrap over SSH stdin. The data connection carries proofs, never the bootstrap secret. */
export async function remoteAgent(name: string, serviceHost: boolean) {
  const target = alias(name);
  const child = spawn("ssh", [...sshOptions, target, 'exec "$HOME/capybara-scale-agent"'], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const token = agentToken();
  const boot = new Peer(child.stdout, child.stdin, () => child.kill());
  child.on("error", () => child.stdout.destroy());
  try {
    await boot.write({ token, serviceHost });
    const port = await boot.read<number | { unavailable: number }>(120000);
    if (typeof port !== "number") {
      // Never relay remote error text, credentials or aliases to the workflow.
      for (const reserved of Object.values(scalePorts)) {
        if (port?.unavailable === reserved)
          console.error(new ScalePortUnavailable(reserved).message);
      }
      throw closed();
    }
    const tunnel = spawn("ssh", [...sshOptions, "-W", agentTarget(port), target], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    tunnel.on("error", () => tunnel.stdout.destroy());
    return await authenticate(
      new Peer(tunnel.stdout, tunnel.stdin, () => {
        tunnel.kill();
        boot.close();
      }),
      token,
    );
  } catch {
    boot.close();
    throw closed();
  }
}

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, isIPv4, type Server } from "node:net";
import type { Readable, Writable } from "node:stream";

// Host 1's disposable services, on loopback and its private address (the host firewall admits
// only the secondaries). The agents themselves have no port: they speak over SSH stdio.
export const scalePorts = { postgres: 29451, valkey: 29452 } as const;
export class ScalePortUnavailable extends Error {
  constructor(readonly port: number) {
    super(`Scale requires free service port ${port}`);
  }
}

/**
 * Host 1's private address: its services listen there as well as on loopback, and the secondaries
 * connect to it directly. Never through a tunnel: an SSH forward holds the second segment of a
 * response until the peer's delayed ACK (about 40 ms per statement, measured on the reference
 * hosts), so a secondary would measure the tunnel. A private IPv4 literal only; the host firewall
 * admits only the secondaries to the two service ports (docs/deploy/isolation-capacity.md).
 */
export function privateServiceAddress(value: unknown): string {
  if (typeof value !== "string" || !isIPv4(value)) throw new Error("Invalid scale service address");
  const [a, b] = value.split(".").map(Number) as [number, number];
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)))
    throw new Error("Invalid scale service address");
  return value;
}
export function serviceAddress(env: NodeJS.ProcessEnv = process.env) {
  return privateServiceAddress(env.CAPYBARA_SCALE_SERVICE_ADDRESS);
}
async function bindReserved(server: Server, host: string, port: number) {
  server.listen({ host, port, exclusive: true });
  try {
    await once(server, "listening");
  } catch (error) {
    // Only a taken port is reported as such; an address this host lacks fails as itself.
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
      throw new ScalePortUnavailable(port);
    throw new Error("Scale service address is not on this host");
  }
}

/** A fresh 256-bit secret for the run's services (passwords, the Valkey run nonce). */
export const scaleSecret = () => randomBytes(32).toString("hex");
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
  private readonly outputClosed = new AbortController();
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
    output.once("close", () => this.outputClosed.abort());
  }
  close() {
    this.stop();
  }
  async write(value: unknown) {
    const data = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(data) > limit) throw new Error("Scale frame too large");
    // A write to an ended session would wait for a drain that never comes, and with nothing left
    // to run the process would exit without its error: reject as a closed connection instead.
    // The input may end first (a half-closed session still carries replies): only the output's own
    // end counts.
    if (this.output.destroyed || this.output.writableEnded) throw closed();
    if (!this.output.write(data))
      await once(this.output, "drain", { signal: this.outputClosed.signal }).catch(() => {
        throw closed();
      });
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
        // A destroyed stream (the session's end) rejects instead of finishing: the same close.
        const chunk = await this.iterator.next().catch(() => ({ done: true as const }));
        if (chunk.done) throw closed();
        this.buffer = Buffer.concat([this.buffer, chunk.value]);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
async function reserveServicePorts() {
  // Probe without connecting to any existing service. Docker must still bind the exact pairs.
  for (const host of ["127.0.0.1", serviceAddress()])
    for (const target of [scalePorts.postgres, scalePorts.valkey]) {
      const probe = createServer((socket) => socket.destroy());
      await bindReserved(probe, host, target);
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
}
/**
 * Agent side of one scale session, on the SSH session's stdin and stdout: there is no listener.
 * The first frame names the role; the agent answers "ready" (or the reserved port it found taken)
 * and then serves the run on the same stream. The session's end closes the peer, so the run
 * unwinds its resources and returns.
 */
export async function serveAgent(
  peer: Peer,
  run: (peer: Peer, serviceHost: boolean) => Promise<void>,
) {
  const boot = await peer.read<{ serviceHost?: unknown }>(15000).catch(() => undefined);
  if (
    !boot ||
    typeof boot !== "object" ||
    typeof boot.serviceHost !== "boolean" ||
    Object.keys(boot).length !== 1
  ) {
    peer.close();
    throw closed();
  }
  const serviceHost = boot.serviceHost;
  if (serviceHost) {
    try {
      await reserveServicePorts();
    } catch (error) {
      if (error instanceof ScalePortUnavailable) await peer.write({ unavailable: error.port });
      // Anything else (no valid private address on host 1) ends the session without detail.
      else peer.close();
      throw error;
    }
  }
  await peer.write("ready");
  await run(peer, serviceHost);
}
/** Controller side: send the role and wait for the agent's answer. */
export async function openAgent(peer: Peer, serviceHost: boolean) {
  try {
    await peer.write({ serviceHost });
    const answer = await peer.read<"ready" | { unavailable?: unknown }>(120000);
    if (answer === "ready") return peer;
    // Never relay remote error text, credentials or aliases to the workflow.
    for (const reserved of Object.values(scalePorts)) {
      if (typeof answer === "object" && answer?.unavailable === reserved)
        console.error(new ScalePortUnavailable(reserved).message);
    }
  } catch {
    // Reported as a closed connection below.
  }
  peer.close();
  throw closed();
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
/**
 * One SSH session per agent: its stdin and stdout carry the whole run. The key's forced command
 * starts the agent (the socket-activated unit on a reference host), so the remote command here is
 * only a label, and the session forwards nothing.
 */
export async function remoteAgent(name: string, serviceHost: boolean) {
  const target = alias(name);
  const child = spawn(
    "ssh",
    // No forwards from any SSH configuration: the agent session carries stdio only.
    [...sshOptions, "-o", "ClearAllForwardings=yes", target, "capybara-scale-agent"],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  child.on("error", () => child.stdout.destroy());
  return openAgent(new Peer(child.stdout, child.stdin, () => child.kill()), serviceHost);
}

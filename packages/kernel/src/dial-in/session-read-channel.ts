import { randomUUID } from "node:crypto";
import { LOCAL_SESSION_READ_MAX_FRAME_BYTES } from "@capybara-hq/plugin-sdk";
import type WebSocket from "ws";
import { z } from "zod";
import type { Keyring } from "../ctx/secrets.js";
import { linkSignals } from "../linked-signal.js";
import { readBudget } from "./gateway/session-read-exchange.js";

// The gateway address may be plain HTTP. Use the deployment keyring and
// authenticate the direction/step as well as both socket nonces. A captured
// upgrade offer can elicit a fresh challenge, never replay a request.
export const READ_HOP_BYTES = LOCAL_SESSION_READ_MAX_FRAME_BYTES + 1024;
export const READ_HOP_TRANSIT_MS = 100;
const domain = "capybara.local-session-read.v1";
export const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const limit = z.number().int().positive().max(5000);
const envelope = z.strictObject({ at: z.number().int().positive(), ms: limit, value: z.unknown() });
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function seal(ring: Keyring, aad: string, value: unknown, remaining: () => number) {
  const at = Date.now();
  const ms = remaining() - READ_HOP_TRANSIT_MS;
  const bytes = Buffer.from(JSON.stringify({ at, ms, value }));
  if (!limit.safeParse(ms).success || bytes.length > READ_HOP_BYTES) throw Error("Unavailable");
  const { masterKeyId, data } = ring.wrap(bytes, aad);
  const packet = Buffer.concat([Buffer.from(masterKeyId, "ascii"), data]);
  if (packet.length > READ_HOP_BYTES || remaining() <= ms) throw Error("Unavailable");
  return packet;
}
function unseal(ring: Keyring, aad: string, packet: Buffer) {
  if (packet.length > READ_HOP_BYTES || packet.length <= 44) throw Error("Unavailable");
  const key = packet.subarray(0, 16).toString("latin1");
  if (!/^[a-f0-9]{16}$/.test(key)) throw Error("Unavailable");
  const text = utf8.decode(ring.unwrap(key, packet.subarray(16), aad));
  const decoded: unknown = JSON.parse(text);
  if (JSON.stringify(decoded) !== text) throw Error("Unavailable");
  const { at, ms, value } = envelope.parse(decoded);
  if (Math.abs(Date.now() - at) > READ_HOP_TRANSIT_MS) throw Error("Unavailable");
  return { ms, value };
}
function budget(ms: number, parent: () => number) {
  return readBudget(
    { remainingMs: ms, expiresAt: Date.now() + ms },
    performance.now(),
    Date.now(),
    parent,
  );
}
export function issueOffer(ring: Keyring, address: string, remaining: () => number) {
  const id = randomUUID();
  const header = seal(ring, JSON.stringify([domain, "offer", address]), id, remaining).toString(
    "base64url",
  );
  return { header, id };
}
export function acceptReadHop(ring: Keyring, address: string, header: unknown) {
  try {
    if (typeof header !== "string" || header.length > 512) return;
    const packet = Buffer.from(header, "base64url");
    if (packet.toString("base64url") !== header) return;
    const { ms, value } = unseal(ring, JSON.stringify([domain, "offer", address]), packet);
    const id = uuid.parse(value);
    return { ring, id, remaining: budget(ms, () => 5000) };
  } catch {
    return;
  }
}
type Step = "challenge" | "open" | "route" | "dispatch" | "result" | "check" | "checked";
type Pin = { ring: Keyring; id: string; remaining: () => number };
export type ReadChannel = ReturnType<typeof readChannel>;

// No backlog. Any unsolicited, overlapping or malformed message retires
// this socket. There is no retry, reconnect or provider-transport fallback.
export function readChannel(socket: WebSocket, pin: Pin, signal?: AbortSignal) {
  const { ring, id } = pin;
  const life = linkSignals([signal]);
  let clock = budget(5000, pin.remaining);
  const remaining = () => clock();
  let challenge = "";
  const aad = (step: Step) => JSON.stringify([domain, id, challenge, step]);
  const close = () => life.abort();
  const live = () => !life.signal.aborted && socket.readyState === socket.OPEN && remaining() > 0;
  let pending: ((data: Buffer) => void) | undefined;
  life.signal.addEventListener(
    "abort",
    () => {
      pending = undefined;
      socket.terminate();
    },
    { once: true },
  );
  socket.on("error", close).once("close", close);
  socket.on("message", (data, binary) => {
    const take = pending;
    pending = undefined;
    if (!take || !binary || !Buffer.isBuffer(data) || !live()) return close();
    take(data);
  });
  if (!live() || socket.extensions) {
    close();
    socket.terminate();
  } else life.deadline(remaining());
  function send(step: Step, value: unknown) {
    if (!live() || pending || socket.bufferedAmount !== 0) throw Error("Unavailable");
    const packet = seal(ring, aad(step), value, remaining);
    if (!live()) throw Error("Unavailable");
    socket.send(packet, { binary: true, compress: false });
  }
  function receive(step: Step) {
    return new Promise<unknown>((resolve, reject) => {
      if (!live() || pending) return reject(Error("Unavailable"));
      const abort = () => reject(Error("Unavailable"));
      life.signal.addEventListener("abort", abort, { once: true });
      pending = (data) => {
        try {
          const { ms, value } = unseal(ring, aad(step), data);
          const left = Math.min(remaining(), ms);
          if (!(left > 0)) throw Error("Unavailable");
          clock = budget(left, clock);
          life.deadline(left);
          life.signal.removeEventListener("abort", abort);
          resolve(value);
        } catch {
          close();
        }
      };
    });
  }
  return {
    send,
    receive,
    live,
    remaining,
    signal: life.signal,
    close,
    setChallenge(value: unknown) {
      if (challenge) throw Error("Unavailable");
      challenge = uuid.parse(value);
    },
  };
}

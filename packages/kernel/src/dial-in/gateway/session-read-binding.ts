import {
  type DialInKernelFrame,
  type LocalSessionReadReady,
  type LocalSessionReadRequest,
  offersLocalSessionReadV1,
  parseLocalSessionReadReady,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { helloConsent, isUuidV4 } from "./protocol.js";
import { type ReadPermit, SessionReadExchange } from "./session-read-exchange.js";
import type { ConnectionContext, HelloFrame } from "./types.js";

type Socket = Pick<
  ConnectionContext,
  | "identity"
  | "deviceId"
  | "provider"
  | "protocol"
  | "connectionId"
  | "programRunId"
  | "helloEpoch"
  | "effectiveCap"
  | "ended"
  | "ready"
  | "serving"
  | "closeReason"
  | "ownsLease"
> & {
  readonly lease: { readonly lost: AbortSignal } | undefined;
  readonly accepted: { plugin: string; protocol: string } | undefined;
  readonly gw: { maxFrameBytes(): number };
  readonly socket: {
    readonly readyState: number;
    readonly OPEN: number;
    readonly bufferedAmount: number;
    send(text: string): void;
  };
};
type Ready = Extract<DialInKernelFrame, { type: "ready" }>;

// A registration is a routing hint for this socket only. It grants no session access.
function registrations(
  pin: Readonly<{ epoch: string; consentRevision: number; connectionId: string }>,
  live: () => boolean,
  ownsLease: () => Promise<boolean>,
  exchange: SessionReadExchange,
) {
  const launches = new Set<string>();
  const connections = new Set<string>();
  let active: LocalSessionReadReady | undefined;
  let retired = false;
  const current = () => {
    if (retired) return false;
    if (!live()) retired = true;
    return !retired;
  };
  return {
    receive: exchange.receive.bind(exchange),
    register(value: LocalSessionReadReady) {
      active = undefined;
      exchange.reset();
      const next = parseLocalSessionReadReady(value);
      if (
        !current() ||
        !next ||
        launches.size >= 64 ||
        launches.has(next.launchId) ||
        connections.has(next.readConnectionId)
      ) {
        retired = true;
        return;
      }
      launches.add(next.launchId);
      connections.add(next.readConnectionId);
      active = Object.freeze(next);
    },
    snapshot() {
      const ready = active;
      if (!ready || !current()) return;
      const matches = () => current() && active === ready;
      async function confirmLease() {
        if (!matches()) return false;
        try {
          if (await ownsLease()) return matches();
        } catch {
          // An uncertain lease cannot vouch for this connection again.
        }
        retired = true;
        exchange.reset();
        return false;
      }
      const source = { ready, current: confirmLease, live: matches };
      return Object.freeze({
        ...pin,
        ready,
        current: confirmLease,
        read: (request: LocalSessionReadRequest, permit: ReadPermit) =>
          exchange.read(source, request, permit),
      });
    },
  };
}
export type SessionReadLane = ReturnType<typeof registrations>;

export function captureSessionReadOffer(conn: Socket, hello: HelloFrame) {
  if (!offersLocalSessionReadV1(conn.provider, hello) || conn.protocol !== DEVICE_DIAL_IN_PROTOCOL)
    return;
  const { orgId, accountId, deviceId, machineId } = conn.identity;
  const { connectionId, programRunId, helloEpoch: epoch, effectiveCap: cap, lease, socket } = conn;
  const consent = helloConsent(conn.protocol, hello.body);
  if (
    !consent?.hostServices ||
    !epoch ||
    consent.epoch !== epoch ||
    !lease ||
    !programRunId ||
    programRunId !== hello.programRunId ||
    !cap ||
    !Number.isSafeInteger(cap) ||
    cap <= 0 ||
    cap > hello.transport.maxFrameBytes ||
    !isUuidV4(connectionId) ||
    conn.deviceId !== deviceId
  )
    return;
  const pin = Object.freeze({ connectionId, epoch, consentRevision: consent.revision });
  const live = () =>
    conn.ready &&
    conn.serving &&
    conn.closeReason === "offline" &&
    !conn.ended.signal.aborted &&
    conn.lease === lease &&
    !lease.lost.aborted &&
    conn.socket === socket &&
    socket.readyState === socket.OPEN &&
    conn.provider === "device-local" &&
    conn.protocol === DEVICE_DIAL_IN_PROTOCOL &&
    conn.accepted?.plugin === conn.provider &&
    conn.accepted.protocol === conn.protocol &&
    conn.identity.orgId === orgId &&
    conn.identity.accountId === accountId &&
    conn.identity.deviceId === deviceId &&
    conn.identity.machineId === machineId &&
    conn.deviceId === deviceId &&
    conn.connectionId === connectionId &&
    conn.helloEpoch === epoch &&
    conn.programRunId === programRunId &&
    conn.effectiveCap === cap &&
    conn.gw.maxFrameBytes() >= cap;
  let used = false;
  return (ready: Ready) => {
    if (
      used ||
      ready.type !== "ready" ||
      ready.localSessionReadV1 !== true ||
      ready.machineId !== machineId ||
      ready.connectionId !== connectionId ||
      ready.maxFrameBytes !== cap ||
      !live()
    )
      return;
    used = true;
    const exchange = new SessionReadExchange({
      orgId,
      accountId,
      deviceId,
      cap,
      ended: conn.ended.signal,
      lost: lease.lost,
      write(text) {
        if (!live() || socket.bufferedAmount !== 0) return false;
        socket.send(text);
        return true;
      },
    });
    return registrations(pin, live, () => conn.ownsLease(), exchange);
  };
}

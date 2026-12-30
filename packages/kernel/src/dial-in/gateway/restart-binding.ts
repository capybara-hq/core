import { type DialInKernelFrame, offersLocalRestartV1 } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import type { RestartLink } from "../../device-access/restart/probe.js";
import { helloConsent, isUuidV4 } from "./protocol.js";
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
  readonly socket: { readonly readyState: number; readonly OPEN: number; send(text: string): void };
};
// Only the gateway may supply the ready it actually sent. No live ready codec
// advertises the feature until the device broker can finish every phase.
type Ready = Extract<DialInKernelFrame, { type: "ready" }> & { localRestartV1?: true | undefined };

/** Capture before provider normalization. Complete only after sending ready. */
export function captureRestartOffer(conn: Socket, hello: HelloFrame) {
  if (!offersLocalRestartV1(conn.provider, hello) || conn.protocol !== DEVICE_DIAL_IN_PROTOCOL)
    return;
  const { bootId, debtCommitment: pin } = hello.program;
  const { orgId, deviceId, accountId, machineId } = conn.identity;
  const {
    connectionId,
    programRunId,
    helloEpoch: epoch,
    effectiveCap: maxBytes,
    lease,
    socket,
  } = conn;
  const consent = helloConsent(conn.protocol, hello.body);
  if (
    !consent?.hostServices ||
    !epoch ||
    consent.epoch !== epoch ||
    !lease ||
    !programRunId ||
    programRunId !== hello.programRunId ||
    !bootId ||
    !isUuidV4(bootId) ||
    bootId !== bootId.toLowerCase() ||
    !pin ||
    !/^[a-f0-9]{64}$/.test(pin) ||
    !maxBytes ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    maxBytes > hello.transport.maxFrameBytes ||
    !isUuidV4(connectionId) ||
    conn.deviceId !== deviceId
  )
    return;
  const revision = consent.revision;
  const live = () => {
    return (
      conn.serving &&
      conn.ready &&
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
      conn.identity.machineId === machineId &&
      conn.identity.deviceId === deviceId &&
      conn.deviceId === deviceId &&
      conn.connectionId === connectionId &&
      conn.helloEpoch === epoch &&
      conn.programRunId === programRunId &&
      conn.effectiveCap === maxBytes &&
      conn.gw.maxFrameBytes() >= maxBytes
    );
  };
  return (ready: Ready) => {
    if (
      ready.type !== "ready" ||
      ready.localRestartV1 !== true ||
      ready.machineId !== machineId ||
      ready.connectionId !== connectionId ||
      ready.maxFrameBytes !== maxBytes ||
      !live()
    )
      return;
    const link: RestartLink = Object.freeze({
      orgId,
      accountId,
      deviceId,
      machineId,
      bootId,
      connectionId,
      maxBytes,
      negotiated: true,
      current: async () => live() && (await conn.ownsLease()) && live(),
    });
    return Object.freeze({ link, programRunId, epoch, revision, pin, live });
  };
}

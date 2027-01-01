import { isDeepStrictEqual } from "node:util";
import * as sdk from "@capybara-hq/plugin-sdk";
import { parseDeviceFrame, parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";
import { LOCAL_DEVICE_PROVIDER } from "../local-device-provider.js";
import type { StopTarget, StopTransport } from "./contracts.js";
import {
  type LocalGateway,
  type LocalRoute,
  pinLocalGateway,
  refuseLocal,
} from "./local-gateway.js";

function validateStopTarget(target: StopTarget, g: LocalRoute) {
  const t = target.transport;
  if (
    t.kind !== "local" ||
    target.provider !== LOCAL_DEVICE_PROVIDER ||
    target.orgId !== g.orgId ||
    target.deviceId !== g.deviceId ||
    target.instanceId !== g.instanceId ||
    target.generation !== g.generation ||
    t.machineId !== g.machineId ||
    t.epoch !== g.epoch ||
    t.connectionId !== g.connectionId ||
    !g.processIdentity ||
    !isDeepStrictEqual(t.processIdentity, g.processIdentity)
  )
    refuseLocal();
  const process = g.processIdentity;
  if (
    process.kind === "boot"
      ? !z.uuidv4().safeParse(process.bootId).success
      : process.kind !== "pid" ||
        !Number.isSafeInteger(process.pid) ||
        process.pid <= 0 ||
        !/^\d+$/.test(process.startTime)
  )
    refuseLocal();
}

function buildStopBody(debt: StopTarget["obligation"], machineId: string): unknown {
  switch (debt.kind) {
    case "kill":
      if (!debt.operationId || !debt.executionId) refuseLocal();
      return parseDeviceFrame({ op: "kill", args: { tags: [debt.tag] } }, "req");
    case "stopTree": {
      const { service, placementId, treeId } = debt;
      return parseDeviceFrame({ op: "stopTree", args: { service, placementId, treeId } }, "req");
    }
    case "stopHostService": {
      const { service, placementId, machineId: targetMachineId } = debt;
      if (targetMachineId !== machineId) refuseLocal();
      return {
        op: "service.stopHost",
        ...sdk.parseHostServiceStop({ service, placementId, machineId: targetMachineId }),
      };
    }
    case "stopService":
      if (!sdk.DEVICE_SERVICE_ID_RE.test(debt.service)) refuseLocal();
      return { op: "service.stop", name: debt.service };
    default:
      return refuseLocal();
  }
}

function verifyStopReply(debt: StopTarget["obligation"], result: unknown) {
  switch (debt.kind) {
    case "kill": {
      const { killed, stopped } = parseOpResult("kill", result);
      if (
        stopped.length !== 1 ||
        stopped[0] !== debt.tag ||
        killed.length > 1 ||
        killed.some((tag) => tag !== debt.tag)
      )
        refuseLocal();
      return;
    }
    case "stopTree":
      sdk.parseTreeStop(result, debt);
      return;
    case "stopHostService":
      sdk.parseHostServiceStop(result, debt);
      return;
    case "stopService":
      if (result !== null) refuseLocal();
      return;
  }
}

/** No lane, provider descriptor or grant. The caller owns the durable stop clock and
 * supplies its abort signal. A connection stop cannot prove an instance shutdown. */
export function localStopTransport(gateway: LocalGateway): StopTransport {
  const { g, check, request } = pinLocalGateway(gateway);
  const attempt: StopTransport["stop"] = async (target, signal) => {
    const start = performance.now();
    const { transport: t, obligation } = target;
    const debt = { ...obligation };
    validateStopTarget(target, g);
    const body = buildStopBody(debt, g.machineId);
    const original = structuredClone(t);
    const valid = () =>
      target.orgId === g.orgId &&
      target.provider === LOCAL_DEVICE_PROVIDER &&
      target.deviceId === g.deviceId &&
      target.instanceId === g.instanceId &&
      target.generation === g.generation;
    async function verify() {
      signal.throwIfAborted();
      await target.check();
      await check(signal);
      if (
        !valid() ||
        !isDeepStrictEqual(target.obligation, debt) ||
        !isDeepStrictEqual(target.transport, original) ||
        performance.now() - start >= 10000
      )
        refuseLocal();
    }
    await verify();
    const reply = await request(
      body,
      Math.max(1, Math.floor(10000 - (performance.now() - start))),
      signal,
    );
    await verify();
    if (!reply.ok) refuseLocal();
    verifyStopReply(debt, reply.result);
    return { target, descendantsExited: true, admissionFenced: true };
  };
  return {
    async stop(target, parent, track) {
      const linked = linkSignals([parent]);
      linked.deadline(10_000);
      try {
        const pending = attempt(target, linked.signal);
        track?.(pending);
        return await untilAborted(pending, linked.signal);
      } finally {
        linked.dispose();
      }
    },
  };
}

import { randomUUID } from "node:crypto";
import * as sdk from "@capybara-hq/plugin-sdk";
import { parseDeviceFrame, parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import { deviceJson } from "../../extensions/isolated/codecs/device-controls.js";
import type { DeviceCall } from "../../extensions/isolated/codecs/device-provider.js";
import { codecValue } from "../../extensions/isolated/codecs/index.js";
import type { BoundDeviceCall } from "../provider-dispatch.js";
import {
  HOST_SERVICE_START_MACHINE_MS,
  SERVICE_REQUEST_MAX_MS,
  SERVICE_START_MACHINE_MS,
  ServiceRequestBudgetError,
} from "../service-request-budget.js";
import { type LocalRoute, refuseLocal, ServiceFrameError } from "./local-gateway.js";

export const WORKER_METHODS = [
  "suspend",
  "destroy",
  "destroyByName",
  "destroyFileSystem",
  "destroyFileSystemByName",
  "kill",
  "lowerCeiling",
  // Services: a read-only status and the stops. Requests, ensures, network syncs and
  // streams act for the owner and need the owner's principal.
  "serviceStatus",
  "stopService",
  "stopHostService",
  "stopTree",
] as const;

function preflight<T>(plan: () => T): T {
  try {
    return plan();
  } catch (error) {
    if (error instanceof RangeError) throw new ServiceFrameError(error.message);
    throw error;
  }
}

function ordinaryFrame(op: string, args: unknown) {
  return parseDeviceFrame({ op, args }, "req");
}

function buildLowerCeiling(
  c: Extract<DeviceCall, { method: "lowerCeiling" }>,
  g: LocalRoute,
  ceiling: sdk.MachineConsent | undefined,
) {
  const { device, lower } = c.args;
  if (
    device.orgId !== g.orgId ||
    device.deviceId !== g.deviceId ||
    (device.handle && device.handle.id !== g.instanceId) ||
    !ceiling ||
    lower.epoch !== g.epoch ||
    ceiling.epoch !== lower.epoch ||
    ceiling.revision !== lower.revision ||
    (lower.outsideSandbox === false && ceiling.outsideSandbox) ||
    (lower.hostServices === false && ceiling.hostServices)
  )
    refuseLocal();
  return ordinaryFrame(c.method, lower);
}

function buildEnsureService(
  c: Extract<DeviceCall, { method: "ensureService" }>,
  g: LocalRoute,
  timeoutMs: number,
  stage: (chunks: Iterable<sdk.DeviceServiceUploadChunk>) => void,
  storedDigest: string | undefined,
) {
  const { rules, spec, placement, ifRunning } = c.args;
  const { name, entry, args, files, env, host } = spec;
  const op = "service.ensure";
  if (ifRunning) {
    const probe = { op, rules, spec: { name }, ifRunning: true };
    preflight(() => sdk.assertDeviceServiceFrame(probe, g.maxFrameBytes, timeoutMs));
    return probe;
  }
  const filesDigest = sdk.deviceServiceFilesDigest(files);
  if (
    (storedDigest !== undefined && storedDigest !== filesDigest) ||
    args.length > 256 ||
    entry.length > 512 ||
    args.some((v) => v.length > 65536) ||
    Object.values(env ?? {}).some((v) => v.length > 65536)
  )
    refuseLocal();
  const body = {
    op,
    rules,
    spec: { name, entry, args, ...(env && { env }) },
    filesDigest,
    ...(host && { host: true, placement }),
  };
  if (storedDigest) {
    preflight(() => sdk.assertDeviceServiceFrame(body, g.maxFrameBytes, timeoutMs));
    return body;
  }
  const plan = preflight(() =>
    sdk.planDeviceServiceUpload(body, files, randomUUID(), g.maxFrameBytes, timeoutMs),
  );
  if (plan.upload) {
    stage(plan.chunks);
    return { ...body, upload: plan.upload };
  }
  // Preserve the envelope schema's canonical key order for inline files.
  return { ...body, spec: { name, entry, args, files: plan.inline, ...(env && { env }) } };
}

function buildServiceRequest(
  call: BoundDeviceCall,
  c: Extract<DeviceCall, { method: "serviceRequest" }>,
) {
  const { principal } = call;
  const { name, body, timeoutMs, admission, route } = c.args;
  if (
    timeoutMs > SERVICE_REQUEST_MAX_MS ||
    (route &&
      (principal.kind !== "account" || route.conversationId !== principal.conversationId)) ||
    (admission &&
      (principal.kind !== "account" ||
        admission.orgId !== call.orgId ||
        admission.deviceId !== call.deviceId ||
        admission.accountId !== principal.accountId ||
        admission.conversationId !== principal.conversationId))
  )
    refuseLocal();
  return {
    op: "service.request",
    name,
    body: Buffer.from(body).toString("base64"),
    timeoutMs,
    ...(admission && { admission }),
    ...(route && { route }),
  };
}

function buildCoreDeviceOp(call: BoundDeviceCall, c: DeviceCall) {
  switch (c.method) {
    case "create": {
      const { limits, rules, name, fileSystem } = c.args;
      if (name !== `cap-device-${call.deviceId}` || fileSystem.id !== call.deviceId) refuseLocal();
      return ordinaryFrame("create", { limits, rules });
    }
    case "resume":
      return ordinaryFrame("resume", { rules: c.args.rules });
    case "suspend":
    case "destroy":
      return ordinaryFrame(c.method, {});
    // A device-local file system is the machine's own disk: its record has no request.
    case "createFileSystem":
    case "destroyFileSystemByName":
      if (c.args.name !== `cap-device-${call.deviceId}`) refuseLocal();
      return null;
    case "destroyFileSystem":
      if (c.args.fileSystem.id !== call.deviceId) refuseLocal();
      return null;
    case "destroyByName":
      if (c.args.name !== `cap-device-${call.deviceId}`) refuseLocal();
      return ordinaryFrame("destroy", {});
    case "exec":
    case "startBackground": {
      const { req } = c.args;
      const { principal } = call;
      if (
        principal.kind !== "account" ||
        principal.accountId !== req.actor.accountId ||
        principal.conversationId !== req.actor.conversationId
      )
        refuseLocal();
      return ordinaryFrame(c.method === "exec" ? "exec" : "backgroundStart", req);
    }
    case "backgroundStatus":
      return ordinaryFrame(c.method, { tag: c.args.tag });
    case "backgroundTail": {
      const { tag, fromByte, maxBytes } = c.args;
      return ordinaryFrame(c.method, { tag, fromByte, maxBytes });
    }
    case "kill":
      return ordinaryFrame(c.method, { tags: c.args.tags });
    case "readFile": {
      const { path, maxBytes, rules } = c.args;
      return ordinaryFrame(c.method, { path, maxBytes, rules });
    }
    case "writeFile": {
      const { path, bytes, rules } = c.args;
      return ordinaryFrame(c.method, {
        path,
        dataB64: Buffer.from(bytes).toString("base64"),
        rules,
      });
    }
    case "stat":
      return ordinaryFrame(c.method, { path: c.args.path, rules: c.args.rules });
    case "list":
      return ordinaryFrame(c.method, { path: c.args.path, limit: c.args.limit });
    case "scan":
      return ordinaryFrame(c.method, { base: c.args.base });
    default:
      return undefined;
  }
}

export function buildLocalFrame(
  call: BoundDeviceCall,
  c: DeviceCall,
  g: LocalRoute,
  ceiling: sdk.MachineConsent | undefined,
  timeoutMs: number,
  stage: (chunks: Iterable<sdk.DeviceServiceUploadChunk>) => void,
  storedDigest?: string,
) {
  const { principal } = call;
  const a = c.args;
  if ("h" in a && a.h.id !== call.instanceId) refuseLocal();
  // The acting owner on their own device. A worker principal only narrows, stops or reads a
  // service status: the sweeps suspend and destroy, the reconcile job kills owed commands, a
  // reduction lowers, owed host and tree stops stop, maintenance checks a service's state.
  // A network sync with no scopes is a pure retirement: it only narrows (the machine drops every
  // context of the service), so the worker may send it; any scope needs the owner's principal.
  const retirement = c.method === "syncServiceNetwork" && c.args.snapshot.scopes.length === 0;
  if (
    principal.kind === "account"
      ? principal.accountId !== g.accountId
      : !WORKER_METHODS.some((m) => m === c.method) && !retirement
  )
    refuseLocal();

  const core = buildCoreDeviceOp(call, c);
  if (core !== undefined) return core;

  switch (c.method) {
    case "lowerCeiling":
      return buildLowerCeiling(c, g, ceiling);
    case "stopTree":
      return ordinaryFrame(c.method, c.args.tree);
    case "ensureService":
      return buildEnsureService(c, g, timeoutMs, stage, storedDigest);
    case "serviceStatus":
      return { op: "service.status", name: c.args.name };
    case "stopService":
      return { op: "service.stop", name: c.args.name };
    case "stopHostService":
      if (c.args.stop.machineId !== g.machineId) refuseLocal();
      return { op: "service.stopHost", ...c.args.stop };
    case "syncServiceNetwork":
      if (c.args.snapshot.epoch !== g.epoch) refuseLocal();
      return { op: "service.network", ...c.args.snapshot };
    case "serviceRequest":
      return buildServiceRequest(call, c);
    case "openStream":
      return { service: c.args.target.service };
    // Reports and filesystem records have no machine request. Callbacks originate at the gateway.
    default:
      return refuseLocal();
  }
}

/** How long the machine may work on `c` before it answers; undefined for a bounded quick act. */
function machineWorkMs(c: DeviceCall): number | undefined {
  switch (c.method) {
    case "exec":
      return c.args.req.timeoutMs;
    case "serviceRequest":
      return c.args.timeoutMs;
    case "ensureService":
      if (c.args.ifRunning === true) return undefined;
      return c.args.spec.host ? HOST_SERVICE_START_MACHINE_MS : SERVICE_START_MACHINE_MS;
    default:
      return undefined;
  }
}

/** Refuse before dispatch when the machine's work and its answer cannot both fit. */
export function requireLocalBudget(
  c: DeviceCall,
  g: { answerMarginMs: number },
  budget: number,
): void {
  const work = machineWorkMs(c);
  if (work === undefined || work + g.answerMarginMs <= budget) return;
  if (c.method === "serviceRequest") throw new ServiceRequestBudgetError();
  refuseLocal();
}

function decodedBase64(text: string) {
  const data = Buffer.from(text, "base64");
  if (data.toString("base64") !== text) refuseLocal();
  deviceJson(data.toString("latin1"), 6 * data.length + 2);
  return Uint8Array.from(data);
}

export function projectLocalResult(c: DeviceCall, result: unknown, instanceId: string) {
  switch (c.method) {
    case "create":
      return { id: instanceId, ...parseOpResult("create", result) };
    case "resume":
      return parseOpResult("resume", result).state;
    case "readFile": {
      const file = parseOpResult("readFile", result);
      return file && { data: decodedBase64(file.dataB64), truncated: file.truncated };
    }
    case "serviceRequest":
      return decodedBase64(codecValue(z.strictObject({ body: z.string() }), result).body);
    default:
      return result;
  }
}

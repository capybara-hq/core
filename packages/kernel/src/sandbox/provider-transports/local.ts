import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as sdk from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import { ISOLATED_UNARY_DEADLINE_MS } from "../../dial-in/envelope.js";
import {
  type DeviceControls,
  deviceJson,
  readDeviceBody,
} from "../../extensions/isolated/codecs/device-controls.js";
import {
  type DeviceCall,
  type DeviceOutcome,
  parseDeviceCall,
  parseDeviceOutcome,
} from "../../extensions/isolated/codecs/device-provider.js";
import type { DeviceFailure } from "../../extensions/isolated/codecs/device-provider-errors.js";
import { codecValue } from "../../extensions/isolated/codecs/index.js";
import type { BoundDeviceCall } from "../provider-dispatch.js";
import type { DeviceMethod, DeviceTransport } from "./contracts.js";
import {
  buildLocalFrame,
  projectLocalResult,
  requireLocalBudget,
  WORKER_METHODS,
} from "./local-frames.js";
import {
  type LocalGateway,
  type LocalRoute,
  machineFailure,
  matchLocalCall,
  pinLocalGateway,
  refuseLocal,
  ServiceFrameError,
  transportFailure,
} from "./local-gateway.js";
import { localStopTransport } from "./local-stop-transport.js";

export type { LocalGateway };
export { localStopTransport, ServiceFrameError, WORKER_METHODS };

interface Options extends ParametersOfCall {
  controls: DeviceControls;
  gateway: LocalGateway;
  protocol: string;
  args: unknown;
  timeoutMs: number;
  ceiling?: sdk.MachineConsent;
  storedDigest?: string;
  /** Resolve only at the authenticated hop, after admission. */
  secretEnv?: () => Readonly<Record<string, string>>;
}
type ParametersOfCall = Parameters<typeof parseDeviceCall>[1];

const stepSchema = z.strictObject({ step: z.string(), localIds: z.array(z.string()).max(1) });
type Step = z.infer<typeof stepSchema>;
const streamTickets = z.strictObject({
  read: z.strictObject({ kind: z.literal("read"), handle: z.string() }),
  send: z.strictObject({ kind: z.literal("send"), handle: z.string() }),
  close: z.strictObject({ kind: z.literal("close"), handle: z.string() }),
});
type Prepared = DeviceTransport<DeviceMethod, Step, DeviceOutcome> & {
  readonly step: Step;
  takeStream(): z.infer<typeof streamTickets>;
};

function applySecretEnv(
  c: DeviceCall,
  frame: unknown,
  secretEnv: (() => Readonly<Record<string, string>>) | undefined,
): unknown {
  if (!secretEnv) return frame;
  if (c.method !== "exec" && c.method !== "startBackground") refuseLocal();
  const extra = secretEnv();
  for (const k of Object.keys(extra)) {
    if (Object.hasOwn(c.args.req.env ?? {}, k)) refuseLocal();
  }
  return parseDeviceFrame(
    {
      op: c.method === "exec" ? "exec" : "backgroundStart",
      args: { ...c.args.req, env: { ...c.args.req.env, ...extra } },
    },
    "req",
  );
}

async function runStagedUploads(
  c: DeviceCall,
  g: LocalGateway,
  upload: Iterable<sdk.DeviceServiceUploadChunk>,
  signal: AbortSignal,
  sameRoute: (live: LocalRoute | null) => void,
  verify: (signal: AbortSignal) => Promise<void>,
  remaining: () => number,
): Promise<boolean> {
  let staged = false;
  for (const piece of upload) {
    staged = true;
    await verify(signal);
    const ms = remaining();
    if (!g.captureUpload || ms < 1) refuseLocal();
    requireLocalBudget(c, g, ms);
    // A chunk has no readiness wait and keeps its own unary cap.
    const capture = await g.captureUpload(Math.min(ms, ISOLATED_UNARY_DEADLINE_MS));
    try {
      const sub = pinLocalGateway(capture.gateway);
      sameRoute(sub.g);
      await sub.check(signal);
      await verify(signal);
      const left = remaining();
      if (left < 1) refuseLocal();
      const reply = await sub.request(piece, Math.min(left, ISOLATED_UNARY_DEADLINE_MS), signal);
      if (!reply.ok) refuseLocal();
      sdk.assertDeviceServiceUploadAck(piece, reply.result);
      await sub.check(signal);
      await verify(signal);
    } finally {
      capture.dispose();
    }
  }
  return staged;
}

function validateStepInput(raw: unknown, method: string, localIds: readonly string[]) {
  deviceJson(raw, 1024);
  const input = codecValue(stepSchema, raw);
  if (
    Reflect.ownKeys(raw as object).length !== 2 ||
    Reflect.ownKeys((raw as { localIds: object }).localIds).length !== localIds.length + 1 ||
    input.step !== method ||
    !isDeepStrictEqual(input.localIds, localIds)
  )
    refuseLocal();
}

/** One admitted host operation, one attempt. The child receives only step, never the
 * control ticket, body, final-hop environment or an authenticated connection object. */
export function prepareLocal(call: BoundDeviceCall, options: Options): Prepared {
  const { controls, protocol, timeoutMs, secretEnv } = options;
  const { g, check, request, sameRoute } = pinLocalGateway(options.gateway);
  matchLocalCall(call, controls, g, "work");
  if (
    protocol !== DEVICE_DIAL_IN_PROTOCOL ||
    !options.descriptor.methods.includes("dialIn.onHello") ||
    !options.descriptor.declarations.owner ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1
  )
    refuseLocal();
  const c = parseDeviceCall({ method: call.method, args: options.args }, options);
  const ceiling = options.ceiling && sdk.parseMachineConsent(options.ceiling);
  let upload: Iterable<sdk.DeviceServiceUploadChunk> = [];
  const body = buildLocalFrame(
    call,
    c,
    g,
    ceiling,
    timeoutMs,
    (chunks) => {
      upload = chunks;
    },
    options.storedDigest,
  );
  // The whole request, answer included, must fit the budget: refuse a command, a service
  // request or a service start that could still be running when the host gives up, before any
  // frame leaves.
  requireLocalBudget(c, g, timeoutMs);
  if (secretEnv && c.method !== "exec" && c.method !== "startBackground") refuseLocal();
  const localIds = c.method === "create" ? [] : [randomBytes(16).toString("hex")];
  const step = { step: c.method, localIds: [...localIds] };
  let used = false;
  function active() {
    matchLocalCall(call, controls, g, "work");
    call.signal.throwIfAborted();
    if (!Number.isFinite(call.parentDeadline) || performance.now() >= call.parentDeadline)
      refuseLocal();
    controls.invocation.remainingMs();
  }
  async function verify(signal: AbortSignal) {
    active();
    await call.check();
    active();
    await check(signal);
    active();
  }
  async function dispatchOpenStream(run: (ticket: unknown) => Promise<unknown>) {
    const open = g.openStream;
    if (!open) refuseLocal();
    const ticket = controls.openStream(body, async (id, target, opts) => {
      await verify(opts.signal);
      const stream = await open(id, target, opts);
      try {
        await verify(opts.signal);
        return stream;
      } catch (e) {
        stream.close("connection changed");
        throw e;
      }
    });
    const opened = await run(ticket);
    const error = transportFailure(opened);
    const openedTickets = error ? undefined : codecValue(streamTickets, opened);
    return { value: { ready: true }, error, openedTickets };
  }
  async function dispatchRequest(run: (ticket: unknown) => Promise<unknown>) {
    let value: unknown;
    let error: DeviceFailure | undefined;
    const ticket = controls.request(body, timeoutMs, async (_id, frame, opts) => {
      const signal = opts.signal;
      if (!signal || opts.expectedConnectionId !== g.connectionId) refuseLocal();
      await verify(signal);
      const final = applySecretEnv(c, frame, secretEnv);
      // Relay deadlines start at capture, so the final request must retain its
      // pre-upload duration. Admission still needs the actual residual time.
      const launchStart = performance.now();
      const admitted = Math.min(
        opts.timeoutMs,
        controls.invocation.remainingMs(),
        Math.floor(call.parentDeadline - launchStart),
      );
      const remaining = () =>
        Math.min(
          Math.floor(launchStart + admitted - performance.now()),
          controls.invocation.remainingMs(),
          Math.floor(call.parentDeadline - performance.now()),
        );
      const staged = await runStagedUploads(c, g, upload, signal, sameRoute, verify, remaining);
      let budget = admitted;
      if (staged) {
        // The relay expires this item at queuedAt + admitted, even when
        // preparing the original ticket took time before staging began.
        const now = g.uploadNow ? await g.uploadNow() : g.now();
        active();
        signal.throwIfAborted();
        const elapsed = now - g.queuedAt;
        if (!Number.isSafeInteger(elapsed) || elapsed < 0) refuseLocal();
        budget = Math.min(remaining(), admitted - elapsed);
      }
      if (budget < 1) refuseLocal();
      // The send budget can be shorter than the admitted one near the parent deadline:
      // the command and its answer must still fit, before any frame leaves.
      requireLocalBudget(c, g, budget);
      const reply = await request(final, admitted, signal);
      await verify(signal);
      if (!reply.ok) error = machineFailure(c, reply.error);
      else value = projectLocalResult(c, reply.result, call.instanceId);
      return null;
    });
    const reference = await run(ticket);
    const failure = transportFailure(reference);
    if (failure) error = failure;
    else await readDeviceBody(reference, g.maxFrameBytes, run);
    return { value, error };
  }
  let stream: z.infer<typeof streamTickets> | undefined;
  return {
    step,
    takeStream() {
      active();
      if (!stream) refuseLocal();
      const tickets = stream;
      stream = undefined;
      return tickets;
    },
    async dispatch(bound, raw) {
      if (used || bound !== call) refuseLocal();
      validateStepInput(raw, c.method, localIds);
      used = true;
      const scope = controls.invocation.laneScope();
      const run = (ticket: unknown) => controls.dispatch(scope, ticket);
      let value: unknown;
      let error: DeviceFailure | undefined;
      let openedTickets: z.infer<typeof streamTickets> | undefined;
      if (body === null) {
        // No machine request: the outcome is the kernel's own file system record.
        await verify(call.signal);
        value = c.method === "createFileSystem" ? { id: call.deviceId } : null;
      } else if (c.method === "openStream") {
        ({ value, error, openedTickets } = await dispatchOpenStream(run));
      } else {
        ({ value, error } = await dispatchRequest(run));
      }
      try {
        await controls.invocation.run(verify);
      } catch (e) {
        if (openedTickets) controls.invocation.close();
        throw e;
      }
      const outcome = error
        ? { method: c.method, ok: false, error }
        : { method: c.method, ok: true, value };
      const result = parseDeviceOutcome(c, outcome, {
        call: c,
        outcome,
        ...(ceiling && { ceiling }),
      });
      stream = openedTickets;
      return result;
    },
  };
}

/** Connection controls are selected by the gateway itself. A provider step never
 * selects a connection stop or turns a lifecycle operation into one. */
export async function localControl(
  call: BoundDeviceCall,
  controls: DeviceControls,
  gateway: LocalGateway,
  kind: "online" | "capacity" | "drain" | "stop",
) {
  const { g, check, send } = pinLocalGateway(gateway);
  matchLocalCall(call, controls, g, "control");
  const { invocation } = controls;
  async function verify() {
    await call.check();
    await check(invocation.signal);
    call.signal.throwIfAborted();
    invocation.remainingMs();
    if (!(performance.now() < call.parentDeadline)) refuseLocal();
  }
  async function query(target: "online" | "capacity", deviceId: string) {
    await verify();
    return g.send(JSON.stringify({ target, deviceId }), invocation.signal);
  }
  const ticket =
    kind === "capacity" || kind === "online"
      ? controls.control(kind, {
          online: async (id) => codecValue(z.boolean(), await query("online", id)),
          capacity: async (id) =>
            codecValue(
              z.strictObject({ maxFrameBytes: z.literal(g.maxFrameBytes) }).nullable(),
              await query("capacity", id),
            ),
        })
      : controls.stop(codecValue(z.enum(["drain", "stop"]), kind), async () => {
          await verify();
          await send({ type: "stop", reason: kind }, invocation.signal);
        });
  const result = await controls.dispatch(invocation.laneScope(), ticket);
  await invocation.run(verify);
  return result;
}

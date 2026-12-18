import type { DeviceAccessCtx, ToolCallContext } from "@capybara-hq/plugin-sdk";
import { DEVICE_SERVICE_MAX_MESSAGE, DeviceAccessError } from "@capybara-hq/plugin-sdk";
import type { InvokeBroker } from "./child-streams.js";
import {
  DEVICE_TRANSFER_CHUNK,
  deviceAccessInventory,
  deviceAccessReplyValue,
  parseAnswerRef,
} from "./codecs/device-access.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";

const DEVICE_ACCESS_UNAVAILABLE = "Device access is unavailable to isolated extensions";

type CallIdentity = { callId: string; conversationId: string };

/** What the child knows of the invocation a device access method runs in. */
export interface DeviceAccessInvocation {
  /**
   * The call identity the kernel sent with a tool invocation (`tool:*`), or with a watcher run
   * (`watch:*`, marked `watch`).
   */
  toolCall?: (CallIdentity & { watch?: true }) | undefined;
  /** `reportBlockedHosts` frames still in flight; the invocation settles them before it answers. */
  reports: Promise<unknown>[];
}

/** The identity fields of a tool call the extension passed, or nothing when they are not strings. */
function identityOf(call: unknown): CallIdentity | undefined {
  if (call === null || typeof call !== "object") return undefined;
  const { callId, conversationId } = call as Partial<ToolCallContext>;
  return typeof callId === "string" && typeof conversationId === "string"
    ? { callId, conversationId }
    : undefined;
}

/** The call identity of a tool invocation's or watcher run's kernel meta. */
export function invocationToolCall(
  callback: string,
  args: readonly unknown[],
): DeviceAccessInvocation["toolCall"] {
  if (callback.startsWith("tool:")) return identityOf(args[1]);
  const watched = callback.startsWith("watch:") ? identityOf(args[0]) : undefined;
  return watched && { ...watched, watch: true };
}

const invalid = (message: string) => new DeviceAccessError("invalid_request", message);

/**
 * The isolated child's `ctx.deviceAccess` (5.1e). The tool-scoped methods send only data and the
 * identity of the call the extension passed; the host runs them with the invocation's own live
 * call and refuses a mismatch. A body or service files above one chunk travel as an upload bound
 * to the invocation, and a large answer is read back in chunks. In a watcher run only `request`
 * crosses (the host runs it `ifRunning`) and reports are dropped. Every other method refuses with
 * `DeviceAccessError` `capability_missing` and no broker frame, completing as the SDK method does
 * (the third column of {@link deviceAccessInventory}).
 */
export function childDeviceAccess(
  broker: InvokeBroker,
  current: () => DeviceAccessInvocation | undefined,
): DeviceAccessCtx {
  const refusal = () => new DeviceAccessError("capability_missing", DEVICE_ACCESS_UNAVAILABLE);
  const methods: Record<string, (...args: never[]) => unknown> = {};
  for (const [method, [, , completion]] of Object.entries(deviceAccessInventory)) {
    methods[method] =
      completion === "promise"
        ? () => Promise.reject(refusal())
        : () => {
            throw refusal();
          };
  }
  const ask = async (method: string, frame: Record<string, unknown>, bytes?: Uint8Array) =>
    deviceAccessReplyValue(await broker("deviceAccess", method, [frame], undefined, bytes));
  /** The live call the extension passed: its identity, or a refusal outside such an invocation. */
  const passed = (call: unknown, { watch = false } = {}) => {
    const live = current()?.toolCall;
    const identity = identityOf(call);
    if (!live || !identity || (live.watch === true && !watch)) throw refusal();
    return identity;
  };

  /** Sends `bytes` (more than one chunk) as an upload of the invocation; its handle. */
  const upload = async (call: CallIdentity, bytes: Uint8Array): Promise<string> => {
    const id = await broker<unknown>("deviceAccess", "openUpload", [
      { call, size: bytes.byteLength },
    ]);
    if (typeof id !== "string") throw new IsolatedRpcError("invalid");
    try {
      for (let offset = 0; offset < bytes.byteLength; offset += DEVICE_TRANSFER_CHUNK) {
        const chunk = bytes.subarray(offset, offset + DEVICE_TRANSFER_CHUNK);
        await broker("deviceAccess", "write", [id, offset], undefined, chunk);
      }
    } catch (error) {
      await broker("deviceAccess", "close", [id]).catch(() => {});
      throw error;
    }
    return id;
  };

  /** Reads a large answer back, chunk by chunk, in order. */
  const readAnswer = async (ref: unknown): Promise<Uint8Array> => {
    const { response, size } = parseAnswerRef(ref);
    const out = new Uint8Array(size);
    let offset = 0;
    try {
      while (offset < size) {
        const part = await broker<unknown>("deviceAccess", "read", [response, offset]);
        if (!(part instanceof RpcByteChunk)) throw new IsolatedRpcError("invalid");
        const end = offset + part.bytes.byteLength;
        const { done } = (part.metadata ?? {}) as { done?: unknown };
        if (
          part.bytes.byteLength === 0 ||
          part.bytes.byteLength > DEVICE_TRANSFER_CHUNK ||
          end > size ||
          done !== (end === size)
        )
          throw new IsolatedRpcError("invalid");
        out.set(part.bytes, offset);
        offset = end;
      }
    } catch (error) {
      await broker("deviceAccess", "close", [response]).catch(() => {});
      throw error;
    }
    return out;
  };

  methods.request = (async (call, req) => {
    const identity = passed(call, { watch: true });
    const body = req?.body;
    if (!(body instanceof Uint8Array)) throw invalid("The request body must be a Uint8Array");
    if (body.byteLength > DEVICE_SERVICE_MAX_MESSAGE)
      throw invalid(`The request body exceeds ${DEVICE_SERVICE_MAX_MESSAGE} bytes`);
    const frame: Record<string, unknown> = {
      call: identity,
      service: req.service,
      timeoutMs: req.timeoutMs,
      ...(req.ifRunning !== undefined && { ifRunning: req.ifRunning }),
    };
    const large = body.byteLength > DEVICE_TRANSFER_CHUNK;
    if (large) frame.upload = await upload(identity, body);
    const reply = await broker<unknown>(
      "deviceAccess",
      "request",
      [frame],
      undefined,
      large || body.byteLength === 0 ? undefined : body,
    );
    // one chunk or less arrives beside the reply
    if (reply instanceof RpcByteChunk) {
      const { ok } = (reply.metadata ?? {}) as { ok?: unknown };
      if (ok !== true || Object.keys(reply.metadata as object).length !== 1)
        throw new IsolatedRpcError("invalid");
      return Uint8Array.from(reply.bytes);
    }
    const value = deviceAccessReplyValue(reply);
    return value === undefined ? new Uint8Array(0) : readAnswer(value);
  }) satisfies DeviceAccessCtx["request"];

  methods.ensureService = (async (call, spec) => {
    const identity = passed(call);
    if (spec === null || typeof spec !== "object") throw invalid("The service spec is invalid");
    const files = spec.files;
    if (files === null || typeof files !== "object") throw invalid("The service files are invalid");
    // path order (the host checks it), the bytes concatenated in that order
    const paths = Object.keys(files).sort();
    let total = 0;
    for (const path of paths) {
      const bytes = files[path];
      if (!(bytes instanceof Uint8Array)) throw invalid("Every service file must be a Uint8Array");
      total += bytes.byteLength;
    }
    if (total > DEVICE_SERVICE_MAX_MESSAGE)
      throw invalid(`The service files exceed ${DEVICE_SERVICE_MAX_MESSAGE} bytes`);
    const frame: Record<string, unknown> = {
      call: identity,
      spec: {
        name: spec.name,
        runtime: spec.runtime,
        entry: spec.entry,
        args: spec.args,
        ...(spec.env !== undefined && { env: spec.env }),
        files: paths.map((path) => [path, (files[path] as Uint8Array).byteLength]),
      },
    };
    if (total > 0) {
      const all = new Uint8Array(total);
      let offset = 0;
      for (const path of paths) {
        all.set(files[path] as Uint8Array, offset);
        offset += (files[path] as Uint8Array).byteLength;
      }
      frame.upload = await upload(identity, all);
    }
    return (await ask("ensureService", frame)) as Awaited<
      ReturnType<DeviceAccessCtx["ensureService"]>
    >;
  }) satisfies DeviceAccessCtx["ensureService"];

  methods.reportBlockedHosts = ((call, hosts, opts) => {
    const state = current();
    const identity = identityOf(call);
    // Outside a tool invocation there is no call to report on: refused, as the host would.
    if (!state?.toolCall || !identity) throw refusal();
    // A watcher's reports reach no call result: dropped without a frame.
    if (state.toolCall.watch === true) return;
    const frame = { call: identity, hosts, ...(opts !== undefined && { opts }) };
    // Void in the SDK: the frame is ordered before the invocation's result, and its outcome is
    // never the extension's (a report is an observation, never a result or a grant).
    state.reports.push(ask("reportBlockedHosts", frame).catch(() => {}));
  }) satisfies DeviceAccessCtx["reportBlockedHosts"];

  methods.requestSiteAccess = (async (call, siteAsk) => {
    await ask("requestSiteAccess", { call: passed(call), ask: siteAsk });
  }) satisfies DeviceAccessCtx["requestSiteAccess"];

  methods.siteGrants = (async (scope) => {
    const live = current()?.toolCall;
    // A route `siteGrants` arrives with plan PR 3; here only a tool invocation's own conversation.
    if (!live || live.watch === true || scope === null || typeof scope !== "object")
      throw refusal();
    const call = { callId: live.callId, conversationId: scope.conversationId };
    return (await ask("siteGrants", { call, service: scope.service })) as Awaited<
      ReturnType<DeviceAccessCtx["siteGrants"]>
    >;
  }) satisfies DeviceAccessCtx["siteGrants"];

  methods.loopbackPorts = (async (scope) => {
    const live = current()?.toolCall;
    // A route `loopbackPorts` arrives with plan PR 3b; here only a tool invocation's own
    // conversation, as `siteGrants`.
    if (!live || live.watch === true || scope === null || typeof scope !== "object")
      throw refusal();
    const call = { callId: live.callId, conversationId: scope.conversationId };
    return (await ask("loopbackPorts", { call, service: scope.service })) as Awaited<
      ReturnType<DeviceAccessCtx["loopbackPorts"]>
    >;
  }) satisfies DeviceAccessCtx["loopbackPorts"];

  return Object.freeze(methods) as unknown as DeviceAccessCtx;
}

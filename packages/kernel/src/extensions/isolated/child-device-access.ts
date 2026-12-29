import { setTimeout as delay } from "node:timers/promises";
import type { DeviceAccessCtx, DeviceServiceSpec, ToolCallContext } from "@capybara-hq/plugin-sdk";
import { DEVICE_SERVICE_MAX_MESSAGE, DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { STANDARD_CAPACITY } from "../../config/capacity-presets.js";
import { serviceFileBytes } from "../../sandbox/service-spec.js";
import type { InvokeBroker } from "./child-streams.js";
import {
  DEVICE_ACCESS_NOT_OWNER_TEXT,
  DEVICE_TRANSFER_CHUNK,
  type DeviceRouteMethod,
  deviceAccessInventory,
  deviceAccessReplyValue,
  deviceRouteReplyValue,
  HOST_SCOPE_TEXT,
  INVOCATION_PERSON,
  isToolCallShape,
  parseAnswerRef,
} from "./codecs/device-access.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";

// lanes.ts (SharedIngress.forClass) halves the standard ingress rate for requests. The
// initialize/prepareIngress receiveBudget protects the opposite direction. child-ingress.ts
// (childIngressLimits, increasedChildIngress) floors it at the default, adds headroom and
// only raises it, so it cannot reveal the current host quota. Pace at 90% of the default
// request rate. The host still enforces its own shared, possibly lower, limits (#2485).
const FILE_BYTES_PER_SECOND = (STANDARD_CAPACITY.ingressBytesPerSecond / 2) * 0.9;

interface ServiceFiles {
  byteLength: number;
  parts: Uint8Array[];
}

/** Keep one chunk of scratch space alongside the plugin's immutable service files. */
function* uploadChunks(source: Uint8Array | ServiceFiles) {
  if (source instanceof Uint8Array) {
    for (let i = 0; i < source.byteLength; i += DEVICE_TRANSFER_CHUNK)
      yield source.subarray(i, i + DEVICE_TRANSFER_CHUNK);
    return;
  }
  let chunk = new Uint8Array(DEVICE_TRANSFER_CHUNK);
  let used = 0;
  for (const part of source.parts) {
    let start = 0;
    while (start < part.byteLength) {
      const count = Math.min(part.byteLength - start, chunk.length - used);
      chunk.set(part.subarray(start, start + count), used);
      used += count;
      start += count;
      if (used === chunk.length) {
        yield chunk;
        chunk = new Uint8Array(DEVICE_TRANSFER_CHUNK);
        used = 0;
      }
    }
  }
  if (used) yield chunk.subarray(0, used);
}

const DEVICE_ACCESS_UNAVAILABLE = "Device access is unavailable to isolated extensions";

type CallIdentity = { callId: string; conversationId: string };
type PersonAt = { person: string; deviceId: string };

/** What the child knows of the invocation a device access method runs in. */
export interface DeviceAccessInvocation {
  signal?: AbortSignal | undefined;
  /**
   * The call identity the kernel sent with a tool invocation (`tool:*`), or with a watcher run
   * (`watch:*`, marked `watch`).
   */
  toolCall?: (CallIdentity & { watch?: true }) | undefined;
  /** `reportBlockedHosts` frames still in flight; the invocation settles them before it answers. */
  reports: Promise<unknown>[];
  /** An HTTP route invocation (5.1e PR 3b): the viewer methods cross for the host to admit. */
  route?: boolean;
  /**
   * A person invocation's mapping (5.1e PR 4p): the reference of the person handle the extension
   * passed, when it is the one this invocation handed it (a conversation target call's, or an org
   * UI action's or query's); undefined for anything else.
   */
  person?: (candidate: unknown) => string | undefined;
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
 * crosses (the host runs it `ifRunning`) and reports are dropped. In a person invocation (a
 * conversation target call, an org UI action or query) `personalDevices`, `ensureHostService` and
 * `hostRequest` cross with the reference of the invocation's own person handle (5.1e PR 4p). Every
 * other method refuses with
 * `DeviceAccessError` `capability_missing` and no broker frame, completing as the SDK method does
 * (the third column of {@link deviceAccessInventory}).
 */
export function childDeviceAccess(
  broker: InvokeBroker,
  current: () => DeviceAccessInvocation | undefined,
  /**
   * Registers a setup `onServiceEvent` handler in the child's ledger (5.1e PR 4e); false when the
   * revision cannot take service events (it provides no conversation target).
   */
  onServiceEvent?: (...args: Parameters<DeviceAccessCtx["onServiceEvent"]>) => boolean,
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

  /** Upload a message body or the files of one service. */
  const upload = async (
    owner: ({ call: CallIdentity } | { at: PersonAt }) & { files?: true },
    bytes: Uint8Array | ServiceFiles,
  ): Promise<string> => {
    const signal = current()?.signal;
    const id = await broker<unknown>("deviceAccess", "openUpload", [
      { ...owner, size: bytes.byteLength },
    ]);
    if (typeof id !== "string") throw new IsolatedRpcError("invalid");
    const started = performance.now();
    try {
      let offset = 0;
      for (const chunk of uploadChunks(bytes)) {
        if (owner.files) {
          // Another child may have just uploaded the same files before an approval.
          // Charge from the first chunk instead of assuming a fresh shared bucket.
          const sentThrough = offset + chunk.byteLength;
          const wait = started + (sentThrough * 1000) / FILE_BYTES_PER_SECOND - performance.now();
          if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
          signal?.throwIfAborted();
        }
        await broker("deviceAccess", "write", [id, offset], undefined, chunk);
        offset += chunk.byteLength;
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

  const decodeReplyBytes = async (
    reply: unknown,
    extract: (raw: unknown) => unknown,
  ): Promise<Uint8Array> => {
    if (reply instanceof RpcByteChunk) {
      const { ok } = (reply.metadata ?? {}) as { ok?: unknown };
      if (ok !== true || Object.keys(reply.metadata as object).length !== 1)
        throw new IsolatedRpcError("invalid");
      return Uint8Array.from(reply.bytes);
    }
    const value = extract(reply);
    return value === undefined ? new Uint8Array(0) : readAnswer(value);
  };

  const handleRouteRequest: DeviceAccessCtx["request"] = async (call, req) => {
    const body = req?.body;
    if (!(body instanceof Uint8Array)) throw invalid("The request body must be a Uint8Array");
    if (body.byteLength > DEVICE_TRANSFER_CHUNK)
      throw invalid(`A panel request body exceeds ${DEVICE_TRANSFER_CHUNK} bytes`);
    const reply = await broker<unknown>(
      "deviceAccess",
      "route.request",
      [
        {
          scope: {
            orgId: (call as { orgId?: unknown } | null)?.orgId,
            accountId: (call as { accountId?: unknown } | null)?.accountId,
            conversationId: (call as { conversationId?: unknown } | null)?.conversationId,
          },
          service: req.service,
          timeoutMs: req.timeoutMs,
        },
      ],
      undefined,
      body.byteLength === 0 ? undefined : body,
    );
    return decodeReplyBytes(reply, (raw) => deviceRouteReplyValue("request", raw));
  };

  methods.request = (async (call, req) => {
    // A route's panel request (5.1e PR 3b'): the extension passes the viewer's scope; only its
    // org, account and conversation cross, the host runs it ifRunning with the route's viewer,
    // the body at most one chunk.
    if (inRoute()) return handleRouteRequest(call, req);
    // a viewer scope outside its route refuses as the kernel does in process (#2275 D2)
    if (!isToolCallShape(call))
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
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
    if (large) frame.upload = await upload({ call: identity }, body);
    const reply = await broker<unknown>(
      "deviceAccess",
      "request",
      [frame],
      undefined,
      large || body.byteLength === 0 ? undefined : body,
    );
    // one chunk or less arrives beside the reply
    return decodeReplyBytes(reply, deviceAccessReplyValue);
  }) satisfies DeviceAccessCtx["request"];

  const ensure = async (
    method: "ensureService" | "ensureHostService",
    owner: { call: CallIdentity } | { at: PersonAt },
    spec: Record<string, unknown>,
    all: ServiceFiles,
  ) => {
    try {
      const frame: Record<string, unknown> = { ...owner, spec };
      if (all.byteLength) frame.upload = await upload({ ...owner, files: true }, all);
      const targetEnsure =
        method === "ensureHostService" && "at" in owner && owner.at.person !== INVOCATION_PERSON;
      const reply = await broker("deviceAccess", method, [frame]);
      return deviceAccessReplyValue(reply, targetEnsure) as Awaited<
        ReturnType<DeviceAccessCtx["ensureService"]>
      >;
    } catch (error) {
      if (all.byteLength && error instanceof IsolatedRpcError && error.code === "overloaded")
        throw new DeviceAccessError(
          "provider_unavailable",
          "Service file upload exceeded the RPC rate or capacity limit. Reduce the service files or ask an administrator to check ingressBytesPerSecond.",
          { cause: error },
        );
      throw error;
    }
  };

  /** A service's files in path order, concatenated: the frame's spec and the bytes. */
  const specFiles = (spec: DeviceServiceSpec) => {
    const files = spec.files;
    if (files === null || typeof files !== "object") throw invalid("The service files are invalid");
    const snapshot = Object.fromEntries(Object.entries(files));
    const byteLength = serviceFileBytes(snapshot);
    const parts: Uint8Array[] = [];
    const sizes: [string, number][] = [];
    for (const path of Object.keys(snapshot).sort()) {
      const bytes = snapshot[path] as Uint8Array;
      parts.push(bytes);
      sizes.push([path, bytes.byteLength]);
    }
    return { sizes, all: { byteLength, parts } };
  };

  methods.ensureService = (async (call, spec) => {
    const identity = passed(call);
    if (spec === null || typeof spec !== "object") throw invalid("The service spec is invalid");
    const { sizes, all } = specFiles(spec);
    return ensure(
      "ensureService",
      { call: identity },
      {
        name: spec.name,
        runtime: spec.runtime,
        entry: spec.entry,
        args: spec.args,
        ...(spec.env !== undefined && { env: spec.env }),
        files: sizes,
      },
      all,
    );
  }) satisfies DeviceAccessCtx["ensureService"];

  /**
   * A person scope the extension passed (5.1e PR 4p): the reference of this invocation's own person
   * handle and the device it chose. A tool scope's host calls do not cross; any other value is not
   * a scope the kernel issued.
   */
  const personAt = (at: unknown): PersonAt => {
    // outside a person invocation, and for a tool scope, the method does not cross at all
    const map = current()?.person;
    if (!map || (at !== null && typeof at === "object" && "call" in at)) throw refusal();
    const { person, deviceId } = (at ?? {}) as { person?: unknown; deviceId?: unknown };
    const ref = map(person);
    if (ref === undefined || typeof deviceId !== "string" || deviceId === "")
      throw invalid(HOST_SCOPE_TEXT);
    return { person: ref, deviceId };
  };

  methods.ensureHostService = (async (at, spec) => {
    const scope = personAt(at);
    if (spec === null || typeof spec !== "object") throw invalid("The service spec is invalid");
    const { sizes, all } = specFiles(spec);
    return ensure(
      "ensureHostService",
      { at: scope },
      {
        name: spec.name,
        runtime: spec.runtime,
        entry: spec.entry,
        args: spec.args,
        ...(spec.env !== undefined && { env: spec.env }),
        host: spec.host,
        files: sizes,
      },
      all,
    );
  }) satisfies DeviceAccessCtx["ensureHostService"];

  methods.hostRequest = (async (at, req) => {
    const scope = personAt(at);
    const body = req?.body;
    if (!(body instanceof Uint8Array)) throw invalid("The request body must be a Uint8Array");
    if (body.byteLength > DEVICE_SERVICE_MAX_MESSAGE)
      throw invalid(`The request body exceeds ${DEVICE_SERVICE_MAX_MESSAGE} bytes`);
    const frame: Record<string, unknown> = {
      at: scope,
      service: req.service,
      timeoutMs: req.timeoutMs,
      ...(req.ifRunning !== undefined && { ifRunning: req.ifRunning }),
    };
    const large = body.byteLength > DEVICE_TRANSFER_CHUNK;
    if (large) frame.upload = await upload({ at: scope }, body);
    const reply = await broker<unknown>(
      "deviceAccess",
      "hostRequest",
      [frame],
      undefined,
      large || body.byteLength === 0 ? undefined : body,
    );
    if (reply instanceof RpcByteChunk) {
      const { ok } = (reply.metadata ?? {}) as { ok?: unknown };
      if (ok !== true || Object.keys(reply.metadata as object).length !== 1)
        throw new IsolatedRpcError("invalid");
      return Uint8Array.from(reply.bytes);
    }
    const value = deviceAccessReplyValue(reply);
    return value === undefined ? new Uint8Array(0) : readAnswer(value);
  }) satisfies DeviceAccessCtx["hostRequest"];

  methods.personalDevices = (async (args) => {
    // only in a person invocation, for its own person (the host checks the org and account)
    if (current()?.person === undefined) throw refusal();
    return (await ask("personalDevices", {
      orgId: args?.orgId,
      accountId: args?.accountId,
    })) as Awaited<ReturnType<DeviceAccessCtx["personalDevices"]>>;
  }) satisfies DeviceAccessCtx["personalDevices"];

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

  /** A route invocation's viewer method: the scope the extension passed, which the host checks. */
  const routeAsk = async (
    method: DeviceRouteMethod,
    scope: unknown,
    fields: Record<string, unknown>,
    bytes?: Uint8Array,
  ) => {
    if (current()?.route !== true || scope === null || typeof scope !== "object") throw refusal();
    const { orgId, accountId, conversationId } = scope as Record<string, unknown>;
    const frame = { scope: { orgId, accountId, conversationId }, ...fields };
    return deviceRouteReplyValue(
      method,
      await broker("deviceAccess", `route.${method}`, [frame], undefined, bytes),
    );
  };
  /** Outside a tool invocation, a route's viewer method; in one, the tool method. */
  const inRoute = () => {
    const state = current();
    return state?.route === true && state.toolCall === undefined;
  };

  methods.streamTicket = (async (scope) =>
    (await routeAsk("streamTicket", scope, { service: scope?.service })) as Awaited<
      ReturnType<DeviceAccessCtx["streamTicket"]>
    >) satisfies DeviceAccessCtx["streamTicket"];

  methods.addNetworkHosts = (async (scope) => {
    if (current()?.route !== true) throw refusal();
    // pure input validation, before any frame, with the backend's own TypeError
    const hosts = scope?.hosts;
    const wildcard = Array.isArray(hosts)
      ? hosts.find((h) => typeof h !== "string" || h.includes("*"))
      : undefined;
    if (wildcard !== undefined)
      throw new TypeError(
        `${String(wildcard)} is not an exact host name: ctx.deviceAccess.addNetworkHosts takes exact host names only (no "*." wildcard).`,
      );
    await routeAsk("addNetworkHosts", scope, { hosts });
  }) satisfies DeviceAccessCtx["addNetworkHosts"];

  methods.answerHandoff = (async (scope) => {
    await routeAsk("answerHandoff", scope, {
      callId: scope?.callId,
      handoffConversationId: scope?.handoffConversationId,
      done: scope?.done,
    });
  }) satisfies DeviceAccessCtx["answerHandoff"];

  methods.grantLoopbackPort = (async (scope) =>
    (await routeAsk("grantLoopbackPort", scope, {
      service: scope?.service,
      port: scope?.port,
    })) as Awaited<
      ReturnType<DeviceAccessCtx["grantLoopbackPort"]>
    >) satisfies DeviceAccessCtx["grantLoopbackPort"];

  methods.revokeLoopbackPort = (async (scope) => {
    await routeAsk("revokeLoopbackPort", scope, { service: scope?.service, port: scope?.port });
  }) satisfies DeviceAccessCtx["revokeLoopbackPort"];

  methods.revokeSiteGrant = (async (scope) => {
    await routeAsk("revokeSiteGrant", scope, {
      service: scope?.service,
      origin: scope?.origin,
      action: scope?.action,
    });
  }) satisfies DeviceAccessCtx["revokeSiteGrant"];

  methods.siteGrants = (async (scope) => {
    if (inRoute())
      return (await routeAsk("siteGrants", scope, { service: scope?.service })) as Awaited<
        ReturnType<DeviceAccessCtx["siteGrants"]>
      >;
    const live = current()?.toolCall;
    // a tool invocation's own conversation
    if (!live || live.watch === true || scope === null || typeof scope !== "object")
      throw refusal();
    const call = { callId: live.callId, conversationId: scope.conversationId };
    return (await ask("siteGrants", { call, service: scope.service })) as Awaited<
      ReturnType<DeviceAccessCtx["siteGrants"]>
    >;
  }) satisfies DeviceAccessCtx["siteGrants"];

  methods.loopbackPorts = (async (scope) => {
    if (inRoute())
      return (await routeAsk("loopbackPorts", scope, { service: scope?.service })) as Awaited<
        ReturnType<DeviceAccessCtx["loopbackPorts"]>
      >;
    const live = current()?.toolCall;
    // a tool invocation's own conversation, as `siteGrants`
    if (!live || live.watch === true || scope === null || typeof scope !== "object")
      throw refusal();
    const call = { callId: live.callId, conversationId: scope.conversationId };
    return (await ask("loopbackPorts", { call, service: scope.service })) as Awaited<
      ReturnType<DeviceAccessCtx["loopbackPorts"]>
    >;
  }) satisfies DeviceAccessCtx["loopbackPorts"];

  if (onServiceEvent)
    methods.onServiceEvent = ((service, handler) => {
      if (!onServiceEvent(service, handler)) throw refusal();
    }) satisfies DeviceAccessCtx["onServiceEvent"];
  return Object.freeze(methods) as unknown as DeviceAccessCtx;
}

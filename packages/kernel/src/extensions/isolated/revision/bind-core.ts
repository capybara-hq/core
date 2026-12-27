import {
  type AvailableHook,
  type HookHandler,
  type RouteCaller,
  type RouteHandler,
  type RouteInput,
  routeKey,
  type SetupCheckArgs,
  type SetupCheckResult,
  type ToolHandler,
  type ToolWatcher,
  type UiActionArgs,
  type UiActionResult,
  type UiQueryArgs,
  type UiRenderArgs,
  type UiView,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { serviceEventAttemptSignal } from "../../../device-access/service-event-attempt.js";
import { ApiError } from "../../../errors.js";
import { UI_CALL_TIMEOUT_MS, UI_QUERY_TIMEOUT_MS } from "../../../ui/time-limits.js";
import { closeByKernel, ROUTE_SOCKET_CLOSE } from "../../routes/socket.js";
import type { ChildCallback } from "../child-protocol.js";
import { policyDecision, policyRequest } from "../codecs/hooks.js";
import {
  decodeHttpResponse,
  encodeHttpRequest,
  type HttpRequestFrame,
  httpWrittenReply,
  IsolatedHttpBodyTooLarge,
} from "../codecs/http.js";
import { identityConfig } from "../codecs/identity-source.js";
import { SERVICE_EVENT_CODEC_MS, targetCodec } from "../codecs/target-wire.js";
import { HttpExchange } from "../http-exchange.js";
import type { Invocation } from "../lanes.js";
import { IsolatedRpcError, MAX_RPC_LEASE_MS } from "../rpc.js";
import { key } from "./registration.js";
import {
  type BindDeps,
  type Meta,
  routeScopeOf,
  type SendFn,
  serializable,
  uiArgs,
  uiPerson,
} from "./types.js";

/** The SDK's bound on a route's `limits.streamSeconds`: a stream invocation's longest lease. */
const ROUTE_STREAM_SECONDS_MAX = 86_400;
/** How long a socket's invocation may run on after its socket closed. */
const SOCKET_SETTLE_MS = 5_000;

export function bindHttpRoute(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "http.route" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { manifest } = deps;
  const id = descriptor.id;
  // The kernel already resolved the caller and validated the request (dispatch). The child
  // gets one frame; a body over the frame limit it pulls (`http.read`), a large or streamed
  // response it writes (`http.respond` / `write` / `end`), a socket it drives (`http.ws.*`),
  // all through this invocation's exchange, which its end fences. A stream or socket is a
  // leased invocation in a stream slot of the lane, bounded by the route's longest life (the
  // dispatch ends it sooner at the effective limit). The response policy runs on the kernel.
  const declared = (manifest.permissions?.http ?? []).find((r) => routeKey(r) === descriptor.route);
  const response = declared?.response ?? "unary";
  const leaseFor = () => ({
    work: "stream" as const,
    lease: {
      hardMs: Math.min(
        (declared?.limits?.streamSeconds ?? ROUTE_STREAM_SECONDS_MAX) * 1000,
        MAX_RPC_LEASE_MS,
      ),
    },
  });
  const invoke = (
    caller: RouteCaller,
    frame: HttpRequestFrame,
    http: HttpExchange,
    signal: AbortSignal,
    route?: Invocation["route"],
  ) => {
    const orgId = "orgId" in caller ? caller.orgId : undefined;
    // the caller without its config: the child gets the effective config only through the
    // invocation's config versions (never a second copy in the arguments)
    const { config: _config, ...publicCaller } = caller as RouteCaller & { config?: unknown };
    return send<unknown>(
      id,
      [frame, serializable(publicCaller as Meta)],
      {
        ...(orgId !== undefined && { orgId }),
        ...("config" in caller && { config: caller.config }),
        signal,
      },
      { exchange: { http, ...(response !== "unary" && leaseFor()), ...(route && { route }) } },
    );
  };
  const encode = async (req: Request, input: RouteInput, mode: HttpRequestFrame["mode"]) => {
    try {
      return await encodeHttpRequest(req, input, mode);
    } catch (error) {
      if (error instanceof IsolatedHttpBodyTooLarge) {
        throw new ApiError("payload_too_large", "The request body is too large");
      }
      throw error;
    }
  };
  if (response === "websocket") {
    ctx.http.registerRouter({
      [descriptor.route]: {
        websocket: async (socket, req, caller, input) => {
          const { frame } = await encode(req, input, "socket");
          const http = new HttpExchange(undefined, socket);
          // the child answers once the socket closed; a child that does not is ended
          // shortly after (its lease would hold the stream slot until its hard limit)
          const settle = new AbortController();
          let grace: NodeJS.Timeout | undefined;
          socket.signal.addEventListener("abort", () => {
            grace = setTimeout(() => settle.abort(), SOCKET_SETTLE_MS);
          });
          try {
            httpWrittenReply.parse(await invoke(caller, frame, http, settle.signal));
          } finally {
            clearTimeout(grace);
            http.finish();
            closeByKernel(socket, ROUTE_SOCKET_CLOSE.goingAway, "handler ended");
          }
        },
      },
    });
    return;
  }
  const handler: RouteHandler = async (req, caller, input) => {
    const { frame, pulled } = await encode(req, input, response);
    const http = new HttpExchange(pulled);
    // A unary route carries its scope for device access (5.1e PR 3b): the guard's own caller
    // object, the viewer read now, while the handler still runs in the request's context, and
    // the route budget. A stream or socket route carries none: its viewer methods refuse.
    const route = routeScopeOf(caller, response);
    const reply = invoke(caller, frame, http, req.signal, route);
    reply.then(
      () => http.finish(),
      (error: unknown) => http.finish(error),
    );
    const first = await Promise.race([
      reply.then((value) => ({ value })),
      http.head.then((head) => ({ head })),
    ]);
    if ("head" in first) {
      const nullBody = [204, 205, 304].includes(first.head.status);
      if (nullBody) await http.body.cancel().catch(() => {});
      return new Response(nullBody ? null : http.body, {
        status: first.head.status,
        headers: first.head.headers,
      });
    }
    if (!httpWrittenReply.safeParse(first.value).success) return decodeHttpResponse(first.value);
    // written (its head settled first, but the reply's handler ran before it)
    if (!http.responded) throw new IsolatedRpcError("refused");
    const head = await http.head;
    return new Response(http.body, { status: head.status, headers: head.headers });
  };
  ctx.http.registerRouter({ [descriptor.route]: handler });
}

export function bindTool(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "tool" }>,
  send: SendFn,
): void {
  const id = descriptor.id;
  const handler: ToolHandler = (input, meta) =>
    send(id, [input, serializable(meta)], meta, { toolCall: meta });
  const watchId = descriptor.watchId;
  const watch: ToolWatcher | undefined = watchId
    ? (meta) => send(watchId, [serializable(meta)], meta, { dispatchCall: meta, watchCall: meta })
    : undefined;
  ctx.tools.register(descriptor.spec, handler, watch && { watch });
}

export function bindUiCallback(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "ui.view" | "ui.action" | "ui.query" }>,
  send: SendFn,
): void {
  const id = descriptor.id;
  switch (descriptor.kind) {
    case "ui.view":
      ctx.ui.view(descriptor.target, (meta: UiRenderArgs) =>
        send<UiView>(id, [serializable(meta)], meta),
      );
      break;
    // An org action or query runs for its person: the kernel's handle stays on the host, bound to
    // this invocation; the child gets only a placeholder it maps to that invocation (5.1e PR 4p).
    case "ui.action":
      ctx.ui.action(descriptor.target, (meta: UiActionArgs) =>
        send<UiActionResult>(id, [uiArgs(meta)], meta, uiPerson(meta, UI_CALL_TIMEOUT_MS)),
      );
      break;
    case "ui.query":
      ctx.ui.query(descriptor.target, (meta: UiQueryArgs) =>
        send(id, [uiArgs(meta)], meta, uiPerson(meta, UI_QUERY_TIMEOUT_MS)),
      );
      break;
  }
}

export function bindSetupCheck(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "setup.check" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { manifest, deploymentSchema } = deps;
  const id = descriptor.id;
  ctx.setup.check(descriptor.target, {
    place: descriptor.place,
    run: (meta: SetupCheckArgs) => {
      if (descriptor.place === "channel-connection" && meta.target.kind === "channel-connection") {
        const { probe, ...target } = meta.target;
        if (
          !probe ||
          !target.credentialPresent ||
          !manifest.permissions?.channelCredentials?.some(
            (d) => d.operation === `channel.setup.${descriptor.target}`,
          )
        )
          throw new IsolatedRpcError("refused");
        return send<SetupCheckResult>(id, [{ ...serializable(meta), target }], meta, {
          setupCheck: true,
          exchange: { channelProbe: probe },
        });
      }
      // An identity source's client secret stays with the kernel (2.3a): its setup checks get
      // only the policy projection (client ID and reviewed public fields), never the raw config.
      const policy = manifest.permissions?.identityPolicy;
      const scoped =
        policy === undefined
          ? meta
          : {
              ...meta,
              config: identityConfig(deploymentSchema, meta.config, policy).projection,
            };
      const args = serializable(scoped);
      if (meta.target.kind === "extension-deployment" || policy !== undefined) {
        // The deployment target and the call use the same config snapshot. An identity source's
        // target never carries config, whatever its kind (defense in depth beside registration).
        const { config: _, ...target } = meta.target as SetupCheckArgs["target"] & {
          config?: unknown;
        };
        args.target = target;
      }
      if (meta.target.kind === "extension-deployment" && meta.arkDiscovery) {
        args.arkDiscovery = { present: meta.arkDiscovery.present };
        return send<SetupCheckResult>(id, [args], scoped, {
          setupCheck: true,
          exchange: { arkDiscovery: meta.arkDiscovery },
        });
      }
      return send<SetupCheckResult>(id, [args], scoped, { setupCheck: true });
    },
  });
}

export function bindServiceEvent(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "service.event" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  // 5.1e PR 4e: the revision's own ctx.deviceAccess keeps host_not_declared, the host key's
  // gate and the revocation withdrawal; the delivery job (ServiceEvents) awaits this call.
  // Only a conversation target provider: its handler's mirror writes cross through the
  // event's service mirror, and nothing else reaches it from the child.
  const deviceAccess = ctx.deviceAccess;
  if (!deviceAccess || !deps.manifest.provides.includes(targetCodec.point))
    throw new IsolatedRpcError("refused");
  const id = descriptor.id;
  deviceAccess.onServiceEvent(descriptor.service, (event) => {
    // the delivery attempt's end and deadline bound the child's call: a handler does not
    // keep writing after its attempt failed (#2281 review L1)
    const attempt = serviceEventAttemptSignal();
    return send<void>(
      id,
      () => [],
      { orgId: event.orgId, ...(attempt && { signal: attempt }) },
      {
        // the delivery job carries no config: the org's effective config is read here
        orgIngress: true,
        codecCall: {
          point: targetCodec.point,
          method: "service",
          target: {
            method: "service",
            args: {
              orgId: event.orgId,
              accountId: event.accountId,
              deviceId: event.deviceId,
              seq: event.seq,
              body: event.body,
            },
          },
          roles: ["worker"],
          admission: { accountId: event.accountId },
          deadline: performance.now() + SERVICE_EVENT_CODEC_MS,
        },
        finish: (value) => {
          if (value !== null) throw new IsolatedRpcError("invalid");
        },
      },
    );
  });
}

export function bindQueue(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "queue" }>,
  send: SendFn,
): void {
  ctx.queue.define(
    descriptor.name,
    (data) => send<void>(descriptor.id, [data], {}, { orgIngress: true }),
    descriptor.concurrency === undefined ? undefined : { concurrency: descriptor.concurrency },
  );
}

export async function bindBus(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "bus" }>,
  send: SendFn,
): Promise<void> {
  await ctx.bus.subscribe(descriptor.topic, async (data) => {
    const message = z.object({ orgId: key, payload: z.unknown() }).safeParse(data);
    if (message.success)
      await send<void>(
        descriptor.id,
        [message.data.payload],
        { orgId: message.data.orgId },
        { orgIngress: true },
      );
  });
}

export function bindPolicyHook(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "hook.policy" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  ctx.hooks.on(
    descriptor.mount,
    async (event, signal, config) => {
      const reply = await send(
        descriptor.id,
        (codec) => [policyRequest(event, codec, deps.policyInputBudget)],
        {
          orgId: event.orgId,
          signal,
          config: config?.config,
        },
      );
      return policyDecision(reply);
    },
    { mode: "policy" },
  );
}

export function bindObserveHook(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "hook.observe" }>,
  send: SendFn,
): void {
  const observe: HookHandler<AvailableHook> = async (event, signal, config) => {
    const orgId = "orgId" in event && typeof event.orgId === "string" ? event.orgId : undefined;
    await send(descriptor.id, [event], { orgId, signal, ...(config && { config: config.config }) });
  };
  ctx.hooks.on(descriptor.mount, observe, { mode: "observe" });
}

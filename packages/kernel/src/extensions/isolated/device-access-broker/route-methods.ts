import type { DeviceAccessScope } from "@capybara-hq/plugin-sdk";
import { type KernelExtensionContext, routeDeviceAccessOf } from "../../../ctx/create-ctx.js";
import { serviceRequestTimeout } from "../../../sandbox/service-request-budget.js";
import {
  DEVICE_TRANSFER_CHUNK,
  type DeviceRouteMethod,
  type DeviceRouteScope,
  parseLoopbackGrantResult,
  parseRouteFrame,
  parseSiteGrantsResult,
  parseStreamTicketResult,
} from "../codecs/device-access.js";
import type { Invocation } from "../lanes.js";
import type { ListingEmbedCaller } from "../loopback-listing.js";
import { answer, type Dispatch, refuse, remainingMs } from "./common.js";
import { readListing } from "./listing.js";
import { bytesReply, roomBesides, type TransferBudget } from "./transfers.js";

/** The org embed caller of a unary route, as the kernel's route guard built it. */
interface RouteEmbedCaller {
  access: "embed";
  scope: "org";
  orgId: string;
  accountId: string;
  role: ListingEmbedCaller["role"];
  contribution: string;
  conversationId: string;
  exp: number;
}

interface RouteUse {
  own: DeviceRouteScope;
  caller: RouteEmbedCaller;
  route: NonNullable<Invocation["route"]>;
}

/**
 * A viewer method's admission (routes design, "Admission"): only a unary route invocation, with
 * no tool or watcher call, whose guard caller is an org embed of a conversation in the
 * invocation's org (Browser's `scopeOf`), before its budget ends. The scope is the host's, from
 * that caller: any field the child sent that differs refuses the call.
 */
function routeUse(scope: Invocation, org: string, sent: DeviceRouteScope): RouteUse {
  const route = scope.route;
  if (
    route === undefined ||
    scope.toolCall !== undefined ||
    scope.watchCall !== undefined ||
    scope.mode !== "org" ||
    !(route.deadline > performance.now())
  )
    return refuse();
  const caller = route.caller as Partial<RouteEmbedCaller>;
  if (
    caller.access !== "embed" ||
    caller.scope !== "org" ||
    caller.orgId !== org ||
    typeof caller.accountId !== "string" ||
    caller.accountId === "" ||
    typeof caller.conversationId !== "string" ||
    caller.conversationId === "" ||
    typeof caller.contribution !== "string" ||
    typeof caller.role !== "string" ||
    typeof caller.exp !== "number" ||
    // the embed token's expiry at the point of use, not only at the guard (#2275 F4)
    !(caller.exp * 1000 > Date.now())
  )
    return refuse();
  const own = {
    orgId: caller.orgId,
    accountId: caller.accountId,
    conversationId: caller.conversationId,
  };
  if (
    sent.orgId !== own.orgId ||
    sent.accountId !== own.accountId ||
    sent.conversationId !== own.conversationId
  )
    return refuse();
  return { own, caller: caller as RouteEmbedCaller, route };
}

/**
 * The viewer methods of a unary route invocation (5.1e PR 3b): each runs the revision's
 * `ctx.deviceAccess` for this route (`routeDeviceAccessOf`) with the route's viewer snapshot and
 * deadline, on the host's scope from the guard caller.
 */
export function routeMethods(
  ctx: KernelExtensionContext,
  budget: TransferBudget,
): Record<string, Dispatch> {
  const apiFor = (use: RouteUse, signal?: AbortSignal) => {
    const access = routeDeviceAccessOf(ctx)?.({
      viewer: use.route.viewer,
      deadline: use.route.deadline,
      ...(signal && { signal }),
    });
    if (!access) return refuse();
    return access;
  };
  const one = <M extends DeviceRouteMethod>(
    method: M,
    run: (
      frame: ReturnType<typeof parseRouteFrame<M>>,
      use: RouteUse,
      scope: Invocation,
      signal: AbortSignal,
      args: unknown[],
    ) => Promise<unknown>,
    arity = 1,
  ): [string, Dispatch] => [
    `deviceAccess.route.${method}`,
    async (args, org, scope, signal) => {
      if (args.length < 1 || args.length > arity) return refuse();
      const frame = parseRouteFrame(method, args[0]);
      return run(frame, routeUse(scope, org, frame.scope), scope, signal, args);
    },
  ];
  return Object.fromEntries([
    one("streamTicket", async (frame, use, scope, signal) => {
      const reply = await answer(
        scope,
        signal,
        () => apiFor(use).streamTicket({ ...use.own, service: frame.service }),
        "streamTicket",
        ctx.log,
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseStreamTicketResult(reply.value ?? null) };
    }),
    one("addNetworkHosts", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).addNetworkHosts({ ...use.own, hosts: frame.hosts });
        },
        "addNetworkHosts",
        ctx.log,
      ),
    ),
    one("answerHandoff", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).answerHandoff({
            ...use.own,
            callId: frame.callId,
            handoffConversationId: frame.handoffConversationId,
            done: frame.done,
          });
        },
        "answerHandoff",
        ctx.log,
      ),
    ),
    // a panel click only: routeUse already refuses an invocation carrying a tool or watcher call
    one("grantLoopbackPort", async (frame, use, scope, signal) => {
      const reply = await answer(
        scope,
        signal,
        () =>
          apiFor(use).grantLoopbackPort({ ...use.own, service: frame.service, port: frame.port }),
        "grantLoopbackPort",
        ctx.log,
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseLoopbackGrantResult(reply.value ?? null) };
    }),
    one("revokeLoopbackPort", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).revokeLoopbackPort({
            ...use.own,
            service: frame.service,
            port: frame.port,
          });
        },
        "revokeLoopbackPort",
        ctx.log,
      ),
    ),
    // Through the invocation's LoopbackListing, bound to the guard's own caller object as the
    // verified exchange of this unary embed route.
    one("loopbackPorts", async (frame, use, scope, signal) =>
      readListing(ctx, scope, signal, frame.service, {
        entry: "http-unary",
        origin: use.route.caller,
        orgId: use.own.orgId,
        accountId: use.own.accountId,
        conversationId: use.own.conversationId,
        embed: {
          contribution: use.caller.contribution,
          viewerRole: use.caller.role,
          viewerExpiresAt: use.caller.exp * 1000,
        },
        source: () => ({
          kind: "embed",
          origin: use.route.caller,
          caller: {
            access: "embed",
            scope: "org",
            orgId: use.caller.orgId,
            accountId: use.caller.accountId,
            role: use.caller.role,
            contribution: use.caller.contribution,
            conversationId: use.caller.conversationId,
            exp: use.caller.exp,
          },
        }),
      }),
    ),
    one("siteGrants", async (frame, use, scope, signal) => {
      const reply = await answer(
        scope,
        signal,
        () => apiFor(use).siteGrants({ ...use.own, service: frame.service }),
        "siteGrants",
        ctx.log,
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseSiteGrantsResult(reply.value ?? null) };
    }),
    one("revokeSiteGrant", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).revokeSiteGrant({
            ...use.own,
            service: frame.service,
            origin: frame.origin,
            action: frame.action,
          });
        },
        "revokeSiteGrant",
        ctx.log,
      ),
    ),
    // A panel request (routes design, "Viewer request"): only with the route's verified viewer,
    // forced ifRunning, the body at most one chunk beside the frame. The backend runs it on the
    // host's own scope for this route, checked against caller.viewer and its deadline.
    one(
      "request",
      async (frame, use, scope, signal, args) => {
        if (use.route.viewer === null) return refuse();
        const inline = args[1];
        if (
          args.length === 2 &&
          (!(inline instanceof Uint8Array) ||
            inline.byteLength === 0 ||
            inline.byteLength > DEVICE_TRANSFER_CHUNK)
        )
          return refuse();
        const body = inline instanceof Uint8Array ? Uint8Array.from(inline) : new Uint8Array(0);
        if (!roomBesides(scope, undefined)) return refuse();
        // the viewer scope form (5.1e PR 3b'): the backend checks it against caller.viewer, as
        // it does in process
        const at: DeviceAccessScope = Object.freeze({ ...use.own });
        const reply = await answer(
          scope,
          signal,
          () =>
            apiFor(use, signal).request(at, {
              service: frame.service,
              body,
              timeoutMs: serviceRequestTimeout(frame.timeoutMs, remainingMs(scope, ctx.log)),
              ifRunning: true,
            }),
          "request",
          ctx.log,
        );
        if (!reply.ok) return reply;
        return bytesReply(scope, reply.value, budget);
      },
      2,
    ),
  ]);
}

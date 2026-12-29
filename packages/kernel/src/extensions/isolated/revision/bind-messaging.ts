import {
  type Channel,
  type ContextProvider,
  type ConversationTarget,
  type ConversationTargetInfo,
  parseConversationTargetResult,
  type UsageCounterProvider,
} from "@capybara-hq/plugin-sdk";
import { channelSchema } from "../../../channels/broker.js";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { linkSignals } from "../../../linked-signal.js";
import { IsolatedGrantUncertain } from "../authorization.js";
import type { ChildCallback } from "../child-protocol.js";
import {
  CHANNEL_TERM_REQUESTS,
  ChannelExchange,
  type ChannelMethod,
  channelCodec,
  channelReply,
} from "../codecs/channel.js";
import { contextCodec, contextReply, contextRequest } from "../codecs/context.js";
import type { TargetDispatch } from "../codecs/conversation-target.js";
import {
  type CounterReportAdapter,
  counterAck,
  counterCodec,
  counterReadReply,
  counterReadRequest,
  counterRequest,
} from "../codecs/counter.js";
import { CODEC_RPC_CEILING_MS, CODEC_SINK_MAX_BYTES } from "../codecs/index.js";
import { configuredReply, projectProviderConfig } from "../codecs/provider-config.js";
import { parseBytes, targetCodec } from "../codecs/target-wire.js";
import {
  type TriggerSourceWithDeadline,
  triggerDeclarations,
  triggerLink,
  triggerLinkRequest,
  triggerSourceCodec,
  triggerVisibilityBatches,
  triggerVisible,
} from "../codecs/trigger-source.js";
import type { IsolationObserver } from "../metrics.js";
import { IsolatedRpcError, MAX_RPC_LEASE_MS } from "../rpc.js";
import { bindLocalReads } from "./bind-local-reads.js";
import {
  GatewaySettleTimeout,
  gatewayBackoff,
  gatewayReopenDelay,
  MAX_FAILED_GATEWAY_RENEWALS,
  MAX_GATEWAY_GRANT_REOPENS,
} from "./gateway.js";
import { type BindDeps, isolatedPoint, type SendFn } from "./types.js";

export function bindTriggerSource(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "trigger-source" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { manifest } = deps;
  const events = triggerDeclarations(descriptor.events, manifest.permissions?.triggers?.emit ?? []);
  const subjectLinkId = descriptor.subjectLinkId;
  const point: TriggerSourceWithDeadline = {
    events: () => structuredClone(events),
    visible: async (meta, deadline = performance.now() + CODEC_RPC_CEILING_MS) => {
      const visible: string[] = [];
      for (const payload of triggerVisibilityBatches(meta)) {
        const answer = await send(descriptor.visibleId, [payload], meta, {
          codecCall: {
            point: triggerSourceCodec.point,
            method: "visible",
            deadline,
            roles: ["api", "worker"],
          },
        });
        visible.push(...triggerVisible(payload.accountIds, answer));
      }
      return visible;
    },
    ...(subjectLinkId && {
      subjectLink: async (meta) =>
        triggerLink(
          manifest.name,
          await send(
            subjectLinkId,
            [triggerLinkRequest(meta)],
            { orgId: meta.orgId, config: undefined },
            {
              codecCall: {
                point: triggerSourceCodec.point,
                method: "subjectLink",
                roles: ["api", "worker"],
              },
            },
          ),
        ),
    }),
  };
  ctx.provide(triggerSourceCodec.point, isolatedPoint(point));
}

export function bindContext(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "context" }>,
  send: SendFn,
): void {
  const point: ContextProvider = {
    provide: async (meta) =>
      contextReply(
        await send(descriptor.id, [contextRequest(meta)], meta, {
          codecCall: {
            point: contextCodec.point,
            method: "provide",
            roles: ["worker"],
          },
        }),
      ),
  };
  ctx.provide(contextCodec.point, isolatedPoint(point));
}

export function bindCounter(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "counter" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { manifest, deploymentSchema } = deps;
  const report: CounterReportAdapter["report"] = async (event, signal, { config }, deadline) => {
    if (!manifest.permissions?.hooks?.includes("usage.report"))
      throw new IsolatedRpcError("refused");
    counterAck(
      await send(
        "counter.report",
        [counterRequest(event)],
        { orgId: event.orgId, signal, config },
        {
          codecCall: {
            point: counterCodec.point,
            method: "report",
            deadline,
            roles: ["worker"],
          },
        },
      ),
    );
  };
  const readUsageCounters: UsageCounterProvider["readUsageCounters"] = async ({
    orgId,
    tz,
    days,
    config,
    signal,
  }) =>
    counterReadReply(
      await send(
        "counter.readUsageCounters",
        [counterReadRequest({ orgId, tz, days })],
        { orgId, config, signal },
        {
          codecCall: {
            point: counterCodec.point,
            method: "readUsageCounters",
            roles: ["api"],
          },
        },
      ),
    );
  const configured = async (config: unknown, _presence?: unknown, orgId?: string) =>
    configuredReply(
      await send(
        "counter.configured",
        [projectProviderConfig(deploymentSchema, config)],
        { orgId, config: {} },
        {
          codecCall: {
            point: counterCodec.point,
            method: "configured",
            roles: ["api", "worker"],
            providerProbe: true,
          },
        },
      ),
    );
  // only the methods the child registered: an absent one stays absent (no report, no read)
  const point: Partial<CounterReportAdapter & UsageCounterProvider> & {
    configured?: typeof configured;
  } = {
    ...(descriptor.configured && { configured }),
    ...(descriptor.reportId && { report }),
    ...(descriptor.readId && { readUsageCounters }),
  };
  ctx.provide(counterCodec.point, isolatedPoint(point));
}

function handleUncertainGrant(
  error: IsolatedGrantUncertain,
  channel: ChannelExchange,
  plugin: string,
  connectionId: string | undefined,
  uncertain: number,
  log: KernelExtensionContext["log"],
  observer: IsolationObserver | undefined,
): { uncertain: number; reopenAfterMs: number } {
  // The grant could not be confirmed, which is not a revocation (#2195). The term
  // has stopped (no traffic on an unverified grant); the next term's admission
  // checks PostgreSQL again before it serves, and refuses a real revocation for
  // good. Repeated inconclusive checks back off, then end the connection.
  const base = channel.eventProgress === "accepted" ? 0 : uncertain;
  const fields = {
    plugin,
    connectionId,
    reason: error.reason,
    phase: error.phase,
    attempt: base + 1,
  };
  const next = base + 1;
  if (next > MAX_GATEWAY_GRANT_REOPENS) {
    log.warn("Isolated gateway connection closed: grant still unconfirmed", fields);
    observer?.gatewayGrantClosed();
    throw error;
  }
  const reopenAfterMs = gatewayReopenDelay(next);
  log.warn("Isolated gateway connection fenced: reopening after a grant check", {
    ...fields,
    delayMs: Math.round(reopenAfterMs),
  });
  return { uncertain: next, reopenAfterMs };
}

function isRenewableGatewayEnd(error: unknown, termSignal: AbortSignal, renew: Error): boolean {
  if (error instanceof GatewaySettleTimeout || !termSignal.aborted) return false;
  return termSignal.reason === renew || termSignal.reason?.name === "TimeoutError";
}

async function runChannelConnectLoop(
  args: Parameters<Channel["connect"]>[0],
  invoke: <T>(
    method: ChannelMethod,
    callArgs: ConstructorParameters<typeof ChannelExchange>[1],
    channel?: ChannelExchange,
  ) => Promise<T>,
  plugin: string,
  log: KernelExtensionContext["log"],
  observer: IsolationObserver | undefined,
): Promise<void> {
  let failedRenewals = 0;
  // Consecutive grant fences that were not revocations, since the last served event or
  // scheduled rotation. An idle connection can carry a count across hours: harmless, as
  // the give-up hands the connection to the supervisor, which connects it again.
  let uncertain = 0;
  let reopenAfterMs = 0;
  // Stay under the same supervisor lease. Await lane cleanup before opening another term.
  while (!args.signal.aborted) {
    if (reopenAfterMs > 0 && !(await gatewayBackoff(reopenAfterMs, args.signal))) return;
    reopenAfterMs = 0;
    const term = linkSignals([args.signal]);
    term.deadline(MAX_RPC_LEASE_MS - 60000);
    const renew = new Error("Renew channel term");
    const call = { ...args, signal: term.signal };
    const channel = new ChannelExchange("connect", call, () => term.abort(renew));
    try {
      await invoke<void>("connect", call, channel);
      throw new IsolatedRpcError("closed");
    } catch (error) {
      if (args.signal.aborted) return;
      if (error instanceof IsolatedGrantUncertain) {
        const next = handleUncertainGrant(
          error,
          channel,
          plugin,
          args.connectionId,
          uncertain,
          log,
          observer,
        );
        uncertain = next.uncertain;
        reopenAfterMs = next.reopenAfterMs;
        continue;
      }
      if (!isRenewableGatewayEnd(error, term.signal, renew)) throw error;
      // A scheduled rotation ran its whole term on a confirmed grant.
      if (term.signal.reason?.name === "TimeoutError") uncertain = 0;
      // Empty scheduled rotations neither consume nor reset the failure budget.
      if (channel.eventProgress === "accepted") failedRenewals = 0;
      if (channel.eventProgress === "failed" && ++failedRenewals > MAX_FAILED_GATEWAY_RENEWALS)
        throw new IsolatedRpcError("closed");
    } finally {
      term.abort();
    }
  }
}

export function bindChannel(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "channel" }>,
  send: SendFn,
  observer: IsolationObserver | undefined,
  deps: BindDeps,
): void {
  const { manifest } = deps;
  const credentials = manifest.permissions?.channelCredentials ?? [];
  const invoke = <T>(
    method: ChannelMethod,
    args: ConstructorParameters<typeof ChannelExchange>[1],
    channel = new ChannelExchange(method, args),
  ) => {
    if (credentials.length && !args.broker) throw new IsolatedRpcError("refused");
    return send<T>(
      `channel.${method}`,
      (codec) => [channel.request(codec)],
      { signal: args.signal },
      {
        orgIngress: true,
        exchange: { channel },
        codecCall: {
          point: channelCodec.point,
          method,
          roles:
            method === "connect" || method === "webhook"
              ? ["gateway"]
              : ["worker", "api", "gateway"],
          netFetchLimit: method === "connect" ? CHANNEL_TERM_REQUESTS : 64,
          ...(method === "webhook" && { sinkBytes: 8 * 1024 * 1024 }),
        },
        finish: (value, codec) => channelReply(method, value, codec) as T,
      },
    );
  };
  const point: Channel = {
    connectionSchema: channelSchema(descriptor.schema, credentials),
    features: descriptor.features,
    verify: (args) => invoke("verify", args),
    connect: (args) => runChannelConnectLoop(args, invoke, manifest.name, ctx.log, observer),
    send: (args) => invoke("send", args),
    update: (args) => invoke("update", args),
    ...(descriptor.webhook && { webhook: { handle: (args) => invoke("webhook", args) } }),
    ...(descriptor.sendFile && { sendFile: (args) => invoke("sendFile", args) }),
  };
  ctx.provide(channelCodec.point, isolatedPoint(point));
}

export function bindConversationTarget(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "conversation-target" }>,
  send: SendFn,
  extension: string,
): void {
  const invoke = (target: TargetDispatch) => {
    const { method, args } = target;
    const list = method === "targets";
    return send<unknown>(
      `conversation-target.${method}`,
      () => [],
      { orgId: args.orgId, config: args.config, signal: args.signal },
      {
        codecCall: {
          point: targetCodec.point,
          method,
          target,
          roles: list ? ["api"] : ["worker"],
          admission: {
            accountId: args.accountId,
            ...(target.method !== "targets" && { conversationId: target.args.conversationId }),
          },
          ...(list && { sinkBytes: CODEC_SINK_MAX_BYTES }),
        },
        finish: (value, codec) => {
          if (!list) {
            if (value !== null && (method === "send" || method === "answer"))
              return parseConversationTargetResult(value);
            if (value !== null) throw new IsolatedRpcError("invalid");
            return;
          }
          const bytes = codec.sink?.take();
          if (!bytes || bytes.length !== value || codec.sink?.overloaded)
            throw new IsolatedRpcError("invalid");
          const result = parseBytes(bytes);
          if (!Array.isArray(result)) throw new IsolatedRpcError("invalid");
          return result;
        },
      },
    );
  };
  const point: ConversationTarget = {
    ...bindLocalReads(descriptor, send, extension),
    targets: (args) => invoke({ method: "targets", args }) as Promise<ConversationTargetInfo[]>,
    start: async (args) => {
      await invoke({ method: "start", args });
    },
    send: async (args) => {
      await invoke({ method: "send", args });
    },
    answer: async (args) => {
      await invoke({ method: "answer", args });
    },
    stop: async (args) => {
      await invoke({ method: "stop", args });
    },
    deleted: async (args) => {
      await invoke({ method: "deleted", args });
    },
  };
  ctx.provide(targetCodec.point, isolatedPoint(point));
}

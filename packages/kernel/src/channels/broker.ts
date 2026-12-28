import { randomUUID } from "node:crypto";
import {
  type Channel,
  type ChannelWebhookRequest,
  configJsonSchema,
  type SetupCheckArgs,
} from "@capybara-hq/plugin-sdk";
import { channelAuthority } from "./broker/authority.js";
import {
  channelSchema,
  deny,
  type Host,
  type Operation,
  type RecordEvent,
  sanitized,
  slackDestination,
} from "./broker/shared.js";
import { authenticate } from "./broker/webhook-auth.js";

export { authenticate, channelAuthority, channelSchema, sanitized, slackDestination };

// The SDK omits the connection ID on outbound calls. Bind the parsed runtime object only,
// without serializing the binding into plugin config or saving it with a draft.
const runtimeId = Symbol("channel connection");
const eventStatus = Symbol("kernel channel event status");

export function bindChannelConfig(config: object, id: string, record?: RecordEvent) {
  Object.defineProperty(config, runtimeId, { value: id });
  if (record) Object.defineProperty(config, eventStatus, { value: record });
}

/** Wrap before the registration gate. The isolated adapter receives only the projection and closures. */
export function brokeredChannel(provider: Channel, host: Host): Channel {
  const connectionSchema = channelSchema(
    configJsonSchema(provider.connectionSchema),
    host.declarations,
  );
  async function invoke<T>(
    operation: Operation,
    args: { config: unknown; signal: AbortSignal },
    run: (a: ReturnType<typeof channelAuthority>) => Promise<T>,
  ) {
    const config = connectionSchema.parse(args.config);
    const org = host.org();
    const connection = (args.config as { [runtimeId]?: string })?.[runtimeId];
    // Only pre-save verification may lack a runtime binding. Reject a cloned
    // config or a connection ID inconsistent with the host's runtime object.
    if (
      (!connection && operation !== "channel.verify") ||
      ("connectionId" in args && args.connectionId !== connection)
    )
      return deny();
    const authority = channelAuthority({
      ...host,
      org,
      deployment: host.deployment(),
      config,
      signal: args.signal,
      operation,
      version: host.version([org, connection ?? randomUUID(), config]),
    });
    try {
      return await run(authority);
    } finally {
      authority.close();
    }
  }
  const project = <T extends { config: unknown }>(
    args: T,
    a: ReturnType<typeof channelAuthority>,
  ) => ({ ...args, config: a.projection, broker: a.broker });
  const file = provider.sendFile?.bind(provider),
    hook = provider.webhook;
  return {
    connectionSchema,
    features: provider.features,
    verify: (args) => invoke("channel.verify", args, (a) => provider.verify(project(args, a))),
    connect: (args) =>
      invoke("channel.connect", args, async (a) => {
        if (!host.declarations.some((d) => d.scheme === "lark-socket"))
          return provider.connect(project(args, a));
        if (!hook) return deny();
        const { config, signal, connectionId, onEvent } = args;
        // Verify the bot and sign-in tenant again on each gateway takeover.
        await provider.verify(project({ config, signal }, a));
        const record = (config as { [eventStatus]?: RecordEvent })[eventStatus];
        return a.longConnection(async (body, live) => {
          const request: ChannelWebhookRequest = {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            receivedAt: Date.now(),
          };
          const result = await invoke("channel.webhook", { ...args, signal: live }, (authority) =>
            hook.handle(project({ config, connectionId, signal: live, request }, authority)),
          );
          if (result.kind !== "events") return deny();
          for (const event of result.events) {
            live.throwIfAborted();
            await onEvent(event);
          }
          live.throwIfAborted();
          if (result.events.length) await record?.();
        }, record);
      }),
    send: (args) => invoke("channel.send", args, (a) => provider.send(project(args, a))),
    update: (args) => invoke("channel.update", args, (a) => provider.update(project(args, a))),
    ...(file && {
      sendFile: (args) => invoke("channel.sendFile", args, (a) => file(project(args, a))),
    }),
    ...(hook && {
      webhook: {
        handle: (args) =>
          invoke("channel.webhook", args, async (a) => {
            const request = await a.webhook(args.request);
            if ("kind" in request) return request;
            return hook.handle({ ...project(args, a), request });
          }),
      },
    }),
  };
}

export async function brokeredChannelCheck(
  host: Host,
  id: string,
  args: SetupCheckArgs,
  run: (args: SetupCheckArgs) => Promise<unknown>,
) {
  const target = args.target;
  if (target.kind !== "channel-connection" || !args.orgId) return deny();
  const operation = host.declarations.find((d) => d.operation === `channel.setup.${id}`)?.operation;
  if (!operation) return deny();
  const authority = channelAuthority({
    ...host,
    version: host.version([args.orgId, target.connectionId, target.config]),
    deployment: host.deployment(),
    config: target.config,
    signal: args.signal,
    org: args.orgId,
    operation,
  });
  try {
    return await run({
      ...args,
      config: {},
      target: {
        kind: "channel-connection",
        connectionId: target.connectionId,
        config: authority.projection,
        credentialPresent: authority.broker.credentialPresent,
        probe: authority.probe,
      },
    });
  } finally {
    authority.close();
  }
}

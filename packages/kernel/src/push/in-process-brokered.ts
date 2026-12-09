import { randomUUID } from "node:crypto";
import type { BrokeredPushProvider, PushResult } from "@capybara-hq/plugin-sdk";
import type { core } from "zod";
import { CodecInvocation } from "../extensions/isolated/codecs/index.js";
import {
  pushApps,
  pushAppsRequest,
  pushChildAppsRequest,
  pushChildRequest,
  pushDeliveryRequest,
  pushProviderCodec,
  pushReply,
} from "../extensions/isolated/codecs/push-provider.js";
import { type PushBroker, PushDeliveryBinding } from "../extensions/isolated/push-broker.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
import { BROKERED_PUSH_SEND, type KernelPushProvider } from "./isolated-delivery.js";

/** What crosses to the plugin and back: a JSON copy, as over an isolated revision's RPC. */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The push provider the kernel serves for an in-process revision that declares a brokered
 * implementation and `permissions.pushDelivery`: the shape an isolated revision gets. `apps()`
 * asks `brokered.apps` with the public config only, `send` is refused, and delivery goes through
 * {@link BROKERED_PUSH_SEND}: the plugin builds the uncredentialed template and classifies the
 * response, while the kernel's {@link PushBroker} holds the device token and the credential and
 * applies the reviewed endpoint, the grant, the egress policy and the single-use handle.
 *
 * The plugin's template and classify never receive the token or the credential. That is a
 * guarantee of the API only: code in the kernel's process can read its memory. Isolation still
 * comes from the isolated tier; this lets one brokered implementation serve both modes.
 */
export function inProcessBrokeredPush(o: {
  revision: string;
  schema: core.$ZodType;
  config(): unknown;
  broker: PushBroker;
  /** The provider's brokered implementation, behind its provides gate. */
  brokered: BrokeredPushProvider;
}): KernelPushProvider {
  const appsRequest = () => copy(pushAppsRequest(o.schema, o.config()));
  return {
    apps: async () => pushApps(copy(await o.brokered.apps(pushChildAppsRequest(appsRequest())))),
    send: async () => {
      throw new IsolatedRpcError("refused");
    },
    async [BROKERED_PUSH_SEND]({ registration, openToken, message, signal }) {
      const binding = new PushDeliveryBinding(openToken);
      const { maxTimeoutMs } = pushProviderCodec.methods.send;
      // one deployment worker invocation with one handle, as the isolated send's codec call
      const codec = new CodecInvocation<unknown, unknown>(
        {
          invocation: randomUUID(),
          lane: "in-process",
          mode: "deployment",
          orgId: undefined,
          role: "worker",
          revision: o.revision,
        },
        {
          maxTimeoutMs,
          parentDeadline: performance.now() + maxTimeoutMs,
          maxReferences: 1,
          signal,
        },
      );
      try {
        const results = await codec.run(async (live) => {
          const request = pushChildRequest(
            copy(pushDeliveryRequest(codec, binding, registration, message, appsRequest())),
          );
          const template = copy(await o.brokered.template({ ...request, signal: live }));
          const response = await o.broker.deliver(
            codec,
            codec.laneScope(),
            request.registration.handle,
            template,
            live,
          );
          const classified = await o.brokered.classify({
            registration: request.registration,
            response: copy(response),
            signal: live,
          });
          return pushReply(registration, copy([classified]));
        });
        // the grant still serves the delivery the classification is about
        if (!binding.confirmResponse) throw new IsolatedRpcError("refused");
        await binding.confirmResponse();
        codec.complete();
        // the provider read the response as a refused credential: derive a new one next time
        if (results.some((r: PushResult) => r.status === "failed" && r.kind === "auth")) {
          binding.credentialRejected?.();
        }
        return results;
      } finally {
        codec.close();
      }
    },
  };
}

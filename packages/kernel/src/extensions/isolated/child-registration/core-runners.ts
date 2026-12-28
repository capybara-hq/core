import { type SetupCheckArgs, validateToolSpec } from "@capybara-hq/plugin-sdk";
import { deepFreeze } from "../../deep-freeze.js";
import { bodyPuller, childRouteSocket, responseWriter } from "../child-http.js";
import { ISOLATED_STREAM_CHUNK } from "../child-protocol.js";
import type { InvokeBroker } from "../child-streams.js";
import { policyVerdict, readPolicy } from "../codecs/hooks.js";
import { decodeHttpRequest, encodeHttpResponse } from "../codecs/http.js";
import { type Handler, type RegistrationSink, type Runners, withCall } from "./types.js";

async function dispatchRoute(
  broker: InvokeBroker | undefined,
  bound: unknown,
  socketHandler: unknown,
  value: unknown,
  caller: unknown,
  signal: AbortSignal,
  config: unknown,
): Promise<unknown> {
  if (!broker) throw new Error("The isolated route has no kernel exchange");
  const { frame, req, input } = await decodeHttpRequest(value, signal, bodyPuller(broker));
  if (typeof caller !== "object" || caller === null || Array.isArray(caller))
    throw new Error("The isolated route caller is invalid");
  // the effective config of an org caller arrives with the call, as in-process
  const verified = ("orgId" in caller ? { ...caller, config } : caller) as never;
  if (frame.mode === "socket") {
    if (typeof socketHandler !== "function")
      throw new Error("The isolated route is not a websocket route");
    const { socket, closed } = childRouteSocket(broker);
    await socketHandler(socket, req, verified, input);
    // the invocation lives as long as the socket
    await closed;
    return { written: true };
  }
  if (typeof bound !== "function") throw new Error("The isolated route is a websocket route");
  return encodeHttpResponse(
    await bound(req, verified, input),
    frame.mode,
    responseWriter(broker),
    ISOLATED_STREAM_CHUNK,
    signal,
  );
}

export function httpRunner(sink: RegistrationSink): Runners["http"] {
  return {
    registerRouter: (handlers) => {
      if (typeof handlers !== "object" || handlers === null)
        throw new Error("The isolated route registration is invalid");
      const broker = sink.invocationBroker;
      for (const [route, bound] of Object.entries(handlers)) {
        const socketHandler =
          typeof bound === "object" && bound !== null && "websocket" in bound
            ? bound.websocket
            : undefined;
        if (
          (typeof bound !== "function" && typeof socketHandler !== "function") ||
          route.length > 300
        )
          throw new Error("The isolated route registration is invalid");
        // The kernel binds the route by its declared key; the id only names the callback.
        const id = `http:${sink.nextOrdinal()}`;
        sink.add({ kind: "http.route", id, route }, [
          [
            id,
            ([value, caller], signal, config) =>
              dispatchRoute(broker, bound, socketHandler, value, caller, signal, config),
          ],
        ]);
      }
    },
  };
}

export function toolsRunner(sink: RegistrationSink): Runners["tools"] {
  return {
    register: (spec, handler, opts) => {
      if (validateToolSpec(spec).length > 0 || typeof handler !== "function")
        throw new Error("The isolated tool declaration is invalid");
      const id = `tool:${spec.name}`;
      const watchers: [string, Handler][] = [];
      const watcher = opts?.watch;
      const watchId = watcher === undefined ? undefined : `watch:${spec.name}`;
      if (watcher && watchId) {
        watchers.push([watchId, ([arg], signal, config) => watcher(withCall(arg, signal, config))]);
      }
      sink.add({ kind: "tool", id, spec, ...(watchId && { watchId }) }, [
        [id, ([input, call], signal, config) => handler(input, withCall(call, signal, config))],
        ...watchers,
      ]);
    },
  };
}

export function setupRunner(sink: RegistrationSink): Runners["setup"] {
  return {
    check: (target, def) => {
      const id = `setup.check:${target}`;
      sink.add({ kind: "setup.check", id, target, place: def.place }, [
        [
          id,
          ([arg], signal, config) => {
            const call = withCall<SetupCheckArgs>(arg, signal, config);
            const broker = sink.invocationBroker;
            if (call.target.kind === "extension-deployment" && call.arkDiscovery && broker) {
              return def.run({
                ...call,
                target: { ...call.target, config },
                arkDiscovery: {
                  present: call.arkDiscovery.present,
                  listEndpoints: (page) => broker("ark", "listEndpoints", [page], signal),
                },
              });
            }
            if (
              call.target.kind === "channel-connection" &&
              call.target.credentialPresent &&
              broker
            ) {
              return def.run({
                ...call,
                target: {
                  ...call.target,
                  probe: (probeSignal) => broker("channel", "probe", [], probeSignal),
                },
              });
            }
            return def.run(
              call.target?.kind === "extension-deployment"
                ? { ...call, target: { ...call.target, config } }
                : call,
            );
          },
        ],
      ]);
    },
  };
}

export function hooksRunner(sink: RegistrationSink): Runners["hooks"] {
  return {
    on: (mount, handler, options) => {
      if (typeof handler !== "function") throw new Error("Invalid hook handler");
      if (options?.mode === "policy") {
        const id = `hook.policy:${mount}:${sink.nextOrdinal()}`;
        sink.add({ kind: "hook.policy", id, mount }, [
          [
            id,
            async ([payload], signal, config) => {
              const broker = sink.invocationBroker;
              const event = await readPolicy(payload, (handle) => {
                if (!broker) throw new Error("Policy input unavailable");
                return broker("policy", "read", [handle], signal);
              });
              signal.throwIfAborted();
              return policyVerdict(
                await handler(deepFreeze(event) as Parameters<typeof handler>[0], signal, {
                  config,
                }),
              );
            },
          ],
        ]);
        return;
      }
      if (options?.mode !== "observe") throw new Error("Invalid hook mode");
      const id = `hook.observe:${mount}:${sink.nextOrdinal()}`;
      sink.add({ kind: "hook.observe", id, mount, options }, [
        [
          id,
          async ([payload], signal, config) => {
            await handler(payload as Parameters<typeof handler>[0], signal, { config });
          },
        ],
      ]);
    },
  };
}

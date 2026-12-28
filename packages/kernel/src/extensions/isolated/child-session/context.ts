import type {
  DurableEffectOptions,
  ExtensionContext,
  ExtensionOutbox,
  InboxCtx,
  TriggersCtx,
} from "@capybara-hq/plugin-sdk";
import type { ExtensionEffect } from "../../../ctx/durable-effects.service.js";
import { childDeviceAccess } from "../child-device-access.js";
import { childNet, childStorage } from "../child-streams.js";
import { targetCodec } from "../codecs/target-wire.js";
import { fetchModelResult, stageEffect } from "./db-and-model.js";
import {
  type ChildSessionState,
  cleanCause,
  currentInvocation,
  UnavailableContextGroup,
  unsupported,
} from "./types.js";

/**
 * An org UI action's or query's args with a fresh person handle in place of the kernel's
 * placeholder (5.1e PR 4p): bound to this invocation only, so a handle kept from an earlier one
 * maps to nothing. The host holds the person itself.
 */
function withUiPerson(session: ChildSessionState, arg: unknown): unknown {
  if (arg === null || typeof arg !== "object" || !("person" in arg)) return arg;
  const state = session.scope.getStore();
  if (!state?.active) return arg;
  const person = Object.freeze({ kind: "device-person" as const });
  state.uiPerson = person;
  return { ...arg, person };
}

export function buildChildContext(session: ChildSessionState): ExtensionContext {
  const { scope, lifecycle, ledger, target, requestBus, broker } = session;
  const capability = ledger.runners();
  const invocation = () => currentInvocation(scope);
  const stage = (effect: ExtensionEffect, options: DurableEffectOptions) =>
    stageEffect(
      scope,
      session.mode,
      session.manifest,
      session.transactions,
      broker,
      effect,
      options,
    );
  const noGroup = (group: "dialIn" | "devices") => {
    throw new UnavailableContextGroup(group);
  };
  const logFor =
    (level: "info" | "warn" | "error") => (message: string, fields?: Record<string, unknown>) => {
      if (!scope.getStore()?.active) return;
      void broker("log", level, [message, fields]).catch(() => {});
    };

  return {
    ...capability,
    ...(session.registration && { provide: session.registration.provide }),
    get config() {
      const state = scope.getStore();
      return state ? state.config : {};
    },
    get signal() {
      return scope.getStore()?.signal ?? lifecycle.signal;
    },
    // Captured in setup like the in-process handle; resolved on each use inside a call.
    db: session.deferredDb,
    get dialIn() {
      return noGroup("dialIn");
    },
    get devices() {
      return noGroup("devices");
    },
    deviceAccess: childDeviceAccess(
      broker,
      () => {
        const state = scope.getStore();
        return state?.active ? state : undefined;
      },
      (service, handler) => {
        // only a conversation target provider's events cross (the host refuses the others)
        if (!session.manifest?.provides?.includes(targetCodec.point)) return false;
        ledger.serviceEvent(service, handler);
        return true;
      },
    ),
    secrets: {
      configReference: (id) => broker("secrets", "configReference", [id]),
      reference: (name, use) => broker("secrets", "reference", [name, use]),
      get: (orgId, name) => broker("secrets", "get", [orgId, name]),
      set: (orgId, name, value) => broker("secrets", "set", [orgId, name, value]),
    },
    log: { info: logFor("info"), warn: logFor("warn"), error: logFor("error") },
    kv: {
      get: (key) => broker("kv", "get", [key]),
      set: (key, value, opts) => broker("kv", "set", [key, value, opts]),
      del: (key) => broker("kv", "del", [key]),
      incr: (key, opts) => broker("kv", "incr", [key, opts]),
    },
    lock: {
      async acquire(key, opts) {
        const handle = await broker<string | null>("lock", "acquire", [key, opts]);
        return handle === null
          ? null
          : {
              renew: () => broker("lock", "renew", [handle]),
              release: () => broker("lock", "release", [handle]),
            };
      },
    },
    bus: {
      publish: (topic, data) => broker("bus", "publish", [topic, data]),
      async subscribe(topic, handler) {
        const state = scope.getStore();
        // Inside a call: a request subscription, bound to that call (it ends with it) and
        // delivered to this lane only. In setup: a setup subscription the kernel binds.
        if (state?.active) {
          state.signal.throwIfAborted();
          if (session.mode !== "org")
            throw new Error(
              "ctx.bus.subscribe inside a call needs an organization: isolated bus events are per organization, and this call has none",
            );
          return requestBus.subscribe(state, topic, handler as (data: unknown) => unknown);
        }
        const id = ledger.bus(topic, handler);
        return async () => ledger.unsubscribe(id);
      },
    },
    queue: {
      define: (name, handler, opts) =>
        ledger.queue(
          name,
          (data) => handler(data as Parameters<typeof handler>[0]),
          opts?.concurrency,
        ),
      add: (name, data, opts) => broker("queue", "add", [name, data, opts]),
    },
    models: {
      embed: ({ signal, ...req }) => fetchModelResult(broker, "embed", req, signal),
      generateImage: ({ signal, ...req }) => fetchModelResult(broker, "generateImage", req, signal),
      describe: (req) => broker("models", "describe", [req]),
    },
    net: childNet(
      broker,
      () => invocation().signal,
      () => session.mode === "setupCheck",
      () => invocation().modelUpload === true,
    ),
    storage: childStorage(broker, () => invocation().signal, unsupported),
    outbox: {
      add: (async (effect, opts) =>
        opts?.tx
          ? stage(effect, opts)
          : broker("outbox", "add", [effect, opts])) as ExtensionOutbox["add"],
    },
    triggers: {
      causeOf: () => broker("triggers", "causeOf", []),
      emit: (async (event, opts) => {
        const data = cleanCause(event);
        return opts?.tx
          ? stage({ kind: "trigger", data }, opts)
          : broker("triggers", "emit", [data, opts]);
      }) as TriggersCtx["emit"],
    },
    inbox: {
      post: (async (data, opts) =>
        opts?.tx
          ? stage({ kind: "inbox.post", data }, opts)
          : broker("inbox", "post", [data, opts])) as InboxCtx["post"],
      resolve: (args) => broker("inbox", "resolve", [args]),
    },
    ui: {
      view: (targetName, render) =>
        ledger.ui("view", targetName, (arg) => render(arg as Parameters<typeof render>[0])),
      action: (targetName, action) =>
        ledger.ui("action", targetName, (arg) =>
          action(withUiPerson(session, arg) as Parameters<typeof action>[0]),
        ),
      query: (targetName, query) =>
        ledger.ui("query", targetName, (arg) =>
          query(withUiPerson(session, arg) as Parameters<typeof query>[0]),
        ),
      invalidate: (targetName) => broker("ui", "invalidate", [targetName]),
      verifyEmbedToken: unsupported,
    },
    agents: { usableBy: (args) => broker("agents", "usableBy", [args]) },
    conversations: {
      bySubject: (args) => broker("conversations", "bySubject", [args]),
      appendExternal: (args) => target.write(invocation().signal, "appendExternal", args),
      setExternalState: (args) => target.write(invocation().signal, "setExternalState", args),
      streamExternalText: (args) => target.write(invocation().signal, "streamExternalText", args),
    },
    people: {
      get: (args) => broker("people", "get", [args]),
      search: (args) => broker("people", "search", [args]),
    },
  };
}

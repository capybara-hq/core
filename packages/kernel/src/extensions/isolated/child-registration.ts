import {
  type BrokeredPushProvider,
  type ContextProvider,
  type ExtensionContext,
  type SetupCheckArgs,
  TRIGGER_SOURCE_EXTENSION_POINT,
  type TriggerSource,
  type UsageCounterReporter,
  validateToolSpec,
} from "@capybara-hq/plugin-sdk";
import { type ChildCallback, ISOLATED_MAX_CALLBACKS } from "./child-protocol.js";

import { contextReply, contextRequest } from "./codecs/context.js";
import { counterRequest } from "./codecs/counter.js";
import { pushApps, pushChildAppsRequest, pushChildRequest } from "./codecs/push-provider.js";
import { triggerLinkRequest, triggerVisibilityRequest } from "./codecs/trigger-source.js";

type Handler = (
  args: unknown[],
  signal: AbortSignal,
  config: unknown,
) => unknown | Promise<unknown>;

type Runners = Pick<ExtensionContext, "hooks" | "provide" | "setup" | "tools">;

/** Functions stay in the child. The kernel receives only validated registration data and IDs. */
export class ChildRegistrationLedger {
  private readonly callbacks: ChildCallback[] = [];
  private readonly handlers = new Map<string, Handler>();
  private sealed = false;
  private nextOrdinal = 0;

  get declarations(): ChildCallback[] {
    return structuredClone(this.callbacks);
  }

  seal() {
    this.sealed = true;
  }

  handler(id: string): Handler {
    const handler = this.handlers.get(id);
    if (!handler) throw new Error("The isolated callback is unavailable");
    return handler;
  }

  private add(descriptor: ChildCallback, handlers: [string, Handler][]) {
    if (this.sealed) throw new Error("Isolated callbacks must be registered during setup");
    if (this.handlers.size + handlers.length > ISOLATED_MAX_CALLBACKS)
      throw new Error("The extension exceeded the callback limit");
    for (const [id] of handlers) {
      if (id.length > 256 || this.handlers.has(id))
        throw new Error("The isolated callback ID is invalid or already registered");
    }
    this.callbacks.push(structuredClone(descriptor));
    for (const [id, handler] of handlers) this.handlers.set(id, handler);
  }

  private static withCall<T>(value: unknown, signal: AbortSignal, config: unknown): T {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("The isolated call context is invalid");
    return { ...value, config, signal } as T;
  }

  runners(): Runners {
    return {
      tools: {
        register: (spec, handler, opts) => {
          if (validateToolSpec(spec).length > 0 || typeof handler !== "function")
            throw new Error("The isolated tool declaration is invalid");
          const id = `tool:${spec.name}`;
          const watchers: [string, Handler][] = [];
          const watcher = opts?.watch;
          const watchId = watcher === undefined ? undefined : `watch:${spec.name}`;
          if (watcher && watchId) {
            watchers.push([
              watchId,
              ([arg], signal, config) =>
                watcher(ChildRegistrationLedger.withCall(arg, signal, config)),
            ]);
          }
          this.add({ kind: "tool", id, spec, ...(watchId && { watchId }) }, [
            [
              id,
              ([input, call], signal, config) =>
                handler(input, ChildRegistrationLedger.withCall(call, signal, config)),
            ],
            ...watchers,
          ]);
        },
      },
      setup: {
        check: (target, def) => {
          const id = `setup.check:${target}`;
          this.add({ kind: "setup.check", id, target, place: def.place }, [
            [
              id,
              ([arg], signal, config) => {
                const call = ChildRegistrationLedger.withCall<SetupCheckArgs>(arg, signal, config);
                return def.run(
                  call.target?.kind === "extension-deployment"
                    ? { ...call, target: { ...call.target, config } }
                    : call,
                );
              },
            ],
          ]);
        },
      },
      hooks: {
        on: (mount, handler, options) => {
          if (options?.mode !== "observe")
            throw new Error("Policy hooks require a trusted extension");
          const id = `hook.observe:${mount}:${this.nextOrdinal++}`;
          this.add({ kind: "hook.observe", id, mount, options }, [
            [
              id,
              async ([payload], signal, config) => {
                await handler(payload as Parameters<typeof handler>[0], signal, { config });
              },
            ],
          ]);
        },
      },
      provide: (point, impl) => {
        if (point === "context@1") {
          const provider = impl as ContextProvider;
          if (typeof provider?.provide !== "function") throw new Error("Invalid context provider");
          this.add({ kind: "context", id: "context.provide" }, [
            [
              "context.provide",
              async ([value], signal, config) =>
                contextReply(await provider.provide({ ...contextRequest(value), config, signal })),
            ],
          ]);
          return;
        }
        if (point === "counter@1") {
          const provider = impl as UsageCounterReporter;
          if (typeof provider?.report !== "function") throw new Error("Invalid usage reporter");
          this.add({ kind: "counter", id: "counter.report" }, [
            [
              "counter.report",
              async ([value], signal, config) => {
                await provider.report(counterRequest(value), signal, { config });
                return null;
              },
            ],
          ]);
          return;
        }
        if (point === "push-provider@1") {
          const provider = impl as BrokeredPushProvider;
          if (typeof provider?.apps !== "function" || typeof provider?.send !== "function") {
            throw new Error("Invalid brokered push provider");
          }
          this.add(
            {
              kind: "push-provider",
              id: "push-provider",
              appsId: "push-provider.apps",
              sendId: "push-provider.send",
            },
            [
              [
                "push-provider.apps",
                async ([value]) => pushApps(await provider.apps(pushChildAppsRequest(value))),
              ],
              [
                "push-provider.send",
                ([value], signal) => provider.send({ ...pushChildRequest(value), signal }),
              ],
            ],
          );
          return;
        }
        if (point !== TRIGGER_SOURCE_EXTENSION_POINT)
          throw new Error("This extension point requires a trusted extension");
        const source = impl as TriggerSource;
        if (typeof source?.events !== "function" || typeof source?.visible !== "function")
          throw new Error("The isolated trigger source declaration is invalid");
        const visibility = "trigger-source.visible" as const;
        const subjectLink = "trigger-source.subjectLink" as const;
        const handlers: [string, Handler][] = [
          [
            visibility,
            ([arg], signal, config) => {
              const { orgId, accountIds, subject } = triggerVisibilityRequest(arg);
              return source.visible({
                orgId,
                accountIds,
                subject: subject as Parameters<TriggerSource["visible"]>[0]["subject"],
                config,
                signal,
              });
            },
          ],
        ];
        if (typeof source.subjectLink === "function") {
          const link = source.subjectLink.bind(source);
          handlers.push([
            subjectLink,
            ([arg]) =>
              link(
                triggerLinkRequest(arg) as Parameters<NonNullable<TriggerSource["subjectLink"]>>[0],
              ),
          ]);
        }
        this.add(
          {
            kind: "trigger-source",
            id: "trigger-source",
            events: source.events(),
            visibleId: visibility,
            ...(handlers.length > 1 && { subjectLinkId: subjectLink }),
          },
          handlers,
        );
      },
    };
  }

  ui<K extends "view" | "action" | "query">(
    key: K,
    target: string,
    handler: (arg: unknown) => unknown,
  ) {
    const kind = `ui.${key}` as const;
    const id = `${kind}:${target}`;
    this.add({ kind, id, target }, [
      [
        id,
        ([arg], signal, config) => handler(ChildRegistrationLedger.withCall(arg, signal, config)),
      ],
    ]);
  }

  queue(name: string, handler: (data: unknown) => Promise<void>, concurrency?: number) {
    const id = `queue:${name}`;
    this.add({ kind: "queue", id, name, ...(concurrency !== undefined && { concurrency }) }, [
      [id, ([data]) => handler(data)],
    ]);
  }

  bus(topic: string, handler: (data: unknown) => void): string {
    const id = `bus:${topic}:${this.nextOrdinal++}`;
    this.add({ kind: "bus", id, topic }, [[id, ([data]) => handler(data)]]);
    return id;
  }

  unsubscribe(id: string): void {
    if (this.sealed) {
      this.handlers.set(id, async () => undefined);
      return;
    }
    this.handlers.delete(id);
    const at = this.callbacks.findIndex((callback) => callback.id === id);
    if (at >= 0) this.callbacks.splice(at, 1);
  }
}

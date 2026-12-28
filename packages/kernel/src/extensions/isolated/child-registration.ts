import type {
  DeviceAccessCtx,
  PushDeliveryResponse,
  PushDeliveryTemplate,
} from "@capybara-hq/plugin-sdk";
import type { ChildConnectorSessions } from "./child-connector.js";
import { type ChildCallback, ISOLATED_MAX_CALLBACKS } from "./child-protocol.js";
import { provideRunner } from "./child-registration/capability-providers.js";
import {
  hooksRunner,
  httpRunner,
  setupRunner,
  toolsRunner,
} from "./child-registration/core-runners.js";
import {
  type Handler,
  IsolatedContractRefusal,
  type RegistrationSink,
  type Runners,
  withCall,
} from "./child-registration/types.js";
import type { InvokeBroker } from "./child-streams.js";
import type { ChildTarget } from "./codecs/target-wire.js";

export { IsolatedContractRefusal };

/** Functions stay in the child. The kernel receives only validated registration data and IDs. */
export class ChildRegistrationLedger {
  private readonly callbacks: ChildCallback[] = [];
  private readonly handlers = new Map<string, Handler>();
  private sealed = false;
  private nextOrdinal = 0;

  constructor(
    private readonly readPreview?: (handle: string, size: number) => Promise<Uint8Array>,
    private readonly deliverPush?: (
      handle: string,
      template: PushDeliveryTemplate,
    ) => Promise<PushDeliveryResponse>,
    /**
     * The current invocation's broker calls: an HTTP route's `http.*` (plan task 3.2b) and policy.read, plus a codec
     * result's `codec.write` (3.2e).
     */
    private readonly invocationBroker?: InvokeBroker,
    /** The lane's connector sessions: `connector@1` registers only where the child has them. */
    private readonly connectors?: ChildConnectorSessions,
    private readonly target?: ChildTarget,
  ) {}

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

  runners(): Runners {
    const sink: RegistrationSink = {
      add: (descriptor, handlers) => this.add(descriptor, handlers),
      nextOrdinal: () => this.nextOrdinal++,
      readPreview: this.readPreview,
      deliverPush: this.deliverPush,
      invocationBroker: this.invocationBroker,
      connectors: this.connectors,
      target: this.target,
    };
    return {
      http: httpRunner(sink),
      tools: toolsRunner(sink),
      setup: setupRunner(sink),
      hooks: hooksRunner(sink),
      provide: provideRunner(sink),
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
      [id, ([arg], signal, config) => handler(withCall(arg, signal, config))],
    ]);
  }

  /**
   * `ctx.deviceAccess.onServiceEvent` (5.1e PR 4e): during setup only, one handler per service.
   * The host registers it with the revision's own `ctx.deviceAccess`, which keeps the declaration
   * check and the host key's gate; each event arrives with its mirror reference.
   */
  serviceEvent(service: string, handler: Parameters<DeviceAccessCtx["onServiceEvent"]>[1]) {
    const target = this.target;
    if (typeof service !== "string" || typeof handler !== "function" || !target)
      throw new Error("onServiceEvent needs a host service name and a handler function");
    const id = `service.event:${service}`;
    this.add({ kind: "service.event", id, service }, [
      [id, ([value], signal) => target.service(handler, value, signal)],
    ]);
  }

  queue(name: string, handler: (data: unknown) => Promise<void>, concurrency?: number) {
    const id = `queue:${name}`;
    this.add({ kind: "queue", id, name, ...(concurrency !== undefined && { concurrency }) }, [
      [id, ([data]) => handler(data)],
    ]);
  }

  bus(topic: string, handler: (data: unknown) => void): string {
    if (this.sealed)
      throw new Error(
        "ctx.bus.subscribe works in setup or inside a call (an HTTP route handler, a tool, a view); outside both it is unavailable to isolated extensions",
      );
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

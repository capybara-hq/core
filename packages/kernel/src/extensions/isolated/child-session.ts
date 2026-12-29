import { AsyncLocalStorage } from "node:async_hooks";
import type { Kysely } from "kysely";
import { linkSignals } from "../../linked-signal.js";
import { ChildConnectorSessions } from "./child-connector.js";
import { CHILD_INGRESS_UPDATE, childIngressSchema } from "./child-ingress.js";
import { ChildPauseMonitor } from "./child-pauses.js";
import type { ChildBrokerCall } from "./child-protocol.js";
import { ChildRegistrationLedger } from "./child-registration.js";
import { createChildRequestBus } from "./child-request-bus.js";
import { prepareSessionConfig, retireSessionConfig } from "./child-session/config.js";
import { createDeferredDb } from "./child-session/db-and-model.js";
import { invokeSessionCallback } from "./child-session/invoke.js";
import { closeSession, initializeSession } from "./child-session/lifecycle.js";
import {
  allowedDuringCheck,
  type ChildSessionOptions,
  type ChildSessionState,
  childFailureDetail,
  currentInvocation,
  type Invocation,
  invocationOf,
  tracedInvocation,
  unsupported,
} from "./child-session/types.js";
import type { InvokeBroker } from "./child-streams.js";
import { readPreview } from "./codecs/file-preview.js";
import { ChildTarget } from "./codecs/target-wire.js";
import { IsolatedRpcError, RpcByteChunk, type RpcFrameCoding } from "./rpc.js";
import type { RpcTerminal } from "./rpc-frame.js";
import type { StreamWriter } from "./rpc-stream.js";

export { childFailureDetail };

/** Dispatches only parent-issued calls and retains no live broker authority once a call settles. */
export function createChildSession(
  root: string,
  send: ChildBrokerCall,
  options: ChildSessionOptions = {},
) {
  const scope = new AsyncLocalStorage<Invocation>();
  const lifecycle = new AbortController();
  // a traced invocation's event-loop stalls and GC pauses (diagnostics only, #1519)
  const pauses = new ChildPauseMonitor();
  // ... and its frame coding (#1519): the peer stamps frames only while the pause monitor runs,
  // which only the kernel's tracing starts, and keeps a request's stamps only when the kernel
  // traced it; a callback belongs to its invocation
  const frameCoding: RpcFrameCoding = {
    active: () => pauses.running,
    request: (payload) =>
      tracedInvocation(payload) ? (payload as { invocation: string }).invocation : undefined,
    outgoing: invocationOf,
    report: true,
  };

  const broker: InvokeBroker = <T>(
    domain: string,
    method: string,
    args: unknown[],
    signal?: AbortSignal | null,
    bytes?: Uint8Array,
  ): Promise<T> => {
    let link: ReturnType<typeof linkSignals> | undefined;
    try {
      const state = currentInvocation(scope);
      const qualified = `${domain}.${method}`;
      if (session.mode === "setupCheck" && !allowedDuringCheck.has(qualified)) {
        return Promise.resolve(unsupported());
      }
      while (args.length > 0 && args.at(-1) === undefined) args.pop();
      const payload = { invocation: state.id, args };
      const body = bytes === undefined ? payload : new RpcByteChunk(payload, bytes);
      if (!signal) {
        return send(`broker.${qualified}`, body, { signal: state.signal }) as Promise<T>;
      }
      // The extension's signal may be its ctx.signal, which lives as long as the lane: a linked
      // signal for this callback, detached when the reply arrives (linked-signal.ts).
      link = linkSignals([state.signal, signal]);
      const activeLink = link;
      return (
        send(`broker.${qualified}`, body, { signal: activeLink.signal }) as Promise<T>
      ).finally(() => activeLink.dispose());
    } catch (error) {
      link?.dispose();
      return Promise.reject(error);
    }
  };

  // The connector sessions of this lane (plan task 3.2d): bound to the lane nonce and org the
  // kernel initialized it with; their callbacks are broker calls of the current invocation.
  const connectors = new ChildConnectorSessions(
    () => ({ lane: session.laneNonce, orgId: session.orgId, mode: session.mode }),
    (id, payload) => broker("connector", "callback", payload === undefined ? [id] : [id, payload]),
  );
  const target = new ChildTarget((domain, method, args, signal, bytes) =>
    broker(domain, method, args, signal, bytes),
  );
  const ledger = new ChildRegistrationLedger(
    (handle, size) => readPreview(size, () => broker("preview", "read", [handle])),
    (handle, template) => broker("push", "deliver", [handle, template]),
    (domain, method, args, signal, bytes) => broker(domain, method, args, signal, bytes),
    connectors,
    target,
  );
  // ctx.bus.subscribe inside a call (#1519 P3.2): bus.* broker calls made as that call, whatever
  // async context the extension later unsubscribes from (a stream's cancel, for one)
  const requestBus = createChildRequestBus((state, method, args) =>
    scope.run(state as Invocation, () => broker("bus", method, args)),
  );

  const session: ChildSessionState = {
    root,
    send,
    options,
    scope,
    lifecycle,
    pauses,
    connectors,
    target,
    ledger,
    transactions: new WeakMap<object, Kysely<unknown>>(),
    // This session never changes its org or mode after initialization.
    configs: new Map<string, unknown>(),
    requestBus,
    broker,
    deferredDb: createDeferredDb(
      scope,
      () => session.mode,
      () => session.database,
    ),
    registration: undefined,
    model: undefined,
    preparingConfig: false,
    initialized: false,
    ready: false,
    mode: undefined,
    orgId: undefined,
    laneNonce: undefined,
    manifest: undefined,
    context: undefined,
    pool: undefined,
    database: undefined,
  };

  const invoke = (
    value: unknown,
    remoteSignal: AbortSignal,
    terminal?: RpcTerminal,
    transfer?: { method: string; writer: StreamWriter },
  ) => invokeSessionCallback(session, value, remoteSignal, terminal, transfer);

  const close = () => closeSession(session);

  async function handle(
    method: string,
    payload: unknown,
    signal: AbortSignal,
    terminal?: RpcTerminal,
  ): Promise<unknown> {
    switch (method) {
      case "initialize":
        return initializeSession(session, payload, signal, invoke, (entry) => import(entry.href));
      case "config.prepare":
        return prepareSessionConfig(session, payload, signal);
      case "config.retire":
        return retireSessionConfig(session, payload, signal);
      case CHILD_INGRESS_UPDATE:
        if (!session.ready) throw new IsolatedRpcError("refused");
        options.raiseReceiveBudget?.(childIngressSchema.parse(payload));
        return null;
      case "invoke":
        return invoke(payload, signal, terminal);
      case "dispose":
        await close();
        return null;
      default:
        throw new Error("Unknown isolated runtime method");
    }
  }

  return { handle, close, frameCoding };
}

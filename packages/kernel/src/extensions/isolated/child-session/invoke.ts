import { withOrgScope } from "../../../infra/database/org-scope.js";
import { linkSignals } from "../../../linked-signal.js";
import { invocationToolCall } from "../child-device-access.js";
import { invokeChildModel } from "../child-model.js";
import {
  childInvokeSchema,
  e2bChildInvokeSchema,
  ISOLATED_DB_LEASE_PREISSUED_MS,
} from "../child-protocol.js";
import { INVOCATION_PERSON } from "../codecs/device-access.js";
import { storageNamingConfig } from "../codecs/object-store.js";
import { PgAcquireReservoir } from "../pg-acquire-metrics.js";
import { IsolatedRpcError } from "../rpc.js";
import type { RpcTerminal } from "../rpc-frame.js";
import type { StreamWriter } from "../rpc-stream.js";
import type { ChildSessionState, Invocation } from "./types.js";

type ParsedInvoke = ReturnType<typeof childInvokeSchema.parse>;

function resolveRunner(
  session: ChildSessionState,
  callback: string,
  transfer?: { method: string; writer: StreamWriter },
) {
  // a model provider's setup checks run as registered, like any other isolated setup check
  const fixture = session.mode === "setupCheck" ? undefined : session.model;
  if (!fixture) return session.ledger.handler(callback);
  return (args: unknown[], signal: AbortSignal) =>
    invokeChildModel(
      fixture,
      callback,
      args,
      { signal, ...(session.orgId && { orgId: session.orgId }) },
      (payload) => session.broker("model", "input", [payload], signal),
      transfer,
      (page) => session.broker("ark", "listEndpoints", [page], signal),
    );
}

function buildInvocationState(
  session: ChildSessionState,
  call: ParsedInvoke,
  publicConfig: Record<string, unknown>,
  signal: AbortSignal,
  terminal?: RpcTerminal,
): Invocation {
  const state: Invocation = {
    id: call.invocation,
    config:
      call.configVersion === undefined
        ? publicConfig
        : structuredClone(session.configs.get(call.configVersion)),
    active: true,
    modelUpload:
      call.callback === "model-provider.stream" ||
      call.callback === "model-provider.embed" ||
      call.callback === "model-provider.generateImage",
    providerProbe:
      call.callback === "directory.configured" ||
      call.callback === "web-search.configured" ||
      call.callback === "counter.configured",
    signal,
    reports: [],
    toolCall: invocationToolCall(call.callback, call.args),
    // an HTTP route invocation: its viewer methods cross, the host admits only a unary org embed
    route: call.callback.startsWith("http:"),
    // a person invocation: the handle it passed maps to the reference the host resolves
    ...(call.callback.startsWith("conversation-target.") && {
      person: (candidate: unknown) => session.target.personReference(signal, candidate),
    }),
    ...((call.callback.startsWith("ui.action:") || call.callback.startsWith("ui.query:")) && {
      person: (candidate: unknown) =>
        candidate !== undefined && candidate === state.uiPerson ? INVOCATION_PERSON : undefined,
    }),
    ...(call.dbLease !== undefined &&
      session.mode === "org" && {
        dbLease: {
          token: call.dbLease,
          until: performance.now() + ISOLATED_DB_LEASE_PREISSUED_MS,
        },
      }),
    ...(call.pgAcquire === true && terminal && { pgAcquire: new PgAcquireReservoir() }),
  };
  return state;
}

function attachPgAcquireReport(state: Invocation, terminal?: RpcTerminal): void {
  // The checkout waits ride on the terminal frame, an answer or an error alike (the peer's
  // cancellation and deadline errors included), never on a broker callback of their own,
  // which would add a hop (#1519).
  const report = state.pgAcquire?.take();
  if (!report || !terminal) return;
  if (report.samples.length > 0) terminal.pgAcquire = report.samples;
  if (report.failed.length > 0) terminal.pgAcquireFailed = report.failed;
  if (report.dropped > 0) terminal.pgAcquireDropped = report.dropped;
}

export async function invokeSessionCallback(
  session: ChildSessionState,
  value: unknown,
  remoteSignal: AbortSignal,
  terminal?: RpcTerminal,
  transfer?: { method: string; writer: StreamWriter },
): Promise<unknown> {
  if (!session.ready || session.mode === "registration")
    throw new Error("The isolated callback lane is unavailable");
  const schema = session.manifest?.name === "device-e2b" ? e2bChildInvokeSchema : childInvokeSchema;
  const frame = schema.safeParse(value);
  if (!frame.success) throw new IsolatedRpcError("invalid");
  const call = frame.data;
  if (call.configVersion !== undefined && !session.configs.has(call.configVersion)) {
    throw new IsolatedRpcError("refused");
  }
  if ((session.mode === "setupCheck") !== call.callback.startsWith("setup.check:"))
    throw new Error("This callback is unavailable in the isolated lane");
  const run = resolveRunner(session, call.callback, transfer);
  const publicConfig = call.callback === "object-store" ? storageNamingConfig(call.args[0]) : {};
  // The lane's lifecycle outlives the invocation: a linked signal, detached when it ends. Its
  // callbacks and streams compose over this per-invocation signal, not over the lifecycle.
  const link = linkSignals([session.lifecycle.signal, remoteSignal]);
  const signal = link.signal;
  if (signal.aborted) {
    link.dispose();
    signal.throwIfAborted();
  }
  const state = buildInvocationState(session, call, publicConfig, signal, terminal);
  const traced = call.diagnostics === true ? session.pauses.begin() : undefined;
  try {
    const execute = () => session.scope.run(state, () => run(call.args, signal, state.config));
    const value = await Promise.resolve(
      session.orgId ? withOrgScope(session.orgId, execute) : execute(),
    ).finally(
      // the invocation's reportBlockedHosts frames reach the host before its result
      () => Promise.allSettled(state.reports),
    );
    if (traced === undefined) return value;
    return { value, childPause: session.pauses.end(traced) };
  } catch (error) {
    if (traced !== undefined) session.pauses.end(traced);
    throw error;
  } finally {
    attachPgAcquireReport(state, terminal);
    state.active = false;
    state.dbLease = undefined;
    state.pgAcquire = undefined;
    // its request bus subscriptions end with it (the kernel ends its side as the call ends)
    session.requestBus.end(state);
    if (call.callback.startsWith("channel.")) link.abort();
    else link.dispose();
  }
}

import {
  type ExecResult,
  isFileSystemGoneError,
  isSandboxGoneError,
  isSandboxOperationOutcomeUnknownError,
  isSandboxScopeDeniedError,
  type OperationRules,
  rootsOf,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import type { DeviceCallAuthority } from "../device-call-authority.js";
import {
  createHeldOperations,
  type ExecPresentation,
  type HeldProvider,
  type OperationMethod,
} from "../held-operations.js";
import {
  isKernelReadMethod,
  type KernelReadInvocation,
  KernelReadNotAdmitted,
  KernelReadUnsupported,
} from "../kernel-read.js";
import { SandboxLockLostError } from "../leases.js";
import type { DeviceLimits } from "../modes.js";
import {
  isNetworkRepublishRequired,
  type NetworkNotSentError,
  networkConsumed,
  networkNotRestored,
} from "../network-republish.js";
import type { OperationInvocation } from "../operation-intents.js";
import { type DeviceProviderEntry, servesDialIn } from "../providers.js";
import type { SandboxUseContext } from "../use-context.js";
import { consumedRefusals, failureKindOf, goneBeforeSent, serviceMethodsOf } from "./helpers.js";
import { enter, filesGone, leave, register } from "./lease-entry.js";
import { republishNetwork } from "./network-apply.js";
import { bindProvider, verifyPublication } from "./policy-status.js";
import { deferNotice, heldContextEvidence, prepareFor, seenBy } from "./session-support.js";
import {
  type Entered,
  type EnteredInfo,
  type Instance,
  OWNER_START_HOLDER,
  type SandboxHost,
  type SandboxUseInfo,
  type UseRoute,
} from "./types.js";

/**
 * Makes the device's instance run for its owner (permission activation L2, Hook 3), before an
 * owner browse of a device that may be stopped.
 */
export async function ensureRunningForOwner(
  host: SandboxHost,
  ctx: {
    orgId: string;
    deviceId: string;
    accountId: string;
    authority?: DeviceCallAuthority | undefined;
  },
  signal: AbortSignal,
  narrow?: { readRoots: readonly string[] },
): Promise<void> {
  await host.authority.resolveBrowse(ctx, signal, narrow);
  const p = await host.require(ctx.deviceId, ctx.orgId);
  const use: SandboxUseContext = {
    orgId: ctx.orgId,
    deviceId: ctx.deviceId,
    holderConversationId: OWNER_START_HOLDER,
    actor: { accountId: ctx.accountId, conversationId: OWNER_START_HOLDER },
    authority: ctx.authority,
  };
  const e = await enter(host, use, p, signal, null, () => host.wantedLimits(use));
  await leave(host, ctx.deviceId, e);
}

/**
 * Makes the device's instance run for a managed call before its permission review reads the
 * device's facts.
 */
export async function ensureRunning(
  host: SandboxHost,
  use: SandboxUseContext,
  signal: AbortSignal,
): Promise<void> {
  const p = await host.require(use.deviceId, use.orgId);
  const e = await enter(host, use, p, signal, null, () => host.wantedLimits(use));
  try {
    await deferNotice(host, use.deviceId, use.holderConversationId, e);
  } finally {
    await leave(host, use.deviceId, e);
  }
}

function isGoneOutcomeError(err: unknown): { notSentGone: boolean; matched: boolean } {
  const notSentGone = goneBeforeSent(err);
  const matched =
    notSentGone ||
    (isSandboxOperationOutcomeUnknownError(err) &&
      (isSandboxGoneError((err as { cause?: unknown }).cause) ||
        goneBeforeSent((err as { cause?: unknown }).cause)));
  return { notSentGone, matched };
}

async function rebuildAfterDispatchedGone(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  gone: Instance,
  signal: AbortSignal,
  want: () => Promise<DeviceLimits>,
): Promise<void> {
  try {
    const rebuilt = await enter(host, ctx, p, signal, gone, want);
    await leave(host, ctx.deviceId, rebuilt);
  } catch (rebuildErr) {
    host.log.warn("cannot recreate the gone sandbox instance; the next use will", {
      deviceId: ctx.deviceId,
      err: rebuildErr,
    });
  }
}

async function retryAfterNetworkRepublish<T>(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  route: UseRoute<T>,
  state: { e: Entered; left: boolean },
  err: unknown,
  signal: AbortSignal,
  want: () => Promise<DeviceLimits>,
  seen: (x: Entered) => Promise<Entered>,
): Promise<T> {
  const env = ctx.deviceId;
  const held: Instance = { handle: state.e.handle, createdAt: state.e.createdAt };
  await leave(host, env, state.e);
  state.left = true;
  const restored = await republishNetwork(host, ctx, p, held, signal);
  // the consumed call's recorded text, whatever the outcome (logged and counted above)
  if (consumedRefusals.has(err as NetworkNotSentError)) throw err;
  if (!restored) throw networkNotRestored();
  state.e = await seen(await enter(host, ctx, p, signal, null, want));
  state.left = false;
  return await runAs(host, state.e, ctx, p, route, signal);
}

async function retryAfterSandboxGone<T>(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  route: UseRoute<T>,
  state: { e: Entered; left: boolean },
  signal: AbortSignal,
  want: () => Promise<DeviceLimits>,
  seen: (x: Entered) => Promise<Entered>,
): Promise<T> {
  const env = ctx.deviceId;
  host.log.info("sandbox instance is gone during use; recreating", { deviceId: env });
  const gone: Instance = { handle: state.e.handle, createdAt: state.e.createdAt };
  const prev = state.e;
  await leave(host, env, prev);
  state.e = await seen(await enter(host, ctx, p, signal, gone, want));
  // a reset seen on the first try still has to be told (it covers the restart)
  const info: EnteredInfo = prev.info.filesReset
    ? { fresh: true, restarted: false, filesReset: true }
    : { fresh: true, restarted: true };
  try {
    return await runAs(host, { ...state.e, info }, ctx, p, route, signal);
  } catch (err2) {
    if (isFileSystemGoneError(err2)) throw await filesGone(host, env, p, state.e);
    throw err2;
  }
}

/**
 * Every use of the device's instance (`withOperations`, `withPreparation`, `withKernelRead`,
 * `withDeviceServices`).
 */
export async function withSandboxUse<T>(
  host: SandboxHost,
  ctx: SandboxUseContext,
  route: UseRoute<T>,
  signal: AbortSignal,
): Promise<T> {
  const p = await host.require(ctx.deviceId, ctx.orgId);
  const env = ctx.deviceId;
  const holder = ctx.holderConversationId;
  // decides the shared fast path only (read again before each shared lease is used): the
  // exclusive path reads it again under the lease
  const want = () => host.wantedLimits(ctx);
  const seen = (x: Entered) =>
    ctx.silent ? deferNotice(host, env, holder, x) : seenBy(host, env, holder, x);
  const state = {
    e: await seen(await enter(host, ctx, p, signal, null, want)),
    left: false,
  };
  try {
    try {
      return await runAs(host, state.e, ctx, p, route, signal);
    } catch (err) {
      if (isFileSystemGoneError(err)) throw await filesGone(host, env, p, state.e);
      if (isNetworkRepublishRequired(err) || consumedRefusals.has(err as NetworkNotSentError)) {
        return await retryAfterNetworkRepublish(
          host,
          ctx,
          p,
          route,
          state,
          err,
          signal,
          want,
          seen,
        );
      }
      const goneCheck = isGoneOutcomeError(err);
      if (goneCheck.matched) {
        host.log.info(
          goneCheck.notSentGone
            ? "sandbox instance is gone before an operation was sent; recreating"
            : "sandbox instance is gone after a dispatched operation; recreating",
          { deviceId: env },
        );
        const gone: Instance = { handle: state.e.handle, createdAt: state.e.createdAt };
        await leave(host, env, state.e);
        state.left = true;
        await rebuildAfterDispatchedGone(host, ctx, p, gone, signal, want);
        throw err;
      }
      if (!isSandboxGoneError(err)) throw err;
      return await retryAfterSandboxGone(host, ctx, p, route, state, signal, want, seen);
    }
  } finally {
    if (!state.left) await leave(host, env, state.e);
  }
}

type IntentRow = Awaited<ReturnType<SandboxHost["operationIntents"]["begin"]>>["row"];
type HeldInvoke<R> = (
  scope: {
    actor: SandboxUseContext["actor"];
    rules: OperationRules;
    tag: string;
    authoritySource?: "auto" | "once";
  },
  sig: AbortSignal,
) => Promise<R>;

async function handleOperationDispatchError(
  host: SandboxHost,
  row: IntentRow,
  error: unknown,
  sig: AbortSignal,
): Promise<never> {
  // A network refusal consumed this identity: it records and answers one neutral text,
  // whatever the republication that follows does (#2312 C4b, amendment A).
  if (isNetworkRepublishRequired(error)) {
    const consumed = networkConsumed();
    await runOutsideTransaction(() =>
      host.operationIntents.settle(row, {
        $failure: { kind: "not_sent", message: consumed.message },
      }),
    );
    consumedRefusals.add(consumed);
    throw consumed;
  }
  if (
    isSandboxScopeDeniedError(error) ||
    (error instanceof ToolError && error.kind !== "unavailable")
  ) {
    const failure = isSandboxScopeDeniedError(error)
      ? { kind: failureKindOf(error), message: error.message }
      : { kind: "failed", message: error.message, toolKind: error.kind };
    // Lease-fenced receipt preserves the exact admitted operation's failure after takeover.
    await runOutsideTransaction(() => host.operationIntents.settle(row, { $failure: failure }));
    throw error;
  }
  // Lease-fenced receipt marks only the exact outstanding operation uncertain.
  await runOutsideTransaction(() =>
    sig.aborted ? host.operationIntents.abandon(row) : host.operationIntents.unknown(row),
  );
  if (isFileSystemGoneError(error)) throw error;
  throw new SandboxOperationOutcomeUnknownError(
    "The device operation's outcome is unknown. Do not repeat it.",
    { cause: error },
  );
}

async function recordOperationOutcome<R>(
  host: SandboxHost,
  method: OperationMethod,
  row: IntentRow,
  result: R,
  present?: (r: ExecResult) => Promise<ExecPresentation>,
): Promise<R> {
  try {
    if (method === "backgroundStart") {
      const start = result as { startedAt: string };
      // Lease-fenced receipt records the admitted background start even after takeover.
      await runOutsideTransaction(() =>
        host.operationIntents.acknowledgeBackground(row, start.startedAt),
      );
    } else {
      const presentation = present ? await present(result as ExecResult) : undefined;
      // Lease-fenced receipt settles only the exact admitted operation after takeover.
      await runOutsideTransaction(() => host.operationIntents.settle(row, result, presentation));
    }
  } catch (error) {
    // Lease-fenced recovery marks only the exact unresolved intent unknown.
    await runOutsideTransaction(() => host.operationIntents.unknown(row));
    throw new SandboxOperationOutcomeUnknownError(
      "The operation returned but its result could not be recorded.",
      { cause: error },
    );
  }
  return result;
}

async function dispatchHeldOperation<R>(
  host: SandboxHost,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  e: Entered,
  identity: OperationInvocation,
  method: OperationMethod,
  input: unknown,
  invoke: HeldInvoke<R>,
  sig: AbortSignal,
  present?: (r: ExecResult) => Promise<ExecPresentation>,
): Promise<R> {
  const env = ctx.deviceId;
  sig.throwIfAborted();
  await register(host, env, e.lease.token);
  if (method !== "exec" && method !== "backgroundStart" && method !== "writeFile") {
    // Claim-fenced by the locked invocation and execution check in readRules.
    const rules = await runOutsideTransaction(() =>
      host.operationIntents.readRules(
        ctx,
        identity,
        method,
        sig,
        verifyPublication(host, ctx, e.handle, p.impl),
      ),
    );
    return invoke({ actor: ctx.actor, rules, tag: "" }, sig);
  }
  if (host.relay && servesDialIn(p)) await host.relay.connection(env);
  // Claim-fenced by begin's execution check before admitting the intent.
  const { row, fresh, authoritySource } = await runOutsideTransaction(() =>
    host.operationIntents.begin(
      ctx,
      identity,
      {
        provider: p.plugin,
        providerVersion: p.version,
        verifyPublication: verifyPublication(host, ctx, e.handle, p.impl),
        generation: String(e.createdAt),
        handle: e.handle,
      },
      method,
      input,
      e.lease.token,
      sig,
    ),
  );
  if (!fresh) {
    if (row.state === "background-running" && row.execution_ref) return row.execution_ref as R;
    return (await host.operationIntents.result(row)) as R;
  }
  let result: R;
  try {
    if (authoritySource)
      // Claim-fenced by the locked execution check immediately before dispatch.
      await runOutsideTransaction(() =>
        host.operationIntents.checkCommandDispatch(ctx, identity, row, authoritySource, sig),
      );
    if (Date.now() >= row.deadline.getTime())
      throw new SandboxScopeDeniedError("The operation admission deadline elapsed before dispatch");
    result = await invoke(
      {
        actor: ctx.actor,
        rules: row.rules,
        tag: row.tag,
        ...(authoritySource && { authoritySource }),
      },
      sig,
    );
    sig.throwIfAborted();
  } catch (error) {
    return handleOperationDispatchError(host, row, error, sig);
  }
  return recordOperationOutcome(host, method, row, result, present);
}

/** Runs the route as the holder `e`, under its lease's signal. */
async function runAs<T>(
  host: SandboxHost,
  e: Entered,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  route: UseRoute<T>,
  signal: AbortSignal,
): Promise<T> {
  // every provider call of the route acts for the use's actor under this holder's lease
  p = bindProvider(host, p, {
    deviceId: ctx.deviceId,
    lease: e.lease,
    authority: ctx.authority,
  });
  // abort-any(short): roots are the caller's signal and a per-hold lease signal
  const sig = AbortSignal.any([signal, e.lease.signal]);
  if (route.kind === "preparation")
    return route.run(e.handle, p.impl, { ...e.info, roots: rootsOf(e.handle) }, sig);
  if (route.kind === "services")
    return route.fn(e.handle, serviceMethodsOf(p.impl), sig, async (start) => {
      if (!(await e.lease.renew())) throw new SandboxLockLostError(ctx.deviceId);
      // Lease-fenced start receipt survives run takeover. Only a matching reviewed launch can settle.
      await runOutsideTransaction(() => host.recordServiceStarted(ctx, e, start));
    });
  if (route.kind === "kernelRead")
    return route.fn(
      e.handle,
      kernelReadProvider(host, e, ctx, p, route.read, sig),
      { ...e.info, roots: rootsOf(e.handle) },
      sig,
    );
  const { invocation, fn } = route;
  let ordinal = 0;

  const impl = createHeldOperations(p.impl, e.handle, sig, async (method, input, invoke, s, p2) => {
    // Only durable effects consume a replay slot. Read branches can vary on a retry.
    const identity = { ...invocation, ordinal };
    if (method === "exec" || method === "backgroundStart" || method === "writeFile") ordinal++;
    return dispatchHeldOperation(host, ctx, p, e, identity, method, input, invoke, s, p2);
  });
  const contextEvidence = invocation.contextEvidence
    ? await heldContextEvidence(host, ctx, p, e)
    : undefined;
  const info: SandboxUseInfo = {
    ...e.info,
    roots: rootsOf(e.handle),
    ...(contextEvidence && { contextEvidence }),
  };
  if (invocation.beforeUser)
    await invocation.beforeUser(
      {
        prepare: (purpose, roots, stage) =>
          prepareFor(host, ctx, e.handle, p.impl, info, purpose, roots, stage, sig),
      },
      info,
      sig,
    );
  return fn(e.handle, impl, info, sig);
}

/**
 * The held provider of a kernel read: every call admitted and claimed as its own kernel read,
 * then dispatched inline under the held lease.
 */
export function kernelReadProvider(
  host: SandboxHost,
  e: Entered,
  ctx: SandboxUseContext,
  p: DeviceProviderEntry,
  read: KernelReadInvocation,
  sig: AbortSignal,
): HeldProvider {
  const env = ctx.deviceId;
  return createHeldOperations(p.impl, e.handle, sig, async (method, input, invoke) => {
    const path = (input as { path?: unknown }).path;
    if (!isKernelReadMethod(method) || typeof path !== "string")
      throw new SandboxScopeDeniedError("A kernel read only stats, reads and lists files");
    const given = input as { path: string };
    sig.throwIfAborted();
    await register(host, env, e.lease.token);
    let rules: OperationRules;
    try {
      // Claim-fenced by assertKernelReadRun in the read transaction.
      rules = await runOutsideTransaction(() =>
        host.operationIntents.kernelRead(
          ctx,
          read,
          method,
          given.path,
          sig,
          verifyPublication(host, ctx, e.handle, p.impl),
        ),
      );
    } catch (error) {
      if (sig.aborted || error instanceof KernelReadUnsupported) throw error;
      throw new KernelReadNotAdmitted(error);
    }
    return invoke({ actor: ctx.actor, rules, tag: "" }, sig);
  });
}

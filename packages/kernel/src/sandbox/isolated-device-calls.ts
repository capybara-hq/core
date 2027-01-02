import { isDeepStrictEqual } from "node:util";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
  type DeviceStream,
  isDeviceRequestNotSent,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { HOST_LAUNCH_DEADLINE_MS } from "../dial-in/envelope.js";
import { type ExpectedWork, expectedWork, ONCE_SPENT_MESSAGE } from "../dial-in/once-approval.js";
import {
  type DialInRelay,
  ISOLATED_EXEC_CAPTURE_MS,
  ISOLATED_STREAM_CAPTURE_MS,
  ISOLATED_UNARY_CAPTURE_MS,
  requireDeviceFixture,
  serviceCaptureMs,
} from "../dial-in/relay.js";
import {
  type DeviceHostMethod,
  deviceCallArgs,
  isDeviceWorkMethod,
} from "../extensions/isolated/codecs/device-arguments.js";
import { inheritIsolatedPoint, isolatedRevisionOf } from "../extensions/isolated/cold-start.js";
import { invokeIsolatedDevice } from "../extensions/isolated/revision.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import type { KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import { linkSignals } from "../linked-signal.js";
import { authorityGrant } from "./device-call-authority.js";
import {
  type DeviceCallScope,
  type IsolatedDeviceWrap,
  recordIsolatedDeviceWrap,
} from "./isolated-device-seam.js";
import {
  assertExecNotWidening,
  assertWithinAuthority,
  authorityOptions,
  type DeviceLimitsReader,
  isAuthorityChecked,
} from "./isolated-widening.js";
import type { SandboxLeases } from "./leases.js";
import { narrowAllows } from "./narrow-device-call.js";
import type { BoundDeviceCall } from "./provider-dispatch.js";
import { WORKER_METHODS } from "./provider-transports/local.js";
import { SERVICE_REQUEST_MAX_MS } from "./service-request-budget.js";
import {
  BOUND_STREAM_MARKER_MARGIN_MS,
  type StreamBinding,
  takeStreamBinding,
} from "./stream-binding.js";

function refused(): never {
  throw new IsolatedRpcError("refused");
}

type Relay = ReturnType<DialInRelay["installIsolatedForTest"]>;
type Captured = Awaited<ReturnType<Relay["capture"]>>;
/** Opens a stream on the machine socket this replica's gateway holds (`DialInGateway`). */
export type LocalStreamOpener = (
  deviceId: string,
  body: unknown,
  signal: AbortSignal,
  expectedConnectionId: string,
) => Promise<DeviceStream>;
interface Installation {
  readonly relay: Relay;
  readonly leases: Pick<SandboxLeases, "holderLive">;
  /** Bound streams only (`stream-binding.ts`); without it every `openStream` is refused. */
  readonly streams: LocalStreamOpener | undefined;
  /** `SandboxService.deviceLimits`; without it every create is refused (`isolated-widening.ts`). */
  readonly limits: DeviceLimitsReader | undefined;
}
const installations = new WeakSet<Installation>();

/** The longest isolated capture of a unary request: the relay's own cap on its lifetime. */
const MAX_CAPTURE_MS = ISOLATED_UNARY_CAPTURE_MS;
/** Everything else: room for the lane, the admission queue and the machine's answer. */
const DEFAULT_CAPTURE_MS = 30_000;

/**
 * An exec's capture: the command's own bound (`req.timeoutMs`, already cut by the kernel to
 * `sandbox.limits.maxCommandSeconds` and the run's time left), the relay's answer margin and room
 * for the lane and the admission queue; never less than a unary request, never more than the
 * relay's exec cap (the isolated RPC's hard maximum).
 */
function execCaptureMs(named: Record<string, unknown>, answerMarginMs: number): number {
  const timeoutMs = (named.req as { timeoutMs?: unknown } | undefined)?.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) refused();
  const want = timeoutMs + answerMarginMs + DEFAULT_CAPTURE_MS;
  return Math.min(ISOLATED_EXEC_CAPTURE_MS, Math.max(MAX_CAPTURE_MS, want));
}

/**
 * The bound host entry for the isolated device-local provider as every replica installs it at
 * boot (`IsolatedDeviceWiring`). It serves only an isolated device-local point, which only a
 * revision its execution decision placed isolated has: none before the 5.3a marking, since the
 * provider's forcing key holds every released revision in process. `limits` is
 * `SandboxService.deviceLimits` itself (a create is checked against it, `isolated-widening.ts`).
 */
export function installBootDeviceCalls(
  db: KernelDb,
  relay: Relay,
  leases: Pick<SandboxLeases, "holderLive">,
  streams: LocalStreamOpener,
  limits: DeviceLimitsReader,
): IsolatedDeviceWrap {
  if (!(db instanceof KernelDb)) refused();
  return wrapFor(Object.freeze({ relay, leases, streams, limits }));
}

/**
 * Test seam: the same entry under {@link KERNEL_ISOLATION_TEST_SEAMS} on the options a test
 * passes, checked by the relay's own gate. Without `limits` every create is refused.
 */
export function installIsolatedDeviceCalls(
  db: KernelDb,
  options: KernelIsolationTestSeams,
  relay: Relay,
  leases: Pick<SandboxLeases, "holderLive">,
  streams?: LocalStreamOpener,
  limits?: DeviceLimitsReader,
): IsolatedDeviceWrap {
  requireDeviceFixture(db, options);
  return wrapFor(Object.freeze({ relay, leases, streams, limits }));
}

function wrapFor(installation: Installation): IsolatedDeviceWrap {
  installations.add(installation);
  return recordIsolatedDeviceWrap((plugin, point, scope) =>
    isolatedDeviceFacade(plugin, point, installation, scope),
  );
}

/** Whether `value` came from {@link installIsolatedDeviceCalls}. */
export function isInstallation(value: unknown): value is Installation {
  return typeof value === "object" && value !== null && installations.has(value as Installation);
}

function captureFor(method: DeviceHostMethod, args: Record<string, unknown>) {
  if (method === "lowerCeiling") return "lowerCeiling" as const;
  if (method === "syncServiceNetwork") {
    const service = (args.snapshot as { service?: unknown } | undefined)?.service;
    if (typeof service !== "string") refused();
    return { networkService: service };
  }
  return "work" as const;
}

/**
 * The captured gateway of a bound stream with its one open: the binding's device, service and
 * connection only, checked again just before the gateway opens it. A second open is refused.
 */
function boundStreamGateway(
  g: Captured["gateway"],
  bound: BoundDeviceCall,
  stream: StreamBinding,
  installation: Installation,
): Captured["gateway"] {
  const open = installation.streams;
  if (!open) refused();
  let opened = false;
  return Object.freeze({
    ...g,
    openStream: async (
      id: string,
      target: unknown,
      opts?: { signal?: AbortSignal; expectedConnectionId?: string },
    ) => {
      if (opened) refused();
      opened = true;
      const signal = opts?.signal;
      if (
        id !== stream.deviceId ||
        !isDeepStrictEqual(target, { service: stream.service }) ||
        opts?.expectedConnectionId !== stream.connectionId ||
        !(signal instanceof AbortSignal)
      )
        refused();
      await bound.check();
      // the child's open step ran meanwhile: an expired binding opens nothing
      if (stream.expiresAt <= performance.now()) refused();
      return open(id, target, signal, stream.connectionId);
    },
  });
}

/**
 * The provider one lease point gets for an isolated device point while the test entry is
 * installed: every call binds that point's lease and authority (passed explicitly, never read
 * from async context) and the relay route captured for it, then enters the point through
 * `invokeIsolatedDevice`. An authority this kernel did not mint, a lease for another device, or
 * a method the point lacks is refused. A narrow owner entry acts as the owner for its methods
 * only, while its rows still stand, on its org, device and provider (and, per entry, spec or
 * plugin); a worker method under it runs as the worker and any other method is refused.
 *
 * `openStream` is served only in its bound form: the scope carries a minted stream binding
 * (`stream-binding.ts`, taken once) for this provider, device, hold and service, acting for the
 * binding's own account. Its relay capture is a `stream` capture checked against the binding,
 * its call check reads the hold and the gateway's connection again, and the one open goes to this
 * replica's gateway on the binding's connection. Every other `openStream` is refused.
 */
function assertStreamBindingValid(
  stream: ReturnType<typeof takeStreamBinding>,
  installation: Installation,
  grant: NonNullable<ReturnType<typeof authorityGrant>>,
  plugin: string,
  deviceId: string,
  leaseToken: string,
  named: Record<string, unknown>,
): void {
  if (
    !stream ||
    // an expired binding opens nothing (the capture's floor and the host's margin would
    // otherwise still admit it)
    stream.expiresAt <= performance.now() ||
    !installation.streams ||
    grant.narrow ||
    grant.base.kind !== "account" ||
    grant.base.accountId !== stream.accountId ||
    stream.provider !== plugin ||
    stream.deviceId !== deviceId ||
    stream.holdToken !== leaseToken ||
    (named.target as { service?: unknown } | undefined)?.service !== stream.service
  ) {
    refused();
  }
}

function parseExpectedWork(
  method: DeviceHostMethod,
  named: Record<string, unknown>,
): ExpectedWork | undefined {
  if (method !== "exec" && method !== "startBackground") return undefined;
  assertExecNotWidening(named.req);
  try {
    return expectedWork(method === "exec" ? "exec" : "backgroundStart", named.req);
  } catch {
    refused();
  }
}

function parseServiceRequestOp(
  method: DeviceHostMethod,
  named: Record<string, unknown>,
): { op: "service.request"; timeoutMs: number; answer?: true } | undefined {
  if (method !== "serviceRequest") return undefined;
  const timeoutMs = named.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > SERVICE_REQUEST_MAX_MS
  ) {
    refused();
  }
  const admission = named.admission as { action?: { kind?: unknown } } | undefined;
  return {
    op: "service.request",
    timeoutMs,
    ...(admission?.action?.kind === "answer" && { answer: true as const }),
  };
}

function resolveCaptureMs(input: {
  stream: ReturnType<typeof takeStreamBinding>;
  method: DeviceHostMethod;
  named: Record<string, unknown>;
  service: { op: "service.request"; timeoutMs: number } | undefined;
  launch: { op: "service.ensure"; name: string } | undefined;
  answerMarginMs: () => number;
}): number {
  const { stream, method, named, service, launch, answerMarginMs } = input;
  if (stream) {
    return Math.min(
      ISOLATED_STREAM_CAPTURE_MS,
      // half the margin: the capture's deadline is taken a moment later, and the host refuses
      // one past the binding's expiry and the whole margin
      Math.max(1, Math.ceil(stream.expiresAt - performance.now())) +
        BOUND_STREAM_MARKER_MARGIN_MS / 2,
    );
  }
  if (method === "exec") return execCaptureMs(named, answerMarginMs());
  if (service) return serviceCaptureMs(service.timeoutMs, answerMarginMs());
  if (launch) return HOST_LAUNCH_DEADLINE_MS;
  if (method === "ensureService") return MAX_CAPTURE_MS;
  return DEFAULT_CAPTURE_MS;
}

function resolveInvokeGateway(
  method: DeviceHostMethod,
  stream: ReturnType<typeof takeStreamBinding>,
  g: Captured["gateway"],
  bound: BoundDeviceCall,
  serviceGateway: Captured["gateway"] & {
    captureUpload: (remainingMs: number) => Promise<Captured>;
  },
  installation: Installation,
) {
  if (stream) return boundStreamGateway(g, bound, stream, installation);
  if (method === "ensureService") return serviceGateway;
  return g;
}

function createBoundCheck(input: {
  lifetime: ReturnType<typeof linkSignals>;
  captured: Captured;
  stream: ReturnType<typeof takeStreamBinding>;
  installation: Installation;
  deviceId: string;
  leaseToken: string;
  narrow: NonNullable<ReturnType<typeof authorityGrant>>["narrow"];
}): () => Promise<void> {
  const { lifetime, captured, stream, installation, deviceId, leaseToken, narrow } = input;
  return async () => {
    lifetime.signal.throwIfAborted();
    await captured.check();
    // a bound stream lives under its stream hold and on the connection it was minted on
    if (stream) {
      // an unreadable hold is a lost one (fail closed)
      const live = stream.connectionLive() && (await stream.holdLive().catch(() => false));
      if (!live) refused();
    } else if (!(await installation.leases.holderLive(deviceId, leaseToken))) {
      refused();
    }
    // an owner removed or disabled, or a device whose owner or provider changed, ends it
    if (narrow && !(await narrow.live())) refused();
    lifetime.signal.throwIfAborted();
  };
}

export function isolatedDeviceFacade(
  plugin: string,
  point: DeviceProvider,
  installation: Installation,
  scope: DeviceCallScope,
): DeviceProvider {
  const revision = isolatedRevisionOf(point);
  const grant = authorityGrant(scope.authority);
  if (!isInstallation(installation) || !revision || !grant) refused();
  if (scope.lease.deviceId !== scope.deviceId) refused();
  const { deviceId, lease } = scope;
  const raw = point as unknown as Record<string, unknown>;
  const facade: Record<string, unknown> = { declarations: point.declarations };
  if (point.dialIn !== undefined) facade.dialIn = point.dialIn;
  const call = async (method: DeviceHostMethod, positional: unknown[]) => {
    const { args, signal } = deviceCallArgs(method, positional);
    const named = args as Record<string, unknown>;
    // taken before any check: a binding opens at most once, even when this call is refused
    const stream = method === "openStream" ? takeStreamBinding(scope.stream) : undefined;
    if (method === "openStream") {
      assertStreamBindingValid(stream, installation, grant, plugin, deviceId, lease.token, named);
    }
    // D2 (G2a): work that widens device access is refused before any capture, with no frame
    // an exec or background start: the relay sends exactly the machine body of this request
    // (and binds and consumes its one-time approval, if it carries one)
    const work = parseExpectedWork(method, named);
    // the org the authority was read under; the capture must be for the same org
    let readOrg: string | undefined;
    if (isAuthorityChecked(method)) {
      const org = currentScope();
      if (org?.kind !== "org") refused();
      readOrg = org.orgId;
      await assertWithinAuthority(
        method,
        authorityOptions(method, positional),
        { orgId: org.orgId, deviceId },
        point.declarations,
        installation.limits,
      );
    }
    const narrow = grant.narrow?.methods.includes(method) ? grant.narrow : undefined;
    // under a narrow entry an owner method outside its set is refused, never tried as the worker
    if (grant.narrow && !narrow && !WORKER_METHODS.some((m) => m === method)) refused();
    if (narrow && !narrowAllows(narrow, plugin, deviceId, method, named)) refused();
    const principal = narrow ? narrow.owner : grant.base;
    // Bind the machine timeout before the child receives its one-use step ticket.
    const service = parseServiceRequestOp(method, named);
    const spec = method === "ensureService" ? (named.spec as Record<string, unknown>) : undefined;
    const launch =
      spec?.host === true && named.ifRunning === undefined && typeof spec.name === "string"
        ? { op: "service.ensure" as const, name: spec.name }
        : undefined;
    const captureMs = resolveCaptureMs({
      stream,
      method,
      named,
      service,
      launch,
      answerMarginMs: () => installation.relay.answerMarginMs(),
    });
    const c: Captured = stream
      ? await installation.relay.capture(deviceId, { stream: stream.service }, captureMs, stream)
      : await installation.relay.capture(
          deviceId,
          captureFor(method, named),
          captureMs,
          undefined,
          service ?? launch ?? work,
        );
    const g = c.gateway;
    if ((narrow && narrow.orgId !== g.orgId) || (readOrg !== undefined && readOrg !== g.orgId)) {
      c.dispose();
      refused();
    }
    const lifetime = linkSignals([signal, c.signal, lease.signal]);
    const bound: BoundDeviceCall = {
      method,
      revision,
      orgId: g.orgId,
      deviceId,
      instanceId: g.instanceId,
      provider: plugin,
      point: DEVICE_PROVIDER_EXTENSION_POINT,
      generation: g.generation,
      connection: {
        machineId: g.machineId,
        leaseGeneration: g.leaseGeneration,
        connectionId: g.connectionId,
      },
      holder: lease.token,
      parentDeadline: c.deadline,
      signal: lifetime.signal,
      principal,
      ...(stream && { stream }),
      check: createBoundCheck({
        lifetime,
        captured: c,
        stream,
        installation,
        deviceId,
        leaseToken: lease.token,
        narrow,
      }),
      dispose: () => {
        lifetime.abort();
        c.dispose();
      },
    };
    const serviceGateway = {
      ...g,
      captureUpload: async (remainingMs: number) => {
        const sub = await installation.relay.capture(deviceId, "work", remainingMs);
        if (sub.dispatchGeneration !== c.dispatchGeneration) {
          sub.dispose();
          refused();
        }
        return sub;
      },
    };
    const invoked = invokeIsolatedDevice(
      point,
      bound,
      { method, args } as Parameters<typeof invokeIsolatedDevice>[2],
      method === "report"
        ? undefined
        : {
            gateway: resolveInvokeGateway(method, stream, g, bound, serviceGateway, installation),
            timeoutMs: captureMs,
            ...(method === "lowerCeiling" && c.ceiling && { ceiling: c.ceiling }),
          },
    );
    // The broker preserves notSent but strips its cause. Restore only the
    // offline diagnosis witnessed by this exact host capture.
    if (service?.answer)
      return invoked.catch((error: unknown) => {
        if (isDeviceRequestNotSent(error)) throw c.offlineBeforeEnqueue?.() ?? error;
        throw error;
      });
    if (!work) return invoked;
    // a one-time approval spent without the command running: the owner approves it again
    return invoked.catch((error: unknown) => {
      if ((c as { onceSpent?: () => boolean }).onceSpent?.() && isDeviceRequestNotSent(error))
        throw new SandboxScopeDeniedError(ONCE_SPENT_MESSAGE);
      throw error;
    });
  };
  if (typeof raw.report === "function")
    facade.report = (...args: unknown[]) => call("report", args);
  for (const key of Object.keys(raw))
    if (isDeviceWorkMethod(key) && typeof raw[key] === "function")
      facade[key] = (...args: unknown[]) => call(key, args);
  inheritIsolatedPoint(point, facade);
  return facade as unknown as DeviceProvider;
}

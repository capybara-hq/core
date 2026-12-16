import {
  DEVICE_SERVICE_ID_RE,
  DeviceAccessError,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  deviceServiceFilesDigest,
  type OperationRules,
  type SandboxHandle,
  type ServiceNetworkRoute,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { LockService } from "../infra/lock/lock.service.js";
import type { DeviceProjectReach } from "./device-sandbox.js";
import { baselineRules } from "./operation-rules.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionConfigPublication } from "./permission-config-publication.js";
import { PermissionFacts, permissionScopeHash } from "./permission-facts.js";
import { type DeviceServiceMethods, SandboxService } from "./sandbox.service.js";
import type { BrowserCall } from "./service-network-authority.js";
import { ServiceNetworkDelivery } from "./service-network-delivery.js";
import { unavailable } from "./service-network-snapshot.js";
import { BROWSER_SERVICE } from "./service-networks.js";
import type { SandboxUseContext } from "./use-context.js";

/** The budget of the `ifRunning` ensure after a refresh applied new limits (a service restart). */
export const POST_APPLY_ENSURE_TIMEOUT_MS = 30_000;

/** Serialize baseline changes across replicas. */
const SERVICE_RULE_LOCK_TTL_MS = 30_000;
const SERVICE_RULE_LOCK_WAIT_MS = 60_000;

/**
 * Device services (browser use spec §5): one long-lived named process per device, started on an
 * extension's behalf in the device's own sandbox with its own state directory, reached by
 * request over its socket. Starting and requesting are uses of the device like any tool call
 * ({@link SandboxService.withDeviceServices}: a suspended instance is resumed); stopping never
 * starts or resumes one. A provider without the service methods is refused with
 * `DeviceAccessError("capability_missing")` before the device is touched. The command review of a
 * launch and the extension's permission are the caller's (`ctx.deviceAccess`). Every name here is
 * a service id (`<extension>.<name>`, `DEVICE_SERVICE_ID_RE`): the caller namespaces the
 * extension's service names, so the provider never sees a bare name two extensions could share.
 *
 * The service baseline never carries conversation-specific access. Read it at admission and
 * keep the service lock until the provider has applied it.
 */
@Injectable()
export class DeviceServices {
  constructor(
    @Inject(SandboxService) private readonly sandbox: SandboxService,
    @Inject(LockService) private readonly locks: Pick<LockService, "run">,
    @Inject(PermissionFacts)
    private readonly facts: Pick<PermissionFacts, "deviceSandboxFacts">,
    @Inject(TransactionHost) private readonly serviceTransactions: Pick<TransactionHost, "run">,
    @Inject(PermissionAuthorityLock)
    private readonly authority: Pick<PermissionAuthorityLock, "acquire">,
    @Inject(PermissionAuthorityEpochStore)
    private readonly epochs: Pick<PermissionAuthorityEpochStore, "readLocked">,
    @Inject(PermissionConfigPublication)
    private readonly publication: Pick<PermissionConfigPublication, "assertCurrent">,
    @Inject(ServiceNetworkDelivery) private readonly networks?: ServiceNetworkDelivery,
  ) {}

  private get browserNetwork() {
    if (!this.networks) throw unavailable();
    return this.networks;
  }

  async checkBrowserViewer(
    ticket: {
      orgId: string;
      deviceId: string;
      conversationId: string;
      accountId: string;
    },
    viewerScopeId?: string,
    activity = false,
  ) {
    return this.serviceTransactions.run(
      () =>
        this.browserNetwork.route({
          orgId: ticket.orgId,
          deviceId: ticket.deviceId,
          accountId: ticket.accountId,
          conversationId: ticket.conversationId,
          attended: true,
          activity,
          ...(viewerScopeId !== undefined && { viewerScopeId }),
        }),
      { propagation: "requires_new" },
    );
  }

  private atServiceAdmission<T>(
    orgId: string,
    deviceId: string,
    read: (subject: { orgId: string; deviceId: string }, route?: ServiceNetworkRoute) => Promise<T>,
    browser?: BrowserCall,
  ): Promise<T> {
    const subject = { orgId, deviceId };
    return runOutsideTransaction(() =>
      this.serviceTransactions.run(
        async () => {
          const route = browser ? await this.browserNetwork.route(browser) : undefined;
          await this.authority.acquire(subject, { kind: "admit" });
          await this.publication.assertCurrent();
          return read(subject, route);
        },
        { propagation: "requires_new" },
      ),
    );
  }

  /**
   * Starts the admitted operation at the authority boundary without carrying the PG transaction
   * into the provider. The boxed promise is awaited only after the shared locks release.
   */
  private dispatch<T>(signal: AbortSignal, send: () => Promise<T>): { pending: Promise<T> } {
    signal.throwIfAborted();
    const pending = runOutsideTransaction(send);
    void pending.catch(() => {});
    return { pending };
  }

  private withBaseline<T>(
    orgId: string,
    deviceId: string,
    name: string,
    h: SandboxHandle,
    p: Pick<DeviceServiceMethods, "declarations">,
    signal: AbortSignal,
    send: (rules: OperationRules, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return this.locks.run(
      `service-rules-${deviceId}-${name}`,
      { ttlMs: SERVICE_RULE_LOCK_TTL_MS, waitMs: SERVICE_RULE_LOCK_WAIT_MS, signal },
      async (held) => {
        // abort-any(short): caller and the service lock, released at the end of this send
        const combined = AbortSignal.any([signal, held.lost]);
        const { pending } = await this.atServiceAdmission(orgId, deviceId, async () => {
          const network = await this.sandbox.verifiedNetwork(orgId, deviceId, h);
          const rules = baselineRules(p.declarations, network);
          return this.dispatch(combined, () => send(rules, combined));
        });
        return pending;
      },
    );
  }

  /**
   * Starts the service in the device, or finds it running (the provider keeps a running one).
   * With `ifRunning` it never starts one: a stopped service answers its `stopped` status, and the
   * provider gets only the name ({@link nameOnlySpec}), as with every ifRunning ensure. A spec
   * breaking {@link serviceSpecIssue}, or a host spec (`host` set: `host_not_declared`), is refused
   * before the device is touched.
   */
  async ensure(
    use: SandboxUseContext,
    spec: DeviceServiceSpec,
    signal: AbortSignal,
    opts: { ifRunning?: boolean; browser?: BrowserCall } = {},
  ): Promise<DeviceServiceStatus> {
    assertServiceSpec(spec);
    // a host service starts only through its own admission (`HostServiceAccess`), never here
    if (spec.host !== undefined)
      throw new DeviceAccessError(
        "host_not_declared",
        `The device service spec ${spec.name} sets host: a host service starts only through ensureHostService.`,
      );
    return this.sandbox.withDeviceServices(
      use,
      requireServices,
      (h, p, sig) => {
        const ensure = p.ensureService as NonNullable<typeof p.ensureService>;
        return this.withBaseline(
          use.orgId,
          use.deviceId,
          spec.name,
          h,
          p,
          sig,
          async (rules, s) => {
            const status = await (opts.ifRunning === true
              ? ensure(h, nameOnlySpec(spec.name), { ifRunning: true, rules }, s)
              : ensure(h, spec, { rules }, s));
            if (spec.name === BROWSER_SERVICE && opts.browser)
              await this.browserNetwork.ensured(
                opts.browser,
                status,
                deviceServiceFilesDigest(spec.files),
                p,
                h,
                s,
              );
            return status;
          },
        );
      },
      signal,
    );
  }

  /**
   * Narrow even when the named service has stopped: other work can still be running.
   * A read-only status probe lets a stopped service defer a widening. When the provider
   * cannot report status, apply the baseline before the first rules-bearing call.
   * Never resume a suspended instance or start a service here.
   */
  async refresh(
    use: SandboxUseContext,
    name: string,
    signal: AbortSignal,
  ): Promise<DeviceServiceStatus | null> {
    assertServiceName(name);
    const narrowed = await this.sandbox.applyLimitsIfRunning(use, signal, true);
    if (narrowed === "not_running") return null;
    let applied = narrowed === "applied";
    if (!applied) {
      const found = await this.status(use, name, signal);
      if (found?.state === "stopped") return found;
      const result = await this.sandbox.applyLimitsIfRunning(use, signal);
      if (result === "not_running") return null;
      applied = result === "applied";
    }
    // The post-apply ensure has its own budget even when the wait spent the caller's.
    return this.ifRunningEnsure(
      use.orgId,
      use.deviceId,
      name,
      applied ? AbortSignal.timeout(POST_APPLY_ENSURE_TIMEOUT_MS) : signal,
    );
  }

  /** Port changes owe a separate scoped replacement. This refresh only reapplies the service baseline. */
  async refreshLoopback(
    orgId: string,
    deviceId: string,
    name: string,
    signal: AbortSignal,
  ): Promise<DeviceServiceStatus | null> {
    assertServiceName(name);
    if ((await this.sandbox.applyLimitsIfRunning({ orgId, deviceId }, signal)) === "not_running")
      return null;
    return this.ifRunningEnsure(orgId, deviceId, name, signal);
  }

  /**
   * An `ifRunning` ensure on the instance recorded now, with its current baseline;
   * null without a running instance.
   */
  private async ifRunningEnsure(
    orgId: string,
    deviceId: string,
    name: string,
    signal: AbortSignal,
  ): Promise<DeviceServiceStatus | null> {
    const current = await this.sandbox.currentInstance(deviceId);
    if (!current) return null;
    const r = await this.sandbox.ifRunning(
      deviceId,
      { createdAt: current.createdAt },
      async (p, h, sig) => {
        requireServices(p);
        const ensure = p.ensureService as NonNullable<typeof p.ensureService>;
        return this.withBaseline(orgId, deviceId, name, h, p, sig, (rules, s) =>
          ensure(h, nameOnlySpec(name), { ifRunning: true, rules }, s),
        );
      },
      signal,
    );
    return r.kind === "ran" ? r.value : null;
  }

  async projectReachCeiling(orgId: string, deviceId: string): Promise<DeviceProjectReach> {
    return (await this.facts.deviceSandboxFacts(orgId, deviceId)).box.projectReach ?? "machine";
  }

  private async readReachAdmission(orgId: string, deviceId: string) {
    const ceiling = await this.projectReachCeiling(orgId, deviceId);
    const vector = await this.epochs.readLocked({ orgId, deviceId });
    return { ceiling, revision: permissionScopeHash({ ceiling, vector }) };
  }

  /**
   * Proves the held service's reach, then admits the actual request or stream under that same
   * authority. A concurrent writer can win while the proof runs. Its epoch or ceiling differs at
   * admission, so the provider does not receive this use. The default machine ceiling is checked
   * at both boundaries too.
   */
  async withConfirmedReach<T>(
    orgId: string,
    deviceId: string,
    name: string,
    h: SandboxHandle,
    p: Pick<DeviceServiceMethods, "declarations" | "ensureService">,
    signal: AbortSignal,
    send: (route?: ServiceNetworkRoute) => Promise<T>,
    browser?: BrowserCall,
  ): Promise<T> {
    const initial = await this.atServiceAdmission(orgId, deviceId, () =>
      this.readReachAdmission(orgId, deviceId),
    );
    // A live instance does not prove that an already running service installed its
    // new public rules. Confirm the baseline before reusing a non-owner service.
    if (!p.declarations.owner || initial.ceiling !== "machine") {
      if (!p.ensureService)
        throw new DeviceAccessError(
          "capability_missing",
          "The provider cannot verify the running service's project reach.",
        );
      const ensure = p.ensureService.bind(p);
      const status = await this.withBaseline(orgId, deviceId, name, h, p, signal, (rules, s) =>
        ensure(h, nameOnlySpec(name), { ifRunning: true, rules }, s),
      );
      if (status.state !== "running") throw notRunning();
    }
    const { pending } = await this.atServiceAdmission(
      orgId,
      deviceId,
      async (_, route) => {
        const current = await this.readReachAdmission(orgId, deviceId);
        if (current.revision !== initial.revision)
          throw new DeviceAccessError(
            "not_running",
            "Device service authority changed. Retry with its current settings.",
          );
        await this.sandbox.verifiedNetwork(orgId, deviceId, h);
        return this.dispatch(signal, () => send(route));
      },
      name === BROWSER_SERVICE ? browser : undefined,
    );
    return pending;
  }

  /**
   * One request to the service's socket; resolves its answer (throws when it is not running).
   * A request is a use of the device: a suspended instance is resumed. With `ifRunning` it never
   * is: only the instance running now answers, under a shared lease that moves its last use
   * forward ({@link SandboxService.ifRunning}); a missing, suspended or replaced instance, or a
   * service the provider reports stopped, rejects with `DeviceAccessError("not_running")`.
   */
  async request(
    use: SandboxUseContext,
    name: string,
    body: Uint8Array,
    timeoutMs: number,
    signal: AbortSignal,
    opts: { ifRunning?: boolean; browser?: BrowserCall } = {},
  ): Promise<Uint8Array> {
    assertServiceName(name);
    if (opts.ifRunning === true)
      return this.requestIfRunning(use, name, body, timeoutMs, signal, opts.browser);
    return this.sandbox.withDeviceServices(
      use,
      requireServices,
      async (h, p, sig) => {
        return this.withConfirmedReach(
          use.orgId,
          use.deviceId,
          name,
          h,
          p,
          sig,
          (route) =>
            (p.serviceRequest as NonNullable<typeof p.serviceRequest>)(h, name, body, {
              ...(route && { route }),
              timeoutMs,
              signal: sig,
            }),
          opts.browser,
        );
      },
      signal,
    );
  }

  private async requestIfRunning(
    use: SandboxUseContext,
    name: string,
    body: Uint8Array,
    timeoutMs: number,
    signal: AbortSignal,
    browser?: BrowserCall,
  ): Promise<Uint8Array> {
    if ((await this.sandbox.applyLimitsIfRunning(use, signal)) === "not_running")
      throw notRunning();
    const current = await this.sandbox.currentInstance(use.deviceId);
    if (!current) throw notRunning();
    const r = await this.sandbox.ifRunning(
      use.deviceId,
      { createdAt: current.createdAt },
      async (p, h, sig) => {
        requireServices(p);
        if (p.serviceStatus) {
          const st = await p.serviceStatus(h, name, sig);
          if (st !== null && st.state !== "running") throw notRunning();
        }
        return this.withConfirmedReach(
          use.orgId,
          use.deviceId,
          name,
          h,
          p,
          sig,
          (route) =>
            (p.serviceRequest as NonNullable<typeof p.serviceRequest>)(h, name, body, {
              ...(route && { route }),
              timeoutMs,
              signal: sig,
            }),
          browser,
        );
      },
      signal,
    );
    if (r.kind !== "ran") throw notRunning();
    return r.value;
  }

  /**
   * The service's state without starting or resuming anything (the provider's `serviceStatus`);
   * null when the device has no running instance (so no service runs) or the provider cannot
   * tell (it lacks `serviceStatus`).
   */
  async status(
    use: SandboxUseContext,
    name: string,
    signal: AbortSignal,
  ): Promise<DeviceServiceStatus | null> {
    assertServiceName(name);
    const current = await this.sandbox.currentInstance(use.deviceId);
    if (!current) return null;
    const r = await this.sandbox.ifRunning(
      use.deviceId,
      { createdAt: current.createdAt, maintenance: true },
      async (p, h, sig) => {
        requireServices(p);
        return p.serviceStatus ? p.serviceStatus(h, name, sig) : null;
      },
      signal,
    );
    return r.kind === "ran" ? r.value : null;
  }

  /**
   * Stops the service when the device's instance runs; nothing to do otherwise (a suspended or
   * destroyed instance has no running service, and stopping never resumes it).
   */
  async stop(use: SandboxUseContext, name: string, signal: AbortSignal): Promise<void> {
    assertServiceName(name);
    const current = await this.sandbox.currentInstance(use.deviceId);
    if (!current) return;
    await this.sandbox.ifRunning(
      use.deviceId,
      { createdAt: current.createdAt, maintenance: true },
      async (p, h, sig) => {
        requireServices(p);
        await (p.stopService as NonNullable<typeof p.stopService>)(h, name, sig);
      },
      signal,
    );
  }
}

/**
 * What every `ifRunning` ensure sends the provider: the service's name and nothing to run (the
 * provider reads only the name there; a restart for a network change runs the spec the service
 * was launched with, never a request's).
 */
export function nameOnlySpec(name: string): DeviceServiceSpec {
  return { name, runtime: "node", entry: "", args: [], files: {} };
}

/** Environment variables a service spec may not set: they change what runs, or are the provider's. */
const RESERVED_ENV =
  /^(NODE_.*|PATH|SSL_CERT_FILE|SSL_CERT_DIR|OPENSSL_CONF|OPENSSL_ENGINES|LD_.*|DYLD_.*|CAPYBARA_.*|(HTTPS?|NO|ALL|FTP)_PROXY)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why a service file path is refused, or null: relative, plain segments only. */
function servicePathIssue(path: string): string | null {
  if (path === "") return "is empty";
  if (path.includes("\0")) return "contains NUL";
  if (path.includes("\\")) return "contains a backslash";
  if (path.startsWith("/")) return "is absolute";
  for (const seg of path.split("/")) {
    if (seg === "") return "has an empty segment";
    if (seg === "." || seg === "..") return `has a "${seg}" segment`;
  }
  return null;
}

/**
 * Why a service spec is refused, or null (browser use spec §5): a valid service id; `entry` and every
 * `files` key relative inside the state directory (no absolute path, no `.` / `..` / empty
 * segment, no backslash, no NUL); `entry` one of the files; no env variable that changes what
 * runs or that the provider sets (`NODE_*`, `PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`,
 * `OPENSSL_CONF`, `OPENSSL_ENGINES`, `LD_*`, `DYLD_*`, `CAPYBARA_*`, proxy variables), no NUL in
 * a value. So the reviewed command is the one that runs.
 */
export function serviceSpecIssue(spec: DeviceServiceSpec): string | null {
  if (typeof spec?.name !== "string" || !DEVICE_SERVICE_ID_RE.test(spec.name))
    return `the service id ${JSON.stringify(spec?.name)} must be <extension>.<name> (${DEVICE_SERVICE_ID_RE})`;
  if (typeof spec.entry !== "string") return "entry must be a string";
  const files = spec.files ?? {};
  for (const key of Object.keys(files)) {
    const why = servicePathIssue(key);
    if (why !== null) return `the file path ${JSON.stringify(key)} ${why}`;
  }
  const entryWhy = servicePathIssue(spec.entry);
  if (entryWhy !== null) return `the entry ${JSON.stringify(spec.entry)} ${entryWhy}`;
  if (!Object.hasOwn(files, spec.entry))
    return `the entry ${JSON.stringify(spec.entry)} is not one of the files`;
  if (!Array.isArray(spec.args) || spec.args.some((a) => typeof a !== "string" || a.includes("\0")))
    return "args must be strings without NUL";
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    if (!ENV_NAME.test(k)) return `the env variable name ${JSON.stringify(k)} is not valid`;
    if (RESERVED_ENV.test(k))
      return `the env variable ${k} may not be set: it changes what runs, or the provider sets it`;
    if (typeof v !== "string" || v.includes("\0"))
      return `the env variable ${k} must be a string without NUL`;
  }
  return null;
}

/** Throws a TypeError naming what breaks {@link serviceSpecIssue}. */
export function assertServiceSpec(spec: DeviceServiceSpec): void {
  const why = serviceSpecIssue(spec);
  if (why !== null) throw new TypeError(`Invalid device service spec: ${why}.`);
}

function assertServiceName(name: string): void {
  if (!DEVICE_SERVICE_ID_RE.test(name))
    throw new Error(
      `Invalid device service id ${JSON.stringify(name)}: use <extension>.<name> (${DEVICE_SERVICE_ID_RE}).`,
    );
}

/** An `ifRunning` request found no running instance or service. */
function notRunning(): DeviceAccessError {
  return new DeviceAccessError(
    "not_running",
    "The device or its service is not running; nothing was resumed or started.",
  );
}

/** Refuses a provider that lacks any of the methods a service needs (`openStream` is optional). */
function requireServices(p: DeviceServiceMethods): void {
  if (!p.ensureService || !p.stopService || !p.serviceRequest)
    throw new DeviceAccessError(
      "capability_missing",
      "This device's provider cannot run device services; choose a device on a provider that supports them.",
    );
}

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { DeviceAccessCtx } from "@capybara-hq/plugin-sdk";
import {
  DEVICE_SERVICE_ROLL_CHECK,
  DeviceAccessError,
  type DeviceAccessScope,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  type DeviceToolScope,
  deviceServiceFilesDigest,
  deviceServiceId,
  isLoopbackGrantHost,
  type Logger,
  type LoopbackGrantView,
  type NetworkBlockLayer,
  type PersonalDeviceView,
  parseRollCheck,
  parseToolKey,
  type ServiceBlockedHost,
  type SiteAccessAction,
  type SiteAccessAsk,
  type SiteGrantView,
  type ToolCallContext,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { unattendedRunOf } from "../automations/unattended.js";
import type { ReviewRecord } from "../conversations/events.js";
import { DeviceAccess } from "../devices/access.js";
import { ConversationDevices } from "../devices/conversation-devices.js";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import {
  DEVICE_ACCESS_NOT_OWNER_TEXT,
  isToolCallShape,
} from "../extensions/isolated/codecs/device-access.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import { currentExecutionClaim } from "../runtime/run-execution.js";
import { ancestryOf, rootConversationOf } from "../runtime/subagents/child.js";
import { accountAuthority } from "../sandbox/device-call-authority.js";
import { type DeviceProjectReach, narrowerProjectReach } from "../sandbox/device-sandbox.js";
import { DeviceServices } from "../sandbox/device-services.js";
import {
  isDatabasePort,
  type LoopbackGrantKey,
  type LoopbackGrantRow,
  LoopbackGrants,
} from "../sandbox/loopback-grants.js";
import { browserDestination } from "../sandbox/private-destination.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { CommandReviewService, LOOPBACK_UNATTENDED_WHY } from "../sandbox/review/review.service.js";
import { BROWSER_SERVICE } from "../sandbox/service-networks.js";
import { assertServiceSpec } from "../sandbox/service-spec.js";
import type { SandboxUseContext } from "../sandbox/use-context.js";
import { ApprovalsService } from "../tools/approvals.service.js";
import { mapSandboxError } from "../tools/builtins/sandbox/common.js";
import {
  attachCallScope,
  type CallScope,
  callScopeOf,
  liveCallIdentity,
  newCallScope,
  serviceHostKey,
  strongerLayer,
  whileDeviceStarting,
} from "../tools/call-scope.js";
import { QuestionsService } from "../tools/questions.service.js";
import { proofDigest, type ViewerSnapshot, viewerBinding } from "../ui/viewer-binding.js";
import { HostServiceAccess } from "./host-services.js";
import { assertSiteAccessAction, siteAccessInstallActive } from "./site-access-request.js";
import { DeviceSiteGrants, type SiteGrantScope } from "./site-grants.js";

/** The layers a service may report a refused host with (`ServiceBlockedHost.layer`). */
const BLOCK_LAYERS: readonly NetworkBlockLayer[] = ["device", "org", "address", "unknown"];

export { DEVICE_ACCESS_NOT_OWNER_TEXT } from "../extensions/isolated/codecs/device-access.js";

/** A viewer ticket's key prefix (`capk:device-stream-ticket:<id>`, single use, compare and delete). */
export const DEVICE_STREAM_TICKET_PREFIX = "capk:device-stream-ticket:";

/** How long a viewer ticket lives, in seconds. */
export const DEVICE_STREAM_TICKET_TTL_SECONDS = 60;

/** What a viewer ticket records: the viewer opens exactly this service of exactly this device. */
export interface DeviceStreamTicket {
  browserScopeId?: string;
  binding: string;
  proofHash: string;
  proofExp: number;
  sessionId: string;
  orgId: string;
  accountId: string;
  conversationId: string;
  /**
   * The root of `conversationId`'s tree at mint (itself outside sub-agents): the viewer context
   * the kernel writes first on the service stream names it.
   */
  rootConversationId: string;
  deviceId: string;
  providerName: string;
  /** The ceiling under which the viewer was issued (absent at the default machine ceiling). */
  projectReach?: DeviceProjectReach;
  service: string;
  extension: string;
}

/** The calling extension and the services its approved manifest declares. */
export interface DeviceAccessCaller {
  extension: string;
  services: readonly string[];
  /** The package the calling instance was loaded from (null or absent: not an install record). */
  sha256?: string | null;
  /** A config-declared instance's revision (no package): its grant is keyed by it. */
  revision?: { version: string; sha512: string };
  /** True once the calling instance is being replaced or unloaded (it drains its calls). */
  superseded?: () => boolean;
  /**
   * The approved manifest declares `permissions.deviceAccess.loopbackPorts: true`: its services may
   * be granted local ports of the device (browser loopback port grants design).
   */
  loopbackPorts: boolean;
  siteAccess?: boolean;
  /**
   * The approved manifest's `permissions.deviceAccess.hostServices`: the services that may run on
   * the owner's machine outside the device sandbox ({@link HostServiceAccess}).
   */
  hostServices?: readonly string[];
  /**
   * The verified viewer of the route request this call serves (5.1e PR 3b), passed explicitly: the
   * in-process ctx reads it from the current request, the isolated broker from its route scope.
   * Absent or null: no viewer, and the panel paths refuse.
   */
  viewer?: ViewerSnapshot | null;
  /**
   * A route invocation's deadline (`performance.now()` clock): a loopback refresh is then clamped
   * to {@link ROUTE_REFRESH_TIMEOUT_MS} so the route answers within its budget.
   */
  routeDeadline?: number;
  /**
   * A route invocation's abort signal (#2275 D1): the client went away or the invocation ended. A
   * viewer request stops with it as well as with its timeout.
   */
  routeSignal?: AbortSignal;
}

/**
 * The longest a service's busy answer holds a roll onto the same files, counted from the first
 * busy answer (`capk:device-service-roll-held:<device>:<service>:<digest>`, the first answer's
 * time, a TTL of twice this).
 */
const ROLL_HOLD_CAP_MS = 60 * 60_000;
const ROLL_HOLD_PREFIX = "capk:device-service-roll-held:";

/** How long the roll check waits for a running service's answer ({@link DEVICE_SERVICE_ROLL_CHECK}). */
const ROLL_CHECK_TIMEOUT_MS = 5_000;

/** The device a scope-based call works on, after the owner checks. */
interface ScopedDevice {
  orgId: string;
  conversationId: string;
  rootConversationId: string;
  deviceId: string;
  provider: string;
}

/** Maps the device resolution's API errors to the extension's refusal codes. */
function refusal(e: unknown, log: Pick<Logger, "warn">): unknown {
  if (e instanceof ApiError) {
    if (e.code === "device.not_found" || e.code === "sandbox.unavailable")
      return new DeviceAccessError("no_device", e.message, { cause: e });
    if (e.code === "device.unavailable")
      return new DeviceAccessError("provider_unavailable", e.message, { cause: e });
  }
  // every other device or provider failure as the sandbox tools say it (the provider cannot be
  // reached, the machine is offline or outdated, the outcome is unknown, ...): an actionable
  // ToolError the extension passes on, never its own guess
  return mapSandboxError(e, log);
}

/** How long a service refresh after a loopback grant change may take. */
const REFRESH_TIMEOUT_MS = 30_000;
/** The refresh bound under a route deadline (routes design, "Panel refresh within the route budget"). */
const ROUTE_REFRESH_TIMEOUT_MS = 8_000;
/**
 * What a clamped refresh leaves of the route budget for the answer (#2275 F6): the refresh times
 * out first, so a committed grant or revoke answers before the route's hard deadline.
 */
const ROUTE_ANSWER_MARGIN_MS = 1_000;

/**
 * The launch as it runs: `env K=V … node <codeDir ?? stateDir>/<entry> <args…>` (no `env` without
 * env): the entry runs from the service's code directory when the provider keeps code apart.
 */
function launchArgv(spec: DeviceServiceSpec, status: DeviceServiceStatus): string[] {
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`);
  return [
    ...(env.length > 0 ? ["env", ...env] : []),
    "node",
    launchEntry(spec, status),
    ...spec.args,
  ];
}

/** The absolute entry a launch runs: `<codeDir ?? stateDir>/<entry>`. */
function launchEntry(spec: DeviceServiceSpec, status: DeviceServiceStatus): string {
  const dir = status.codeDir ?? status.stateDir;
  return `${dir.replace(/\/+$/, "")}/${spec.entry}`;
}

/** A POSIX shell word for the review's command text (bare when it needs no quoting). */
const shellWord = (s: string): string =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * `ctx.deviceAccess` (browser use spec §7): an extension's device services in the conversation's
 * device, limited to the conversation's owner on their own personal device and to the service
 * names the extension's approved manifest declares. The provider sees each service by its id
 * (`<extension>.<name>`, `deviceServiceId`), so two extensions declaring the same name never
 * reach each other's process; the extension sees only its own names. A service launch passes the command review
 * (fail closed: only `allow` starts it), once per start; requests ride the provider's request
 * path. Refused hosts land in the call scope for the pipeline. Viewer tickets are
 * single-use Redis records. Handoff answers follow the questions service's checks and audits.
 */
/** The key a listing binds: owner, org, exact conversation, root, device and qualified service. */
export interface LoopbackListingKey {
  orgId: string;
  ownerAccountId: string;
  conversationId: string;
  rootConversationId: string;
  deviceId: string;
  serviceId: string;
}

@Injectable()
export class DeviceAccessService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(DeviceServices) private readonly services: DeviceServices,
    @Inject(CommandReviewService) private readonly review: Pick<CommandReviewService, "review">,
    @Inject(ConversationDevices)
    private readonly devices: Pick<ConversationDevices, "forTool" | "reviewFacts">,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    @Inject(QuestionsService) private readonly questions: Pick<QuestionsService, "answer">,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(KERNEL_LOGGER) private readonly log: Logger,
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "current">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LoopbackGrants)
    private readonly loopback: Pick<
      LoopbackGrants,
      "grantIn" | "revoke" | "liveForRoot" | "refusalNow"
    >,
    /** A panel grant settles the agent's pending ask for the same port. */
    @Inject(ApprovalsService)
    private readonly approvals: Pick<ApprovalsService, "settleLoopbackAsks">,
    @Inject(DeviceSiteGrants) private readonly site: DeviceSiteGrants,
    /** Host services (`ensureHostService` and the rest): their own admission. */
    @Inject(HostServiceAccess) private readonly host: HostServiceAccess,
  ) {}

  /** `ctx.deviceAccess.ensureHostService` ({@link HostServiceAccess.ensure}). */
  ensureHostService(
    caller: DeviceAccessCaller,
    at: DeviceToolScope | DevicePersonScope,
    spec: DeviceServiceSpec,
  ): Promise<DeviceServiceStatus> {
    return this.host.ensure(caller, at, spec);
  }
  /** `ctx.deviceAccess.hostRequest` ({@link HostServiceAccess.request}). */
  hostRequest(
    caller: DeviceAccessCaller,
    at: DeviceToolScope | DevicePersonScope,
    req: Parameters<DeviceAccessCtx["hostRequest"]>[1],
  ): Promise<Uint8Array> {
    return this.host.request(caller, at, req);
  }

  /** `ctx.deviceAccess.stopHostService` ({@link HostServiceAccess.stop}). */
  stopHostService(
    caller: DeviceAccessCaller,
    at: DeviceToolScope | DevicePersonScope,
    service: string,
  ): Promise<void> {
    return this.host.stop(caller, at, service);
  }

  /** `ctx.deviceAccess.personalDevices` ({@link HostServiceAccess.personalDevices}). */
  personalDevices(
    caller: DeviceAccessCaller,
    args: { orgId: string; accountId: string },
  ): Promise<PersonalDeviceView[]> {
    return this.host.personalDevices(caller, args);
  }

  private get db() {
    return this.kdb.db;
  }

  @Transactional({ propagation: "requires_new" })
  private async recordAuthorizedServiceLaunch(
    call: Pick<ToolCallContext, "orgId" | "accountId">,
    deviceId: string,
    serviceId: string,
  ): Promise<void> {
    await audit(this.db, {
      actorAccountId: call.accountId,
      orgId: call.orgId,
      action: "device.service_launch_authorized",
      target: deviceId,
      detail: { serviceId },
    });
  }

  /**
   * Starts the service in the call's device, or finds it running. An `ifRunning` ensure first
   * (never starts anything): a running service is kept with no review. A stopped one is
   * launched only after the command review saw the command as it runs
   * (`env K=V … node <codeDir ?? stateDir>/<entry> <args…>`, the state directory as its working
   * directory) and allowed it; anything else refuses it (fail closed). The verdict is recorded
   * on the call (the call scope) and a start is audited `device.service_started`.
   */
  async ensureService(
    caller: DeviceAccessCaller,
    call: ToolCallContext,
    spec: DeviceServiceSpec,
  ): Promise<DeviceServiceStatus> {
    // a timeout while this runs says the device was still starting (the tool pipeline's text)
    return whileDeviceStarting(call, () => this.ensureServiceNow(caller, call, spec));
  }

  private async ensureServiceNow(
    caller: DeviceAccessCaller,
    call: ToolCallContext,
    spec: DeviceServiceSpec,
  ): Promise<DeviceServiceStatus> {
    assertDeclared(caller, spec.name);
    // a host spec goes through ensureHostService's admission, never this path
    if (spec.host !== undefined) throw hostSpecRefused(spec.name);
    assertCallOwner(call);
    // a watcher only looks: it never starts or resumes anything (browser long waits spec §5.3)
    if (callScopeOf(call)?.watch === true)
      throw new Error(
        `plugin ${caller.extension}: ctx.deviceAccess.ensureService is not allowed in a tool watcher; a watcher's requests only reach a running service`,
      );
    const name = spec.name;
    // the provider gets the service by its id: the extension's name, namespaced
    const providerSpec: DeviceServiceSpec = {
      ...spec,
      name: deviceServiceId(caller.extension, name),
    };
    assertServiceSpec(providerSpec);
    const scope = callScopeOf(call);
    const facts = scope?.facts;
    if (scope === null || facts === undefined)
      throw new Error(
        `plugin ${caller.extension}: ctx.deviceAccess.ensureService needs the tool call context the kernel passed to the handler`,
      );
    const browser = providerSpec.name === BROWSER_SERVICE;
    const identity = browser ? liveCallIdentity(call) : undefined;
    if (
      browser &&
      (!identity || identity.watch || identity.rootConversationId !== facts.rootConversationId)
    )
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    const use = await this.callUse(call, facts.rootConversationId, scope);
    const ensure = async (ifRunning: boolean): Promise<DeviceServiceStatus> => {
      try {
        return asNamed(
          await this.services.ensure(use, providerSpec, call.signal, {
            ifRunning,
            ...(identity && {
              browser: {
                orgId: use.orgId,
                deviceId: use.deviceId,
                conversationId: use.holderConversationId,
                accountId: identity.accountId,
                caller,
                attended: identity.attended,
                activity: false,
                trusted: () =>
                  liveCallIdentity(call) === identity &&
                  use.orgId === identity.orgId &&
                  use.holderConversationId === identity.conversationId,
              },
            }),
          }),
          name,
        );
      } catch (e) {
        throw refusal(e, this.log);
      }
    };
    // race-free: the provider keeps a running service and never starts a stopped one here
    // a service running other files (the extension was upgraded since it started) gets a start
    // like a stopped one, reviewed below; the provider then restarts it on the spec's files (a
    // roll). The digest is cached per files object (a browser's files are megabytes).
    const digest = deviceServiceFilesDigest(providerSpec.files);
    const runsSpec = (st: DeviceServiceStatus) =>
      st.filesDigest === undefined || st.filesDigest === digest;
    const found = await ensure(true);
    if (found.state === "running") {
      if (runsSpec(found)) return found;
      // never a roll back to older files, nor one under a person at work: kept, rolled later
      if (await this.holdRoll(caller, use, providerSpec.name, name, digest, call.signal))
        return found;
    }
    // A stopped service is started on the caller's files even when the caller is draining (its
    // call still needs the service): the next call of the current instance rolls it forward, one
    // restart more during an upgrade.
    const reviewFacts = await this.devices.reviewFacts(
      call.orgId,
      facts.rootConversationId,
      call.conversationId,
    );
    if (reviewFacts === null || reviewFacts.deviceId !== use.deviceId)
      throw new DeviceAccessError("no_device", "The conversation has no device to run in.");
    const argv = launchArgv(spec, found);
    const verdict = await this.review.review({
      orgId: call.orgId,
      conversationId: facts.rootConversationId,
      runId: facts.runId,
      accountId: call.accountId,
      toolKey: "Bash",
      input: { command: argv.map(shellWord).join(" ") },
      // the kernel's own fact: this command is the extension's declared service (`allow.service`)
      serviceEntry: launchEntry(spec, found),
      mode: reviewFacts.mode,
      // the command runs in the service's state directory
      workspace: found.stateDir,
      home: reviewFacts.home,
      deviceHome: reviewFacts.deviceHome,
      attended: !facts.unattended && call.accountId === reviewFacts.ownerAccountId,
      step: facts.step,
      callId: call.callId,
      signal: call.signal,
      agentId: call.agentId,
      agentVersion: facts.agentVersion,
      ...(facts.conversationKind !== undefined && { conversationKind: facts.conversationKind }),
      ...(facts.parent !== undefined && {
        parentRunId: facts.parent.runId,
        ...(facts.parent.budgetRunId !== undefined && { budgetRunId: facts.parent.budgetRunId }),
        parent: {
          conversationId: facts.parent.conversationId,
          runId: facts.parent.runId,
          callId: facts.parent.callId,
        },
      }),
    });
    const allowed = verdict.decision === "allow";
    const record: ReviewRecord = {
      decision: allowed ? "allow" : "deny",
      by: verdict.by,
      rule: verdict.rule,
      reason: verdict.reason,
    };
    scope.review = record;
    // fail closed: an ask has nobody to answer it here, and a deny is a deny
    if (!allowed)
      throw new ToolError(
        `The device service ${name} was not started: the command review did not allow its launch (${verdict.reason}). Ask the user to check the device's settings.`,
      );
    // another call may have started it since the first look (that call audits its own start):
    // found running now, this call started nothing and audits nothing
    const raced = await ensure(true);
    if (raced.state === "running" && runsSpec(raced)) return raced;
    // another call started it on other files meanwhile, or the review took long enough for a
    // person to take over: the same holds as at the first look
    if (
      raced.state === "running" &&
      (await this.holdRoll(caller, use, providerSpec.name, name, digest, call.signal))
    )
      return raced;
    // Record the reviewed launch before asking the provider. A ceiling writer can then refresh
    // this service even if the caller stops after the device starts it and before recording success.
    await this.recordAuthorizedServiceLaunch(call, use.deviceId, providerSpec.name);
    const started = await ensure(false);
    // a provider that reports the digest but kept the old files would have every later call
    // reviewed again for nothing: a broken provider, said as such
    if (started.state === "running" && !runsSpec(started)) {
      this.log.error("device provider kept a service on other files after a start", {
        extension: caller.extension,
        service: name,
        deviceId: use.deviceId,
        running: started.filesDigest,
        wanted: digest,
      });
      throw new ToolError(
        `The device service ${name} still runs its earlier files after a restart was asked for; the device's provider did not restart it. Ask the user to update the device's provider plugin, then retry.`,
      );
    }
    // audited only when this ensure started it: the service was stopped (no startedAt) or ran
    // other files just before, and runs with a new startedAt now; one row per start, also when
    // two replicas' calls both got here (the second finds the first one's process)
    if (started.state !== "running" || started.startedAt === raced.startedAt) return started;
    const rolled = raced.state === "running";
    await this.recordServiceStarted(call, use.deviceId, {
      extension: caller.extension,
      service: name,
      serviceId: providerSpec.name,
      deviceId: use.deviceId,
      argv,
      decision: record.decision,
      rule: record.rule,
      // a roll replaces a process running other files; a start follows a stopped service
      reason: rolled ? "files_changed" : "start",
      startedAt: started.startedAt,
      filesDigest: started.filesDigest ?? digest,
      ...(rolled && {
        replacedStartedAt: raced.startedAt,
        ...(raced.filesDigest !== undefined && { replacedFilesDigest: raced.filesDigest }),
      }),
    });
    return started;
  }

  /** The launch intent committed before provider I/O. Fence the observation separately. */
  @Transactional()
  private async recordServiceStarted(
    call: Pick<ToolCallContext, "orgId" | "accountId">,
    deviceId: string,
    detail: Record<string, unknown> & { serviceId: string; startedAt: string | null },
  ): Promise<void> {
    // the start's own row, written by whichever call saw it first (a check, then the insert: two
    // replicas reaching it in the same milliseconds may still both write)
    const seen = await this.db
      .selectFrom("audit_events")
      .select("id")
      .where("org_id", "=", call.orgId)
      .where("action", "=", "device.service_started")
      .where("target", "=", deviceId)
      .where(sql<string>`detail->>'serviceId'`, "=", detail.serviceId)
      .where(sql<string>`detail->>'startedAt'`, "=", detail.startedAt)
      // the start just happened: the (org_id, at) index keeps the range tiny
      .where("at", ">=", sql<Date>`now() - interval '10 minutes'`)
      .executeTakeFirst();
    if (seen !== undefined) return;
    await audit(this.db, {
      actorAccountId: call.accountId,
      orgId: call.orgId,
      action: "device.service_started",
      target: deviceId,
      detail,
    });
  }

  /**
   * Whether a roll of a running service onto `digest` is held now ({@link rollHeld}), logged
   * with the reason when it is.
   */
  private async holdRoll(
    caller: DeviceAccessCaller,
    use: SandboxUseContext,
    serviceId: string,
    name: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const held = await this.rollHeld(caller, use, serviceId, digest, signal);
    if (held === null) return false;
    this.log.info("device service roll deferred", {
      extension: caller.extension,
      service: name,
      deviceId: use.deviceId,
      reason: held,
    });
    return true;
  }

  /**
   * Why a running service on other files is kept for now, or null to roll it:
   * - the calling instance is being replaced or is not the one this replica runs now (it drains),
   *   or not the version the deployment has enabled (a replica that has not reloaded yet): its
   *   files are older, and rolling to them would flip the service back and forth;
   * - the service answers the roll check busy (a person controls it or a handoff waits), for at
   *   most {@link ROLL_HOLD_CAP_MS} after the first busy answer for these files (a Redis record
   *   with a TTL: a service that stays busy, a handoff nobody ends, never holds an upgrade for
   *   good).
   * A failed check (an older service, no answer) lets the roll go ahead.
   */
  private async rollHeld(
    caller: DeviceAccessCaller,
    use: SandboxUseContext,
    serviceId: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (caller.superseded?.() === true) return "superseded: the calling instance is draining";
    const sha = caller.sha256 ?? null;
    if (sha !== null) {
      const loaded = this.registry.current(caller.extension);
      if (loaded === undefined || (loaded.sha256 ?? null) !== sha)
        return "superseded: this replica runs another package of the extension";
      // deployment-wide: the extension's install record, not an org's data
      const row = await this.db
        .selectFrom("extension_installs")
        .select("sha256")
        .where("name", "=", caller.extension)
        .where("desired_state", "=", "enabled")
        .executeTakeFirst();
      if (row !== undefined && row.sha256 !== sha)
        return "stale: the deployment enabled another package of the extension";
    }
    try {
      // abort-any(rare): once per device service roll check
      const answer = await this.services.request(
        use,
        serviceId,
        new TextEncoder().encode(DEVICE_SERVICE_ROLL_CHECK),
        ROLL_CHECK_TIMEOUT_MS,
        AbortSignal.any([signal, AbortSignal.timeout(ROLL_CHECK_TIMEOUT_MS)]),
      );
      const check = parseRollCheck(answer);
      if (check.busy) {
        const key = `${ROLL_HOLD_PREFIX}${use.deviceId}:${serviceId}:${digest}`;
        const now = Date.now();
        // the first busy answer's time, kept by whichever replica wrote it first (HSETNX)
        if ((await this.redis.hsetnx(key, "first", String(now))) === 1)
          await this.redis.pexpire(key, ROLL_HOLD_CAP_MS * 2);
        const first = Number(await this.redis.hget(key, "first"));
        if (Number.isFinite(first) && now - first >= ROLL_HOLD_CAP_MS) {
          this.log.warn("device service roll no longer held by its busy answer", {
            extension: caller.extension,
            serviceId,
            deviceId: use.deviceId,
            heldMs: now - first,
            reason: check.reason,
          });
          return null;
        }
        return `busy: ${check.reason ?? "the service is in use"}`;
      }
    } catch (e) {
      if (signal.aborted) throw e;
      // an older service, a slow one: the roll goes ahead
    }
    return null;
  }

  /**
   * One request to the service's socket in the call's device. `ifRunning` (forced in a watcher's
   * call scope): only a running instance with the service running answers, else
   * `DeviceAccessError("not_running")`; nothing is resumed, started or bound.
   *
   * `at` is a tool call, or a viewer scope ({@link viewerRequest}): a plain
   * `{orgId, accountId, conversationId}` without the call's own fields.
   */
  async request(
    caller: DeviceAccessCaller,
    at: ToolCallContext | DeviceAccessScope,
    req: { service: string; body: Uint8Array; timeoutMs: number; ifRunning?: boolean },
  ): Promise<Uint8Array> {
    assertDeclared(caller, req.service);
    if (!isToolCall(at)) return this.viewerRequest(caller, at, req);
    const call = at;
    const service = req.service;
    assertCallOwner(call);
    const scope = callScopeOf(call) ?? attachCallScope(call);
    const browser = caller.extension === "browser" && service === "browser";
    const identity = browser ? liveCallIdentity(call) : undefined;
    // Browser's daemon acts on the live tool call only; a panel request is a viewer scope (5.1e
    // PR 3b'), never a call object's claim of ownership.
    if (browser && !identity)
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    const ifRunning = req.ifRunning === true || scope.watch === true || identity?.watch === true;
    const root =
      identity?.rootConversationId ??
      scope.facts?.rootConversationId ??
      (await this.rootOf(call.conversationId));
    const use = await this.callUse(call, root, scope, ifRunning);
    // from here the service may act: a timeout of this call never says nothing was sent
    scope.reached = true;
    try {
      return await this.services.request(
        use,
        deviceServiceId(caller.extension, service),
        req.body,
        req.timeoutMs,
        call.signal,
        {
          ifRunning,
          ...(identity && {
            browser: {
              orgId: use.orgId,
              deviceId: use.deviceId,
              conversationId: use.holderConversationId,
              accountId: call.accountId,
              caller,
              attended: identity.attended === true,
              activity: true,
              trusted: () =>
                use.orgId === call.orgId &&
                use.holderConversationId === call.conversationId &&
                liveCallIdentity(call) === identity,
            },
          }),
        },
      );
    } catch (e) {
      throw refusal(e, this.log);
    }
  }

  /**
   * A panel request (routes design, "Viewer request"; 5.1e PR 3b'): only in a unary route whose
   * verified viewer is exactly `at` (org, account, conversation, field by field), its binding live
   * and its session the account's; always `ifRunning`; the timeout cut to the route's remaining
   * device access budget. The same check in process and for a brokered isolated child: both reach
   * here with `caller.viewer` and `caller.routeDeadline` from the route. Anything else refuses
   * `not_owner`.
   */
  private async viewerRequest(
    caller: DeviceAccessCaller,
    at: DeviceAccessScope,
    req: { service: string; body: Uint8Array; timeoutMs: number },
  ): Promise<Uint8Array> {
    const notOwner = () => new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    const viewer = caller.viewer;
    const deadline = caller.routeDeadline;
    if (
      viewer == null ||
      deadline === undefined ||
      typeof at?.orgId !== "string" ||
      typeof at.accountId !== "string" ||
      typeof at.conversationId !== "string" ||
      viewer.orgId !== at.orgId ||
      viewer.accountId !== at.accountId ||
      viewer.conversationId !== at.conversationId
    )
      throw notOwner();
    const origin: DeviceAccessScope = {
      orgId: viewer.orgId,
      accountId: viewer.accountId,
      conversationId: viewer.conversationId,
    };
    const panel = await viewerBinding(this.redis, origin, caller.extension, viewer);
    if (!panel || !(await this.liveViewer(panel.sessionId, origin.accountId))) throw notOwner();
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new DeviceAccessError("not_running", ROUTE_BUDGET_SPENT_TEXT);
    const timeoutMs = Math.min(req.timeoutMs, remaining);
    const scope = newCallScope();
    const root = await this.rootOf(origin.conversationId);
    const use = await this.callUse(origin, root, scope, true);
    const browser = caller.extension === "browser" && req.service === "browser";
    // the route's own abort (the client left) and the cut timeout, whichever comes first
    const stop = linkSignals([caller.routeSignal]);
    stop.deadline(timeoutMs);
    try {
      return await this.services.request(
        use,
        deviceServiceId(caller.extension, req.service),
        req.body,
        timeoutMs,
        stop.signal,
        {
          ifRunning: true,
          ...(browser && {
            browser: {
              orgId: use.orgId,
              deviceId: use.deviceId,
              conversationId: use.holderConversationId,
              accountId: origin.accountId,
              caller,
              attended: false,
              activity: false,
              trusted: () =>
                use.orgId === origin.orgId &&
                use.holderConversationId === origin.conversationId &&
                panel.proofExp * 1000 > Date.now(),
            },
          }),
        },
      );
    } catch (e) {
      throw refusal(e, this.log);
    } finally {
      stop.dispose();
    }
  }

  /**
   * Records refused hosts with their layers in the call scope (synchronous: the pipeline reads it
   * once the handler returns) on the device this call's own `ctx.deviceAccess` calls resolved, if
   * any. A malformed entry (not a non-empty host with a known layer) is dropped; a host reported
   * again keeps its most restrictive layer, so a later report never makes it grantable.
   *
   * A loopback refusal (layer `address`, class `loopback`, a loopback grant host, an integer port
   * in 1–65535) of an extension declaring `permissions.deviceAccess.loopbackPorts` also lands as
   * the scope's `loopback` entry (the first such entry of the call wins), naming the service it
   * came from: `opts.service` when declared, else the extension's only declared service; with no
   * such service it does not. Every other port and class is dropped: the entry is an address host
   * like any other.
   */
  reportBlockedHosts(
    caller: DeviceAccessCaller,
    call: ToolCallContext,
    hosts: ServiceBlockedHost[],
    opts?: { url?: string; service?: string },
  ): void {
    assertCallOwner(call);
    const scope = callScopeOf(call) ?? attachCallScope(call);
    // a watcher's reports reach no call result: the resumed handler reports what it sees
    if (scope.watch === true) return;
    const valid = (Array.isArray(hosts) ? hosts : []).filter(
      (h): h is ServiceBlockedHost =>
        typeof h === "object" &&
        h !== null &&
        typeof h.host === "string" &&
        h.host.length > 0 &&
        BLOCK_LAYERS.includes(h.layer),
    );
    if (valid.length === 0) return;
    const url = typeof opts?.url === "string" && opts.url.length > 0 ? opts.url : null;
    if (scope.blocked === null)
      scope.blocked = { deviceId: scope.device, hosts: new Map(), url, loopback: null };
    else if (url !== null) scope.blocked.url = url;
    if (
      caller.extension === "browser" &&
      reportedService(caller, opts?.service) === "browser" &&
      !scope.blocked.privateDestination
    ) {
      for (const h of valid) {
        const candidate = browserDestination(h);
        if (candidate) {
          scope.blocked.privateDestination = candidate;
          break;
        }
      }
    }
    const seen = scope.blocked.hosts;
    for (const h of valid) {
      const key = serviceHostKey(h.host);
      const had = seen.get(key);
      seen.set(key, had === undefined ? h.layer : strongerLayer(had, h.layer));
    }
    if (scope.blocked.loopback !== null || !caller.loopbackPorts) return;
    const service = reportedService(caller, opts?.service);
    if (service === null) return;
    const entry = valid.find(
      (h) =>
        h.layer === "address" &&
        h.class === "loopback" &&
        isLoopbackGrantHost(h.host) &&
        Number.isInteger(h.port) &&
        (h.port as number) >= 1 &&
        (h.port as number) <= 65535,
    );
    if (entry === undefined) return;
    scope.blocked.loopback = {
      serviceId: deviceServiceId(caller.extension, service),
      host: entry.host,
      port: entry.port as number,
    };
  }

  /** Report the daemon's refusal in the currently executing, owner-bound tool scope. */
  requestSiteAccess(caller: DeviceAccessCaller, call: ToolCallContext, ask: SiteAccessAsk): void {
    assertCallOwner(call);
    assertSiteAccessCaller(caller, ask?.service);
    assertSiteAccessAction(ask.action, ask.origin);
    if (typeof ask.detail !== "string" || ask.detail.length === 0 || ask.detail.length > 20_000) {
      throw new DeviceAccessError(
        "invalid_request",
        "Describe the site action within 20,000 characters.",
      );
    }
    const scope = callScopeOf(call);
    if (scope?.facts === undefined || scope.watch || scope.device === null) return;
    scope.siteAccess = {
      service: ask.service,
      serviceId: deviceServiceId(caller.extension, ask.service),
      extension: caller.extension,
      deviceId: scope.device,
      origin: ask.origin,
      action: ask.action,
      detail: ask.detail,
    };
  }

  async siteGrants(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
  ): Promise<SiteGrantView[]> {
    const { d, key } = await this.siteGrantScope(caller, scope);
    if (
      (await this.unattendedTree(d)) ||
      !(await siteAccessInstallActive(this.db, caller.extension, caller.sha256 ?? null))
    )
      return [];
    return this.site.liveForRoot(key);
  }

  async revokeSiteGrant(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string; origin: string; action: SiteAccessAction },
  ): Promise<void> {
    assertSiteAccessAction(scope.action, scope.origin);
    const { key } = await this.siteGrantScope(caller, scope);
    await this.site.revoke({ ...key, origin: scope.origin, action: scope.action }, scope.accountId);
  }

  private async siteGrantScope(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
  ): Promise<{ d: ScopedDevice; key: SiteGrantScope }> {
    assertSiteAccessCaller(caller, scope.service);
    const d = await this.scopedDevice(caller, scope);
    return {
      d,
      key: {
        orgId: d.orgId,
        deviceId: d.deviceId,
        rootConversationId: d.rootConversationId,
        serviceId: deviceServiceId(caller.extension, scope.service),
      },
    };
  }

  /**
   * Grants the scope conversation's root a local port of its device for one service (the owner's
   * click in the panel, source `owner-panel`): owner only, refused with `loopback_unavailable`
   * when the device's outside-sandbox ceilings or its provider do not allow it now
   * (`loopbackRefusal`). The record is written in its own transaction
   * (`LoopbackGrants.grantIn`, which owes the refresh); the running service then gets the live set
   * at once, best effort (the owed refresh job is the backstop).
   */
  async grantLoopbackPort(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string; port: number },
  ): Promise<LoopbackGrantView> {
    const { d, key } = await this.loopbackKey(caller, scope, scope.port);
    const unavailable = (why: string) =>
      new DeviceAccessError(
        "loopback_unavailable",
        `Port ${scope.port} on the device cannot be opened to the device service ${scope.service}: ${why}.`,
      );
    // a panel click never happens inside a run's execution: a tool step granting itself a port
    // as the owner's panel is refused (its refusal reported with reportBlockedHosts asks instead)
    if (currentExecutionClaim() !== undefined)
      throw unavailable(
        "a tool call cannot grant a local port as the owner's panel; report the refused port with ctx.deviceAccess.reportBlockedHosts so the conversation's permission profile decides",
      );
    // the kernel's own record of the tree's origin: an automation's conversation, or a run of an
    // automation active in it now, has no one to grant a port (the ask's unattended refusal)
    if (await this.unattendedTree(d)) throw unavailable(LOOPBACK_UNATTENDED_WHY);
    // the ceilings previewCall gives an attended call, read before the grant's transaction
    // (`LoopbackGrants.refusalNow`: a ceiling switched off meanwhile is revoked by the refresh)
    const why = await this.loopback.refusalNow(d.orgId, d.deviceId);
    if (why !== null) throw unavailable(why);
    let row: LoopbackGrantRow;
    try {
      row = await this.grantInTx(key, scope.accountId);
    } catch (e) {
      // the conversation was deleted meanwhile
      if (e instanceof ApiError && e.code === "conversation.not_found")
        throw new DeviceAccessError("no_device", "The conversation does not exist.", { cause: e });
      throw e;
    }
    await this.refreshLoopback(d, key.serviceId, caller, scope);
    // the agent's pending ask for the same port is the owner's decision now: its call runs again
    try {
      const { failed } = await this.approvals.settleLoopbackAsks(d.orgId, scope.accountId, key);
      for (const f of failed)
        this.log.warn("a pending loopback ask not settled after a panel grant", {
          deviceId: d.deviceId,
          serviceId: key.serviceId,
          approvalId: f.approvalId,
          err: f.err,
        });
    } catch (err) {
      this.log.warn("pending loopback asks not settled after a panel grant", {
        deviceId: d.deviceId,
        serviceId: key.serviceId,
        err,
      });
    }
    return viewOf(row);
  }

  /**
   * Revokes the scope conversation root's grant of the port to the service (owner only); nothing
   * to revoke succeeds. The running service then gets the live set at once, best effort (the
   * owed refresh job is the backstop).
   */
  async revokeLoopbackPort(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string; port: number },
  ): Promise<void> {
    const { d, key } = await this.loopbackKey(caller, scope, scope.port);
    if (await this.loopback.revoke(key, scope.accountId))
      await this.refreshLoopback(d, key.serviceId, caller, scope);
  }

  /**
   * The live grants of the service held by the scope conversation's root (owner only), by port.
   * None while the tree is unattended ({@link unattendedTree}): a grant the person made is never an
   * unattended run's, so the browser's per-tab check refuses that tab (the grants stay live).
   */
  async loopbackPorts(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
  ): Promise<LoopbackGrantView[]> {
    const { d, key } = await this.loopbackKey(caller, scope, null);
    if (await this.unattendedTree(d)) return [];
    const rows = await this.loopback.liveForRoot(
      d.orgId,
      d.deviceId,
      key.serviceId,
      d.rootConversationId,
    );
    return rows.map(viewOf);
  }

  /**
   * A listing lookup compared inside the backend (5.1e PR 3a, routes design "The backend compares
   * inside the lookup"). It resolves the actual key for the expectation's conversation as
   * {@link loopbackPorts} does: the owner is verified by `scopedDevice`, which refuses another
   * account. It compares org, exact conversation, root, device and qualified service with
   * `expected` before it reads rows or answers an unattended tree's empty list. A mismatch refuses:
   * the lookup never follows a replacement.
   */
  async loopbackListing(
    caller: DeviceAccessCaller,
    expected: LoopbackListingKey,
    service: string,
  ): Promise<{ key: LoopbackListingKey; unattended: boolean; views: LoopbackGrantView[] }> {
    const { d, key } = await this.loopbackKey(
      caller,
      {
        orgId: expected.orgId,
        accountId: expected.ownerAccountId,
        conversationId: expected.conversationId,
        service,
      },
      null,
    );
    const actual: LoopbackListingKey = {
      orgId: d.orgId,
      // copied from the expectation only because scopedDevice (via loopbackKey, with
      // `accountId: expected.ownerAccountId`) has already refused `not_owner` for any other owner
      ownerAccountId: expected.ownerAccountId,
      conversationId: d.conversationId,
      rootConversationId: d.rootConversationId,
      deviceId: d.deviceId,
      serviceId: key.serviceId,
    };
    if (
      actual.orgId !== expected.orgId ||
      actual.conversationId !== expected.conversationId ||
      actual.rootConversationId !== expected.rootConversationId ||
      actual.deviceId !== expected.deviceId ||
      actual.serviceId !== expected.serviceId
    )
      throw new DeviceAccessError("invalid_request", "The listing's binding no longer holds.");
    const unattended = await this.unattendedTree(d);
    const views = unattended
      ? []
      : (
          await this.loopback.liveForRoot(d.orgId, d.deviceId, key.serviceId, d.rootConversationId)
        ).map(viewOf);
    return { key: actual, unattended, views };
  }

  /**
   * The provider `name` as this replica has it loaded now, `plugin@version`, or undefined when it
   * is neither registered in process nor a loaded extension (5.1e PR 3a, #2271 F1). Synchronous:
   * a listing checks it in the same job as its publish.
   */
  loadedProvider(name: string): string | undefined {
    const entry = this.providers.forDevice(name);
    return entry && `${entry.plugin}@${entry.version}`;
  }

  /**
   * The keys a listing's change history reads (5.1e PR 3a): the conversation chain from the scope
   * up to the root, and the bound device's provider (null when the device is gone or has none).
   */
  async listingHistoryScope(binding: {
    orgId: string;
    conversationId: string;
    deviceId: string;
  }): Promise<{ chain: string[]; provider: string | null }> {
    const chain = await ancestryOf(this.db, binding.conversationId);
    const device = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("id", "=", binding.deviceId)
      .where("org_id", "=", binding.orgId)
      .executeTakeFirst();
    return { chain, provider: device?.provider ?? null };
  }

  /**
   * What a listing host reads at every use (5.1e PR 3a): the conversation's org, owner and root, the
   * root's owner and bound device, and whether the tree runs unattended. Missing rows read as
   * undefined; another org's conversation reads as missing.
   */
  async listingLive(binding: { orgId: string; conversationId: string }): Promise<{
    conversation: { orgId: string; accountId: string; rootConversationId: string } | undefined;
    root: { accountId: string; deviceId: string | null } | undefined;
    unattended: boolean;
  }> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["org_id", "account_id"])
      .where("id", "=", binding.conversationId)
      .where("org_id", "=", binding.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (conv === undefined) return { conversation: undefined, root: undefined, unattended: false };
    const rootConversationId = await this.rootOf(binding.conversationId);
    const root = await this.db
      .selectFrom("conversations")
      .select(["account_id", "device_id"])
      .where("id", "=", rootConversationId)
      .where("org_id", "=", binding.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    const unattended = await this.unattendedTree({
      orgId: binding.orgId,
      conversationId: binding.conversationId,
      rootConversationId,
      deviceId: root?.device_id ?? "",
      provider: "",
    });
    return {
      conversation: { orgId: conv.org_id, accountId: conv.account_id, rootConversationId },
      root: root && { accountId: root.account_id, deviceId: root.device_id },
      unattended,
    };
  }

  /**
   * The checks every loopback call makes (the extension declares loopback ports and the service,
   * the port is one, the account owns the conversation and its personal device) and the grant key
   * under the conversation's root (`port` 0 for a listing).
   */
  private async loopbackKey(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
    port: number | null,
  ): Promise<{ d: ScopedDevice; key: LoopbackGrantKey }> {
    if (!caller.loopbackPorts)
      throw new DeviceAccessError(
        "loopback_not_declared",
        "This extension does not declare permissions.deviceAccess.loopbackPorts.",
      );
    assertDeclared(caller, scope.service);
    if (port !== null && !(Number.isInteger(port) && port >= 1 && port <= 65535))
      throw new DeviceAccessError(
        "invalid_request",
        `${String(port)} is not a port: a loopback port is an integer from 1 to 65535.`,
      );
    const d = await this.scopedDevice(caller, scope);
    return {
      d,
      key: {
        orgId: d.orgId,
        deviceId: d.deviceId,
        serviceId: deviceServiceId(caller.extension, scope.service),
        rootConversationId: d.rootConversationId,
        port: port ?? 0,
      },
    };
  }

  /**
   * Whether the scope's tree is unattended now, by the kernel's own records: its root is an
   * automation's conversation (`automation_id`), or a run of the scope conversation or its root
   * that has not ended serves an automation run with no person joined (`unattendedRunOf`; a trial
   * run is attended).
   */
  private async unattendedTree(d: ScopedDevice): Promise<boolean> {
    const root = await this.db
      .selectFrom("conversations")
      .select("automation_id")
      .where("id", "=", d.rootConversationId)
      .where("org_id", "=", d.orgId)
      .executeTakeFirst();
    if (root?.automation_id != null) return true;
    const runs = await this.db
      .selectFrom("runs as r")
      .innerJoin("conversations as c", "c.id", "r.conversation_id")
      .select("r.id")
      .where("c.org_id", "=", d.orgId)
      .where("r.conversation_id", "in", [d.conversationId, d.rootConversationId])
      .where("r.status", "in", ["queued", "running", "waiting"])
      .where("r.automation_run_id", "is not", null)
      .execute();
    for (const r of runs) {
      const run = await unattendedRunOf(this.db, this.config, d.orgId, r.id);
      if (run !== null && !run.trial) return true;
    }
    return false;
  }

  /**
   * The grant in a transaction of its own. `grantIn` locks the root conversation first, so nothing
   * here locks rows the conversation deletion path locks after the conversation.
   */
  @Transactional()
  private grantInTx(key: LoopbackGrantKey, accountId: string): Promise<LoopbackGrantRow> {
    return this.loopback.grantIn(key, { source: "owner-panel", actorAccountId: accountId });
  }

  /** Sends the service's live set now when it runs (best effort, logged on failure). */
  /**
   * The refresh acts for the person only as the route's verified viewer (`caller.viewer`, from the
   * route, passed explicitly) when it is exactly the panel scope (org, account, conversation, field
   * by field). It reaches nothing but this `ifRunning` reapply (`DeviceServices.refreshLoopback`
   * forces it). Without that viewer it carries no authority: an isolated point refuses it, and the
   * owed refresh job (the `loopbackRefresh` entry) is the backstop.
   */
  private async refreshLoopback(
    d: ScopedDevice,
    serviceId: string,
    caller: Pick<DeviceAccessCaller, "viewer" | "routeDeadline">,
    scope: DeviceAccessScope,
  ): Promise<void> {
    const routeDeadline = caller.routeDeadline;
    // under a route deadline the refresh never outlasts its share of the route budget, and ends
    // early enough for the committed change to answer
    const ms =
      routeDeadline === undefined
        ? REFRESH_TIMEOUT_MS
        : Math.max(
            1,
            Math.min(
              ROUTE_REFRESH_TIMEOUT_MS,
              Math.floor(routeDeadline - performance.now()) - ROUTE_ANSWER_MARGIN_MS,
            ),
          );
    const viewer = caller.viewer;
    const panel =
      viewer != null &&
      viewer.orgId === scope.orgId &&
      viewer.accountId === scope.accountId &&
      viewer.conversationId === scope.conversationId
        ? panelRefreshAuthority({
            accountId: viewer.accountId,
            conversationId: viewer.conversationId,
          })
        : undefined;
    try {
      await this.services.refreshLoopback(
        d.orgId,
        d.deviceId,
        serviceId,
        AbortSignal.timeout(ms),
        panel,
      );
    } catch (err) {
      this.log.warn("device service not refreshed after a loopback grant change", {
        deviceId: d.deviceId,
        serviceId,
        err,
      });
    }
  }

  /** A single-use viewer ticket for the service (the person's panel opens `url`). */
  async streamTicket(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
  ): Promise<{ url: string; expiresAt: string }> {
    const { url, expiresAt } = await this.mintTicket(scope, scope.service, caller);
    return { url, expiresAt };
  }

  /**
   * Mints a viewer ticket: `capk:device-stream-ticket:<id>` for
   * {@link DEVICE_STREAM_TICKET_TTL_SECONDS} seconds, taken once ({@link takeTicket}). Refused
   * unless the account owns the conversation and its personal device, and the device's provider
   * can open streams.
   */
  async mintTicket(
    scope: DeviceAccessScope,
    service: string,
    caller: DeviceAccessCaller,
  ): Promise<{ id: string; url: string; expiresAt: string }> {
    assertDeclared(caller, service);
    const d = await this.scopedDevice(caller, scope);
    if (!this.providers.forDevice(d.provider)?.impl.openStream)
      throw new DeviceAccessError(
        "capability_missing",
        "This device's provider cannot open streams to device services; choose a device on a provider that supports them.",
      );
    const id = randomBytes(24).toString("base64url");
    const projectReach = await this.services.projectReachCeiling(d.orgId, d.deviceId);
    const bound = await viewerBinding(this.redis, scope, caller.extension, caller.viewer);
    if (!bound || !(await this.liveViewer(bound.sessionId, scope.accountId)))
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    const now = Date.now();
    const expiresAt = Math.min(
      now + DEVICE_STREAM_TICKET_TTL_SECONDS * 1000,
      bound.proofExp * 1000,
    );
    if (expiresAt <= now) throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    const route =
      deviceServiceId(caller.extension, service) === BROWSER_SERVICE &&
      d.provider === "device-local"
        ? await this.services.checkBrowserViewer({
            orgId: d.orgId,
            deviceId: d.deviceId,
            accountId: scope.accountId,
            conversationId: d.conversationId,
          })
        : undefined;
    const record: DeviceStreamTicket = {
      ...(route && { browserScopeId: route.scopeId }),
      ...bound,
      orgId: d.orgId,
      accountId: scope.accountId,
      conversationId: d.conversationId,
      rootConversationId: d.rootConversationId,
      deviceId: d.deviceId,
      providerName: d.provider,
      ...(projectReach !== "machine" && { projectReach }),
      service,
      extension: caller.extension,
    };
    await this.redis.set(
      `${DEVICE_STREAM_TICKET_PREFIX}${id}`,
      JSON.stringify(record),
      "PXAT",
      expiresAt,
    );
    const base = (this.config.get().http.publicUrl ?? "").replace(/\/+$/, "");
    return {
      id,
      url: `${base}/device/stream?ticket=${id}`,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private async liveViewer(sessionId: string, accountId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("sessions")
      .innerJoin("accounts", "accounts.id", "sessions.account_id")
      .select("sessions.id")
      .where("sessions.id", "=", sessionId)
      .where("sessions.account_id", "=", accountId)
      .where("accounts.status", "=", "active")
      .where("sessions.revoked_at", "is", null)
      .where("sessions.expires_at", ">", sql<Date>`now()`)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** Compare the signature pinned by the issuing kernel before consuming. A bad proof burns no ticket. */
  async takeTicket(id: string, proof: string): Promise<DeviceStreamTicket | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(proof)) return null;
    const key = DEVICE_STREAM_TICKET_PREFIX + id;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    const r = JSON.parse(raw) as DeviceStreamTicket;
    if (
      !Number.isSafeInteger(r?.proofExp) ||
      r.proofExp * 1000 <= Date.now() ||
      typeof r.proofHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(r.proofHash) ||
      !timingSafeEqual(Buffer.from(proofDigest(proof)), Buffer.from(r.proofHash)) ||
      !(await this.liveViewer(r.sessionId, r.accountId))
    )
      return null;
    // Concurrent upgrades may have checked the same record. Only one can remove that exact value.
    const taken = await this.redis.eval(
      "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
      1,
      key,
      raw,
    );
    return taken === 1 ? r : null;
  }

  /**
   * Whether a taken viewer ticket's record still stands when its viewer opens (the checks of
   * {@link mintTicket} again, binding nothing): the conversation live and owned by the record's
   * account, its current tree root the record's root, its device still the record's device on the record's provider and the account's
   * own, the record's extension still enabled in the org and its approved manifest as loaded now
   * (not the record's copy) still declaring the service in `permissions.deviceAccess.services`.
   * False when any of that no longer holds; other failures (the database) are thrown.
   */
  async ticketStands(t: DeviceStreamTicket): Promise<boolean> {
    return (await this.ticketCheck(t)) === "stands";
  }

  /**
   * {@link ticketStands} with the reason when it does not: `provider_off` when the device's
   * provider is no longer usable in the org (switched off, or no provider), `revoked` for
   * everything else (the conversation, its owner or device, the extension or its declared
   * services). An open viewer re-checks with it while it lives. Other failures are thrown.
   */
  async ticketCheck(
    t: DeviceStreamTicket,
    activity = false,
  ): Promise<"stands" | "revoked" | "provider_off"> {
    if (!(await this.liveViewer(t.sessionId, t.accountId))) return "revoked";
    const declared =
      this.registry.current(t.extension)?.permissions.permissions.deviceAccess?.services ?? [];
    if (!declared.includes(t.service)) return "revoked";
    try {
      const d = await this.scopedDevice(
        { extension: t.extension, services: [t.service], loopbackPorts: false },
        { orgId: t.orgId, accountId: t.accountId, conversationId: t.conversationId },
      );
      if (
        d.orgId !== t.orgId ||
        d.rootConversationId !== t.rootConversationId ||
        d.deviceId !== t.deviceId ||
        d.provider !== t.providerName
      )
        return "revoked";
      const currentReach = await this.services.projectReachCeiling(d.orgId, d.deviceId);
      const ticketReach = t.projectReach ?? "machine";
      if (narrowerProjectReach(currentReach, ticketReach) !== ticketReach) return "revoked";
      if (
        deviceServiceId(t.extension, t.service) === BROWSER_SERVICE &&
        d.provider === "device-local"
      ) {
        const route = await this.services.checkBrowserViewer(t, t.browserScopeId, activity);
        if (route?.scopeId !== t.browserScopeId) return "revoked";
      }
      return "stands";
    } catch (e) {
      if (e instanceof DeviceAccessError)
        return e.code === "provider_unavailable" ? "provider_off" : "revoked";
      throw e;
    }
  }

  /** A panel can report a blocked host, but cannot change the public network policy. */
  async addNetworkHosts(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { hosts: string[] },
  ): Promise<void> {
    const wildcard = scope.hosts.find((h) => typeof h !== "string" || h.includes("*"));
    if (wildcard !== undefined)
      throw new TypeError(
        `${String(wildcard)} is not an exact host name: ctx.deviceAccess.addNetworkHosts takes exact host names only (no "*." wildcard).`,
      );
    await this.scopedDevice(caller, scope);
    throw new ApiError(
      "device.network_not_allowed",
      "Public network access cannot be changed from a conversation. Ask an administrator to review the network policy.",
    );
  }

  /**
   * Answers the pending question of tool call `callId` in conversation `handoffConversationId`
   * with `{ done }`, under the questions' own rules (only the run's starter answers, the form
   * validates the answer); only a question one of this extension's tools raised, and only in the
   * scope conversation or one of its sub-agent descendants (the root's panel answers a
   * sub-agent's handoff; a call id is unique only within a run). Anything else is
   * `question.not_found`, without telling whether such a question exists elsewhere.
   */
  async answerHandoff(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { callId: string; handoffConversationId: string; done: boolean },
  ): Promise<void> {
    const d = await this.scopedDevice(caller, scope);
    const notFound = () =>
      new ApiError(
        "question.not_found",
        `No pending question of tool call ${scope.callId} in this conversation`,
      );
    if (!(await this.isSelfOrDescendant(d.orgId, d.conversationId, scope.handoffConversationId)))
      throw notFound();
    const q = await this.db
      .selectFrom("questions")
      .select(["id", "spec"])
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", scope.handoffConversationId)
      .where("call_id", "=", scope.callId)
      .where("status", "=", "pending")
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    if (q === undefined) throw notFound();
    const key = (q.spec as { toolKey?: unknown } | null)?.toolKey;
    const parsed = typeof key === "string" ? parseToolKey(key) : null;
    if (parsed?.kind !== "extension" || parsed.plugin !== caller.extension)
      throw new ApiError(
        "question.not_found",
        `No pending question of tool call ${scope.callId} of ${caller.extension} in this conversation`,
      );
    await this.questions.answer(q.id, scope.accountId, { done: scope.done }, d.orgId);
  }

  /**
   * Whether `id` is `ancestorId` itself or a live conversation below it: walks `id`'s parent links
   * up, every row in org `orgId` and not deleted, at most 16 levels (far above
   * `subagents.maxDepth`'s bound of 5, so a corrupt parent chain cannot loop forever).
   */
  private async isSelfOrDescendant(
    orgId: string,
    ancestorId: string,
    id: string,
  ): Promise<boolean> {
    let current = id;
    for (let i = 0; i <= 16; i++) {
      if (current === ancestorId) return true;
      const row = await this.db
        .selectFrom("conversations")
        .select("parent_conversation_id")
        .where("id", "=", current)
        .where("org_id", "=", orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (!row?.parent_conversation_id) return false;
      current = row.parent_conversation_id;
    }
    return false;
  }

  /** The use of the call's device (bound now when the conversation has none yet, as tools do). */
  private async callUse(
    call: DeviceAccessScope,
    rootConversationId: string,
    scope: CallScope,
    ifRunning = false,
  ): Promise<SandboxUseContext> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["account_id", "device_id"])
      .where("id", "=", rootConversationId)
      .where("org_id", "=", call.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (conv === undefined)
      throw new DeviceAccessError("no_device", "The conversation has no device to run in.");
    // the trigger account must own the conversation itself, not only by the call's word
    if (conv.account_id !== call.accountId)
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    // a watcher binds nothing: an unbound conversation has nothing running (browser long waits
    // spec §5.3)
    // nor does an ifRunning request (a panel's above all): a click never picks the tree's device
    // (#2275 F2)
    if ((scope.watch === true || ifRunning) && conv.device_id === null)
      throw new DeviceAccessError(
        "not_running",
        "The conversation has no device; nothing was bound, resumed or started.",
      );
    let deviceId: string;
    try {
      deviceId = await this.devices.forTool(call.orgId, rootConversationId);
    } catch (e) {
      throw refusal(e, this.log);
    }
    scope.device = deviceId;
    return {
      orgId: call.orgId,
      deviceId,
      holderConversationId: call.conversationId,
      actor: { accountId: call.accountId, conversationId: call.conversationId },
      // the kernel-verified tool call of the conversation's own account (checked above)
      authority: toolCallAuthority(call),
    };
  }

  /**
   * The device of a scope-based call: the conversation live, the account its owner, the
   * extension enabled in its org, its (root) conversation bound to a personal device the account
   * may use now. Binds nothing.
   */
  private async scopedDevice(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope,
  ): Promise<ScopedDevice> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["org_id", "account_id"])
      .where("id", "=", scope.conversationId)
      .where("org_id", "=", scope.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    // another org's conversation reads as missing (no probing across orgs)
    if (conv === undefined)
      throw new DeviceAccessError("no_device", "The conversation does not exist.");
    if (conv.account_id !== scope.accountId)
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    if (!(await isExtensionEnabled(this.db, conv.org_id, caller.extension)))
      throw new DeviceAccessError(
        "capability_missing",
        `The extension ${caller.extension} is not enabled in the conversation's organization.`,
      );
    const rootConversationId = await this.rootOf(scope.conversationId);
    const root = await this.db
      .selectFrom("conversations")
      .select(["account_id", "device_id"])
      .where("id", "=", rootConversationId)
      .where("org_id", "=", conv.org_id)
      .executeTakeFirst();
    if (root === undefined || root.account_id !== scope.accountId)
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    if (root.device_id === null)
      throw new DeviceAccessError("no_device", "The conversation has no device yet.");
    let usable: { id: string; provider: string };
    try {
      usable = await this.access.usable(conv.org_id, scope.accountId, root.device_id);
    } catch (e) {
      // the device bound to the owner's conversation is not theirs to use: someone else's
      if (e instanceof ApiError && e.code === "device.not_found")
        throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT, { cause: e });
      throw refusal(e, this.log);
    }
    return {
      orgId: conv.org_id,
      conversationId: scope.conversationId,
      rootConversationId,
      deviceId: usable.id,
      provider: usable.provider,
    };
  }

  private rootOf(conversationId: string): Promise<string> {
    return rootConversationOf(this.db, conversationId);
  }
}

/** A grant record as the extension sees it. */
function viewOf(row: LoopbackGrantRow): LoopbackGrantView {
  return {
    port: row.port,
    source: row.source,
    expiresAt: row.expiresAt,
    database: isDatabasePort(row.port),
  };
}

/**
 * The declared service a report came from: `named` when the caller declares it, the caller's only
 * service when it names none, else null.
 */
function reportedService(caller: DeviceAccessCaller, named: string | undefined): string | null {
  // host services have no sandbox network: never a loopback grant's service
  const sandboxed = caller.services.filter((s) => !(caller.hostServices ?? []).includes(s));
  if (named !== undefined) return sandboxed.includes(named) ? named : null;
  return sandboxed.length === 1 ? (sandboxed[0] as string) : null;
}

/** A provider's status under the extension's own service name (the provider names the id). */
function asNamed(status: DeviceServiceStatus, name: string): DeviceServiceStatus {
  return { ...status, name };
}

function assertDeclared(caller: DeviceAccessCaller, service: string): void {
  // a host service is reached only through the host methods and their admission
  if ((caller.hostServices ?? []).includes(service))
    throw new DeviceAccessError(
      "host_not_declared",
      `The device service ${JSON.stringify(service)} is a host service of ${caller.extension}: use ensureHostService, hostRequest and stopHostService.`,
    );
  if (!caller.services.includes(service))
    throw new DeviceAccessError(
      "service_not_declared",
      `The device service ${JSON.stringify(service)} is not declared in permissions.deviceAccess.services of ${caller.extension}.`,
    );
}

/** What the ordinary service path refuses a host spec with. */
export function hostSpecRefused(name: string): DeviceAccessError {
  return new DeviceAccessError(
    "host_not_declared",
    `The device service spec ${JSON.stringify(name)} sets host: a host service starts only through ensureHostService.`,
  );
}

function assertSiteAccessCaller(caller: DeviceAccessCaller, service: string): void {
  if (caller.siteAccess !== true || caller.superseded?.()) {
    throw new DeviceAccessError(
      "site_access_not_declared",
      "This extension does not have an active site access permission.",
    );
  }
  assertDeclared(caller, service);
}

/** A tool call context, not a viewer scope ({@link isToolCallShape}). */
function isToolCall(at: ToolCallContext | DeviceAccessScope): at is ToolCallContext {
  return isToolCallShape(at);
}

const ROUTE_BUDGET_SPENT_TEXT =
  "The route's device access time is spent; nothing was sent. Load the panel again.";

function assertCallOwner(call: ToolCallContext): void {
  if (call.ownerAccountId === undefined || call.accountId !== call.ownerAccountId)
    throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
}

/**
 * This module's request-borne owner authority: the owner's panel refresh, as the route's verified viewer (forced `ifRunning`). Its calls are pinned by
 * `device-call-authority-callers.test.ts`; a job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function panelRefreshAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}

/**
 * This module's request-borne owner authority: an extension's live, kernel-verified tool call. Its calls are pinned by
 * `device-call-authority-callers.test.ts`; a job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function toolCallAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}

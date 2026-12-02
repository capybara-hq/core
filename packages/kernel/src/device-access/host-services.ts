import {
  DeviceAccessError,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  deviceServiceFilesDigest,
  deviceServiceId,
  type Logger,
  type PersonalDeviceView,
  type SandboxHandle,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { DeviceAccess } from "../devices/access.js";
import { ConversationDevices } from "../devices/conversation-devices.js";
import { DevicesService } from "../devices/devices.service.js";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { rootConversationOf } from "../runtime/subagents/child.js";
import { assertServiceSpec, nameOnlySpec } from "../sandbox/device-services.js";
import { DeviceProviders, servesDialIn } from "../sandbox/providers.js";
import { type DeviceServiceMethods, SandboxService } from "../sandbox/sandbox.service.js";
import type { SandboxUseContext } from "../sandbox/use-context.js";
import { mapSandboxError } from "../tools/builtins/sandbox/common.js";
import { attachCallScope, callScopeOf, whileDeviceStarting } from "../tools/call-scope.js";
import type { DeviceAccessCaller } from "./device-access.service.js";
import { HostServiceGate } from "./host-gate.js";
import type { HostServicesStopJobData } from "./host-service-stop.js";

/** The audit action of a host service start (local agents spec, call 4). */
export const HOST_SERVICE_STARTED_ACTION = "device.host_service.started";

/** What a tool call by anyone but the conversation's owner is refused with. */
export const HOST_NOT_OWNER_TEXT =
  "Host services only run for the conversation's owner, on their own personal device.";

/**
 * The holder of a person-scoped use of the device (a page action before any conversation): no
 * conversation holds it, and the use is silent (nothing it causes is marked seen).
 */
const PERSON_SCOPE_HOLDER = "device-owner";

/** The budget of a person-scoped ensure or stop (no tool call signal bounds it). */
const PERSON_SCOPE_TIMEOUT_MS = 120_000;
/** What a person-scoped request adds to its own `timeoutMs` (the device's round trip). */
const PERSON_REQUEST_SLACK_MS = 30_000;
/** The budget of one device's stop in {@link HostServiceAccess.stopForExtension}. */
const STOP_JOB_DEVICE_TIMEOUT_MS = 60_000;

/** The person, device and use a host service call was admitted for. */
interface Admitted {
  orgId: string;
  accountId: string;
  deviceId: string;
  use: SandboxUseContext;
  signal: AbortSignal;
  /** The tool call it came from, if any. */
  call: ToolCallContext | null;
  /** Whether the host gate is checked on the device before each provider call. */
  gate: boolean;
}

const isToolCall = (at: ToolCallContext | DevicePersonScope): at is ToolCallContext =>
  typeof (at as Partial<ToolCallContext>).callId === "string";

/**
 * Host device services (local agents spec, Part 1): a service of a platform-trusted extension that
 * runs on its owner's personal machine outside the device sandbox, with the machine user's rights.
 * Admission, in this order, each refusal a `DeviceAccessError`:
 * 1. `host_not_declared`: the service is not in the approved manifest's
 *    `permissions.deviceAccess.hostServices`, a start's spec is not `host: true`, or the extension
 *    came from an org-owned catalog item (org uploads with code are refused at import; this is the
 *    backstop);
 * 2. `capability_missing`: the extension is not enabled in the org;
 * 3. `not_owner`: a tool call whose trigger account is not the conversation's owner (calls act for
 *    the owner, unattended runs included);
 * 4. `not_personal_device`: the device is not a live personal device of the person served by a
 *    dial-in provider (a machine of theirs);
 * 5. `host_gate_closed`: {@link HostServiceGate} (running outside the sandbox is off for the
 *    device);
 * 6. `host_consent_missing`: the machine's owner has not allowed these files of the service on the
 *    machine (`capybara-device services allow <extension>.<service>`), reported by the provider.
 * A start passes no command review: the on-machine consent to the exact files is the check, and
 * each new process is audited {@link HOST_SERVICE_STARTED_ACTION}. A tool call works on its
 * conversation's device; a person scope (before a conversation exists) names the device. The
 * provider gets each service by its id (`<extension>.<name>`). Every call goes through the
 * device's use ({@link SandboxService.withDeviceServices}: the instance is resumed, the lease and
 * fencing apply), silently: a host service's lifetime is not the sandbox's, the machine keeps it
 * across suspension.
 */
@Injectable()
export class HostServiceAccess {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(SandboxService)
    private readonly sandbox: Pick<SandboxService, "withDeviceServices">,
    @Inject(ConversationDevices)
    private readonly conversations: Pick<ConversationDevices, "forTool">,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    @Inject(DevicesService) private readonly devices: Pick<DevicesService, "list">,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(HostServiceGate) private readonly gate: Pick<HostServiceGate, "refusal">,
    @Inject(KERNEL_LOGGER) private readonly log: Logger,
  ) {}

  private get db() {
    return this.kdb.db;
  }

  /**
   * Starts the host service on the person's machine, or finds it running on these files. A
   * service running other files (the extension was upgraded) is started again on the spec's
   * files, which needs the owner's consent to them again. A start that made a new process writes
   * one {@link HOST_SERVICE_STARTED_ACTION} audit row (two replicas' calls finding the same new
   * process write it once).
   */
  async ensure(
    caller: DeviceAccessCaller,
    at: ToolCallContext | DevicePersonScope,
    spec: DeviceServiceSpec,
  ): Promise<DeviceServiceStatus> {
    const name = spec.name;
    await this.assertDeclared(caller, name);
    if (spec.host !== true)
      throw new DeviceAccessError(
        "host_not_declared",
        `The device service spec ${JSON.stringify(name)} is not a host service spec: set host: true.`,
      );
    if (spec.env !== undefined)
      throw new DeviceAccessError(
        "invalid_request",
        `The host service ${name} must not set env: a host service runs with the machine user's login environment.`,
      );
    const id = deviceServiceId(caller.extension, name);
    const providerSpec: DeviceServiceSpec = { ...spec, name: id };
    assertServiceSpec(providerSpec);
    if (isToolCall(at) && callScopeOf(at)?.watch === true)
      throw new Error(
        `plugin ${caller.extension}: ctx.deviceAccess.ensureHostService is not allowed in a tool watcher; a watcher's requests only reach a running service`,
      );
    const start = async (): Promise<DeviceServiceStatus> => {
      const a = await this.admit(caller, at, { gate: true });
      const digest = deviceServiceFilesDigest(spec.files);
      const found = await this.onDevice(caller, name, a, (h, p, sig) =>
        ensureOf(p)(h, nameOnlySpec(id), sig, { ifRunning: true }),
      );
      if (
        found.state === "running" &&
        (found.filesDigest === undefined || found.filesDigest === digest)
      )
        return { ...found, name };
      const started = await this.onDevice(caller, name, a, (h, p, sig) =>
        ensureOf(p)(h, providerSpec, sig),
      );
      if (started.state === "running" && started.startedAt !== found.startedAt)
        await this.auditStart(caller, a, name, id, digest, started);
      return { ...started, name };
    };
    return isToolCall(at) ? whileDeviceStarting(at, start) : start();
  }

  /**
   * One request to the host service. `ifRunning` (forced in a watcher's call scope): a service
   * that is not running is refused `not_running` and nothing is started.
   */
  async request(
    caller: DeviceAccessCaller,
    at: ToolCallContext | DevicePersonScope,
    req: { service: string; body: Uint8Array; timeoutMs: number; ifRunning?: boolean },
  ): Promise<Uint8Array> {
    await this.assertDeclared(caller, req.service);
    const id = deviceServiceId(caller.extension, req.service);
    const scope = isToolCall(at) ? (callScopeOf(at) ?? attachCallScope(at)) : null;
    const ifRunning = req.ifRunning === true || scope?.watch === true;
    const a = await this.admit(caller, at, {
      gate: true,
      timeoutMs: req.timeoutMs + PERSON_REQUEST_SLACK_MS,
    });
    if (ifRunning) {
      const st = await this.onDevice(caller, req.service, a, (h, p, sig) =>
        ensureOf(p)(h, nameOnlySpec(id), sig, { ifRunning: true }),
      );
      if (st.state !== "running")
        throw new DeviceAccessError(
          "not_running",
          `The host service ${req.service} is not running; nothing was started.`,
        );
    }
    // from here the service may act: a timeout of this call never says nothing was sent
    if (scope !== null) scope.reached = true;
    return this.onDevice(caller, req.service, a, (h, p, sig) =>
      (p.serviceRequest as NonNullable<DeviceServiceMethods["serviceRequest"]>)(h, id, req.body, {
        timeoutMs: req.timeoutMs,
        signal: sig,
      }),
    );
  }

  /**
   * Stops the host service on the person's machine; a service that is not running is no error.
   * No gate: a stop is always admitted for the person's own device.
   */
  async stop(
    caller: DeviceAccessCaller,
    at: ToolCallContext | DevicePersonScope,
    service: string,
  ): Promise<void> {
    await this.assertDeclared(caller, service);
    const id = deviceServiceId(caller.extension, service);
    const a = await this.admit(caller, at, { gate: false });
    await this.onDevice(caller, service, a, (h, p, sig) =>
      (p.stopService as NonNullable<DeviceServiceMethods["stopService"]>)(h, id, sig),
    );
  }

  /**
   * The person's personal devices in the org, with what a host service needs on each: the machine
   * is connected (`online`), the device is a machine of theirs on a provider serving the org
   * (`hostServices`) and the host gate is open (`outsideSandbox`) as far as known now: the
   * machine owner's own setting is known once the device has run (an admission reads it again
   * inside the device's use).
   */
  async personalDevices(
    caller: DeviceAccessCaller,
    args: { orgId: string; accountId: string },
  ): Promise<PersonalDeviceView[]> {
    await this.assertEnabled(caller, args.orgId);
    if (!(await this.isMember(args.orgId, args.accountId))) return [];
    const { items } = await this.devices.list(args.orgId, args.accountId);
    return Promise.all(
      items.map(async (d) => ({
        deviceId: d.id,
        name: d.name ?? "Personal",
        online: d.online === true,
        hostServices: d.dialIn && d.available,
        outsideSandbox: (await this.gate.refusal(args.orgId, d.id)) === null,
      })),
    );
  }

  /**
   * The {@link HOST_SERVICES_STOP_JOB} body: stops `extension`'s host services on every device of
   * the org (every org without `orgId`) where one was started (its
   * {@link HOST_SERVICE_STARTED_ACTION} audit rows). A device that is gone or no longer served is
   * skipped; a stop that fails on a device that is still there fails the job after the others
   * were tried, so the queue retries it (a stop of a service that is not running is no error).
   */
  async stopForExtension(data: HostServicesStopJobData): Promise<void> {
    let q = this.db
      .selectFrom("audit_events")
      .select([
        "org_id",
        "target",
        sql<string>`detail->>'serviceId'`.as("service_id"),
        sql<string>`detail->>'service'`.as("service"),
      ])
      .distinct()
      .where("action", "=", HOST_SERVICE_STARTED_ACTION)
      .where(sql<string>`detail->>'extension'`, "=", data.extension);
    if (data.orgId !== undefined) q = q.where("org_id", "=", data.orgId);
    // every org when the extension was disabled on the deployment (no orgId): its host services
    // stop in every org that started one
    const rows = await q.execute();
    const failed: unknown[] = [];
    for (const r of rows) {
      if (r.org_id === null || r.target === null || r.service_id === null) continue;
      const orgId = r.org_id;
      const deviceId = r.target;
      const device = await this.db
        .selectFrom("devices")
        .select(["owner_account_id"])
        .where("id", "=", deviceId)
        .where("org_id", "=", orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (device === undefined || device.owner_account_id === null) continue;
      const use = useOf(orgId, device.owner_account_id, deviceId, null);
      try {
        await this.sandbox.withDeviceServices(
          use,
          requireHostServices,
          (h, p, sig) =>
            (p.stopService as NonNullable<DeviceServiceMethods["stopService"]>)(
              h,
              r.service_id,
              sig,
            ),
          AbortSignal.timeout(STOP_JOB_DEVICE_TIMEOUT_MS),
        );
      } catch (err) {
        // no longer reachable through this kernel: nothing to stop it with
        if (
          err instanceof ApiError &&
          (err.code === "device.not_found" ||
            err.code === "device.unavailable" ||
            err.code === "sandbox.unavailable")
        )
          continue;
        this.log.warn("host service not stopped after its extension was switched off", {
          extension: data.extension,
          orgId,
          deviceId,
          service: r.service,
          err,
        });
        failed.push(err);
      }
    }
    if (failed.length > 0)
      throw new Error(
        `${failed.length} host service stop(s) of ${data.extension} failed; retried by the queue`,
        { cause: failed[0] },
      );
  }

  /**
   * Admits a call (steps 2 to 5 of the class comment; step 1 is the caller's): the person, the
   * device and the use the call works on.
   */
  private async admit(
    caller: DeviceAccessCaller,
    at: ToolCallContext | DevicePersonScope,
    opts: { gate: boolean; timeoutMs?: number },
  ): Promise<Admitted> {
    await this.assertEnabled(caller, at.orgId);
    let accountId: string;
    let deviceId: string;
    let call: ToolCallContext | null = null;
    if (isToolCall(at)) {
      call = at;
      // the trigger account acts only when it is the conversation's owner (group threads,
      // another member's message): never for the owner by anyone else's word
      if (at.ownerAccountId === undefined || at.accountId !== at.ownerAccountId)
        throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
      const root =
        callScopeOf(at)?.facts?.rootConversationId ??
        (await rootConversationOf(this.db, at.conversationId));
      const conv = await this.db
        .selectFrom("conversations")
        .select(["account_id"])
        .where("id", "=", root)
        .where("org_id", "=", at.orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (conv === undefined)
        throw new DeviceAccessError("no_device", "The conversation has no device to run in.");
      // the owner of the conversation itself, not only by the call's word
      if (conv.account_id !== at.accountId)
        throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
      accountId = at.accountId;
      try {
        deviceId = await this.conversations.forTool(at.orgId, root);
      } catch (e) {
        // bound to a device the owner may not use: someone else's
        if (e instanceof ApiError && e.code === "device.not_found") throw notPersonal(e);
        throw deviceRefusal(e, this.log);
      }
      const scope = callScopeOf(at);
      if (scope !== null) scope.device = deviceId;
    } else {
      accountId = at.accountId;
      deviceId = at.deviceId;
      if (!(await this.isMember(at.orgId, accountId))) throw notPersonal();
    }
    await this.assertPersonalMachine(at.orgId, accountId, deviceId);
    return {
      orgId: at.orgId,
      accountId,
      deviceId,
      use: useOf(at.orgId, accountId, deviceId, call),
      signal: call?.signal ?? AbortSignal.timeout(opts.timeoutMs ?? PERSON_SCOPE_TIMEOUT_MS),
      call,
      gate: opts.gate,
    };
  }

  /**
   * The device is a live personal device of `accountId` in the org, on a dial-in provider (a
   * machine of theirs) that serves the org now; `not_personal_device` otherwise (a device of
   * someone else's reads the same as a missing one).
   */
  private async assertPersonalMachine(
    orgId: string,
    accountId: string,
    deviceId: string,
  ): Promise<void> {
    const row = await this.db
      .selectFrom("devices")
      .select(["provider"])
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (row === undefined) throw notPersonal();
    const provider = this.providers.forDevice(row.provider);
    if (provider !== undefined && !servesDialIn(provider))
      throw new DeviceAccessError(
        "not_personal_device",
        "Host services run only on a device connected from the person's own machine (capybara-device); this device is not one.",
      );
    try {
      await this.access.usable(orgId, accountId, deviceId);
    } catch (e) {
      if (e instanceof ApiError && e.code === "device.not_found") throw notPersonal(e);
      throw deviceRefusal(e, this.log);
    }
  }

  /**
   * Runs `fn` on the admitted device's provider (a silent use of the device), after the host gate
   * (step 5) when the call is gated: read inside the use, where the device's instance runs and its
   * provider's support (the machine owner's outside-sandbox setting) is known, and before anything
   * reaches the machine's services.
   */
  private async onDevice<T>(
    caller: DeviceAccessCaller,
    service: string,
    a: Admitted,
    fn: (h: SandboxHandle, p: DeviceServiceMethods, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.sandbox.withDeviceServices(
        a.use,
        requireHostServices,
        async (h, p, sig) => {
          if (a.gate) {
            const closed = await this.gate.refusal(a.orgId, a.deviceId);
            if (closed !== null) throw gateClosed(closed);
          }
          return fn(h, p, sig);
        },
        a.signal,
      );
    } catch (e) {
      if (isConsentMissing(e))
        throw new DeviceAccessError(
          "host_consent_missing",
          `Allow it on the machine: capybara-device services allow ${caller.extension}.${service}`,
          { cause: e },
        );
      if (e instanceof DeviceAccessError) throw e;
      throw deviceRefusal(e, this.log);
    }
  }

  /**
   * One audit row per new process: whichever call saw the start first writes it (a check, then
   * the insert, as `device.service_started` does).
   */
  private async auditStart(
    caller: DeviceAccessCaller,
    a: Admitted,
    service: string,
    serviceId: string,
    digest: string,
    started: DeviceServiceStatus,
  ): Promise<void> {
    if (started.startedAt !== null) {
      const seen = await this.db
        .selectFrom("audit_events")
        .select("id")
        .where("org_id", "=", a.orgId)
        .where("action", "=", HOST_SERVICE_STARTED_ACTION)
        .where("target", "=", a.deviceId)
        .where(sql<string>`detail->>'serviceId'`, "=", serviceId)
        .where(sql<string>`detail->>'startedAt'`, "=", started.startedAt)
        // the start just happened: the (org_id, at) index keeps the range tiny
        .where("at", ">=", sql<Date>`now() - interval '10 minutes'`)
        .executeTakeFirst();
      if (seen !== undefined) return;
    }
    await audit(this.db, {
      actorAccountId: a.accountId,
      orgId: a.orgId,
      action: HOST_SERVICE_STARTED_ACTION,
      target: a.deviceId,
      detail: {
        deviceId: a.deviceId,
        extension: caller.extension,
        service,
        digest,
        serviceId,
        startedAt: started.startedAt,
      },
    });
  }

  /**
   * Step 1 of the admission: the service is one of the approved manifest's host services, and the
   * extension did not come from an org-owned catalog item.
   */
  private async assertDeclared(caller: DeviceAccessCaller, service: string): Promise<void> {
    if (!(caller.hostServices ?? []).includes(service))
      throw new DeviceAccessError(
        "host_not_declared",
        `The device service ${JSON.stringify(service)} is not declared in permissions.deviceAccess.hostServices of ${caller.extension}.`,
      );
    if (await this.orgOwned(caller.extension))
      throw new DeviceAccessError(
        "host_not_declared",
        `${caller.extension} is an organization's own plugin; only platform plugins may run host services.`,
      );
  }

  /** Whether the extension came from an org-owned catalog item (its install's or a source's). */
  private async orgOwned(extension: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("catalog_items as ci")
      .select("ci.id")
      .where("ci.owner_org_id", "is not", null)
      .where((eb) =>
        eb.or([
          eb(
            "ci.id",
            "in",
            eb
              .selectFrom("extension_installs as ei")
              .select("ei.catalog_item_id")
              .where("ei.name", "=", extension)
              .where("ei.catalog_item_id", "is not", null),
          ),
          eb(
            "ci.id",
            "in",
            eb
              .selectFrom("extension_catalog_sources as cs")
              .select("cs.item_id")
              .where("cs.plugin", "=", extension),
          ),
        ]),
      )
      .executeTakeFirst();
    return row !== undefined;
  }

  private async assertEnabled(caller: DeviceAccessCaller, orgId: string): Promise<void> {
    if (!(await isExtensionEnabled(this.db, orgId, caller.extension)))
      throw new DeviceAccessError(
        "capability_missing",
        `The extension ${caller.extension} is not enabled in the conversation's organization.`,
      );
  }

  private async isMember(orgId: string, accountId: string): Promise<boolean> {
    const m = await this.db
      .selectFrom("memberships")
      .select("account_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return m !== undefined;
  }
}

/** The device use of a host service call: silent, held by the conversation or the person. */
function useOf(
  orgId: string,
  accountId: string,
  deviceId: string,
  call: ToolCallContext | null,
): SandboxUseContext {
  const holder = call?.conversationId ?? PERSON_SCOPE_HOLDER;
  return {
    orgId,
    deviceId,
    holderConversationId: holder,
    actor: { accountId, conversationId: holder },
    silent: true,
  };
}

function ensureOf(p: DeviceServiceMethods): NonNullable<DeviceServiceMethods["ensureService"]> {
  return p.ensureService as NonNullable<DeviceServiceMethods["ensureService"]>;
}

/** Refuses a provider without the device service methods before the device is touched. */
function requireHostServices(p: DeviceServiceMethods): void {
  if (!p.ensureService || !p.stopService || !p.serviceRequest)
    throw new DeviceAccessError(
      "capability_missing",
      "This device's provider cannot run device services, so it cannot run host services.",
    );
}

/**
 * A provider's refusal of a host start for want of the owner's consent: a `DeviceAccessError`
 * with `host_consent_missing`, by name and code (a provider may carry its own SDK copy).
 */
function isConsentMissing(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { name?: unknown }).name === "DeviceAccessError" &&
    (e as { code?: unknown }).code === "host_consent_missing"
  );
}

function notPersonal(cause?: unknown): DeviceAccessError {
  return new DeviceAccessError(
    "not_personal_device",
    "Host services run only on the person's own personal device; this device is not theirs.",
    cause === undefined ? undefined : { cause },
  );
}

function gateClosed(why: "outside_sandbox_off" | "reach_capped"): DeviceAccessError {
  return new DeviceAccessError(
    "host_gate_closed",
    why === "outside_sandbox_off"
      ? "Host services need running outside the sandbox, which is off for this device: the platform, the organization or the machine's owner keeps it off. A super admin, an org admin or the device's owner can allow it."
      : "Host services need the whole machine in reach, which the platform or the organization caps for this device.",
  );
}

/** The device resolution's API errors as the extension's refusal codes (as `ctx.deviceAccess`). */
function deviceRefusal(e: unknown, log: Pick<Logger, "warn">): unknown {
  if (e instanceof ApiError) {
    if (e.code === "device.not_found" || e.code === "sandbox.unavailable")
      return new DeviceAccessError("no_device", e.message, { cause: e });
    if (e.code === "device.unavailable")
      return new DeviceAccessError("provider_unavailable", e.message, { cause: e });
  }
  return mapSandboxError(e, log);
}

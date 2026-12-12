import {
  type ConsentState,
  DEVICE_HOST_KEY_PREFIX,
  type DeviceAccessCtx,
  DeviceAccessError,
  type DeviceConsentRefusalDetails,
  type DeviceConsentRefusalReason,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  type DeviceToolScope,
  deviceServiceFilesDigest,
  deviceServiceId,
  type ExtensionContext,
  hostServiceArgsDigest,
  isDeviceOfflineError,
  type Logger,
  type PersonalDeviceView,
  parseMachineConsentSubject,
  type SandboxHandle,
  type SignedApproval,
  signedApprovalRefusalOf,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { DeviceAccess } from "../devices/access.js";
import { DevicesService } from "../devices/devices.service.js";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { grantServesLocked, instanceRevision } from "../extensions/revision-grants.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { rootConversationOf } from "../runtime/subagents/child.js";
import { deviceHasOwner } from "../sandbox/device-owner.js";
import { assertServiceSpec, nameOnlySpec } from "../sandbox/device-services.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { type DeviceServiceMethods, SandboxService } from "../sandbox/sandbox.service.js";
import { SIGNATURE_REFUSAL_TEXT } from "../sandbox/signature-refusal-text.js";
import { SandboxProviderUnreachableError } from "../sandbox/unreachable.js";
import type { SandboxUseContext } from "../sandbox/use-context.js";
import { MachineConsentSigning } from "../signing/machine-consent-signing.js";
import { SignedOps, type SignedOpsJobData } from "../signing/signed-ops.js";
import {
  SIGNATURE_UNAVAILABLE_TEXT,
  SigningRequests,
} from "../signing/signing-requests.service.js";
import { mapSandboxError } from "../tools/builtins/sandbox/common.js";
import { callScopeOf, isLiveCall, whileDeviceStarting } from "../tools/call-scope.js";
import type { DeviceAccessCaller } from "./device-access.service.js";
import { type HostRetryEnrollment, HostServiceGate } from "./host-gate.js";
import {
  DEVICE_PROVIDER_OFF_TOPIC,
  type DeviceProviderOffJobData,
  type DeviceProviderOffNotice,
  type HostServicesStopJobData,
  latestMark,
  owedMarkMicros,
  oweHostServicesDelivery,
} from "./host-service-stop.js";
import { HOST_STOP_REOWE_AFTER_MS } from "./host-service-stop-sweep.js";
import { issuePersonHandle, personOf, revokePersonHandle } from "./person-handles.js";
import { checkedApprovals, SignatureAsks } from "./signature-asks.js";

/** The audit action of a host service start (local agents spec, call 4). */
export const HOST_SERVICE_STARTED_ACTION = "device.host_service.started";

/** What a tool call by anyone but the conversation's owner is refused with. */
export const HOST_NOT_OWNER_TEXT =
  "Host services only run for the conversation's owner, on their own personal device.";

/**
 * What a host service call is refused with when the machine's owner chose not to be asked
 * (`hostServices: "never"` in the consent the machine reported, or the machine's own `never`).
 */
export const HOST_CONSENT_NEVER_TEXT =
  "The owner of this computer chose never to be asked to allow trusted plugins to run programs on it. Only the owner can change this on the computer with capybara-device services enable. Do not try again until the owner enables host services.";

/** Never retry a consent refusal in a loop: the same line ends each reason's text. */
const HOST_CONSENT_NO_LOOP =
  "Do not retry it in a loop: tell the user what is needed, or continue without the service meanwhile.";

/** What the machine's consent refusal says when its reason is missing or unknown. */
export const HOST_CONSENT_GENERIC_TEXT = `The owner of this computer has not allowed this host service on it yet, so it did not start. They decide on the computer: in the dialog it shows, or with capybara-device prompts list. ${HOST_CONSENT_NO_LOOP}`;

/** A prompt id the kernel repeats in its text: what `capybara-device` queues (8 hex digits). */
const PROMPT_ID_RE = /^[0-9a-f]{8}$/;

/** The machine's consent refusal reasons the kernel knows (`DeviceConsentRefusalReason`). */
const CONSENT_REASONS: ReadonlySet<string> = new Set<DeviceConsentRefusalReason>([
  "never",
  "not-now",
  "timeout",
  "pending",
  "declined",
  "changed",
  "revoked",
  "full",
  "rate_limited",
]);

/**
 * The structured part of a provider's consent refusal, read duck-typed (a provider throws its own
 * SDK copy's class) and validated: a known reason, and a prompt id of the shape the machine
 * queues. Anything else reads as no details; the provider's message is never read.
 */
export function consentDetailsOf(e: unknown): DeviceConsentRefusalDetails | undefined {
  const d = typeof e === "object" && e !== null ? (e as { details?: unknown }).details : undefined;
  if (typeof d !== "object" || d === null) return undefined;
  const { reason, prompt } = d as { reason?: unknown; prompt?: unknown };
  if (typeof reason !== "string" || !CONSENT_REASONS.has(reason)) return undefined;
  return {
    reason: reason as DeviceConsentRefusalReason,
    ...(typeof prompt === "string" && PROMPT_ID_RE.test(prompt) && { prompt }),
  };
}

/**
 * The model-facing text of a machine's consent refusal for the host service `serviceId`
 * (`<extension>.<service>`, a declared name): a fixed English sentence per reason that says what
 * the owner does on the computer; a queued question names its prompt id.
 */
export function hostConsentText(
  details: DeviceConsentRefusalDetails | undefined,
  serviceId: string,
): string {
  if (details === undefined) return HOST_CONSENT_GENERIC_TEXT;
  if (
    details.prompt !== undefined &&
    (details.reason === "timeout" || details.reason === "declined")
  )
    return `Nobody answered the question to allow ${serviceId} on the computer in time, so it did not start. It waits there as prompt ${details.prompt}: the owner can answer it with capybara-device prompts allow ${details.prompt}, on the computer or over ssh. Tell the user, and try again once only after they say they allowed it. ${HOST_CONSENT_NO_LOOP}`;
  switch (details.reason) {
    case "never":
      return `${HOST_CONSENT_NEVER_TEXT} ${serviceId} did not start.`;
    case "timeout":
      return `The computer did not get a consent answer for ${serviceId}, so it did not start. If a question was queued on the computer, the owner can find it with capybara-device prompts list and answer it with capybara-device prompts allow <id>. Tell the user, and try again once only after they say they allowed it. ${HOST_CONSENT_NO_LOOP}`;
    case "not-now":
      return `The owner of this computer chose Not now for ${serviceId}, so it did not start. The computer will wait about five minutes before asking again. ${HOST_CONSENT_NO_LOOP}`;
    case "pending":
      return `A consent question is still open on the computer. This request to start ${serviceId} ran out of time waiting for an answer. Ask the owner to answer the open question on the computer before trying again. ${HOST_CONSENT_NO_LOOP}`;
    case "declined":
      return `The previous question to allow ${serviceId} was declined or went unanswered, so it did not start. The computer asks again in a few minutes. Ask the user first. ${HOST_CONSENT_NO_LOOP}`;
    case "changed":
      return `The owner's approval of ${serviceId} on this computer covers other files: the service's files changed, so it did not start. The next start asks the owner on the computer to allow the new files; tell the user to expect it. ${HOST_CONSENT_NO_LOOP}`;
    case "revoked":
      return `The owner of this computer withdrew the permission for ${serviceId}, so it did not start. The next start asks them on the computer again; ask the user first. ${HOST_CONSENT_NO_LOOP}`;
    case "full":
      return `This computer already allows as many host services as it can, so ${serviceId} did not start. The owner can remove one on the computer with capybara-device services revoke <extension>.<service>. ${HOST_CONSENT_NO_LOOP}`;
    case "rate_limited":
      return `This computer is not showing consent dialogs for now, so ${serviceId} did not start. The owner can see the questions waiting with capybara-device prompts list on the computer, or answer the next dialog in a few minutes. ${HOST_CONSENT_NO_LOOP}`;
  }
}

/** What a scope the kernel did not issue is refused with. */
export const HOST_SCOPE_TEXT =
  "A host service call takes { call, deviceId } with the tool call the kernel passed to the running tool handler, or { person, deviceId } with the person handle the kernel passed to the running page action or query; neither is valid after its handler settles.";

/**
 * The holder of a person-scoped use of the device (a page action before any conversation): no
 * conversation holds it, and the use is silent (nothing it causes is marked seen).
 */
const PERSON_SCOPE_HOLDER = "device-owner";

/**
 * The budget of a person-scoped ensure or stop (no tool call signal bounds it): a start may wait
 * up to 90 s for its owner's answer in a dialog on the machine, plus the relay's round trip.
 *
 * Person handle contract: a person handle is checked once, at entry ({@link resolveAt}). A
 * person-scoped call then runs on its own `AbortSignal.timeout(PERSON_SCOPE_TIMEOUT_MS)`, and the
 * placement lock waits on that signal, independent of the page action or query handler's signal:
 * the handler may return (and its handle be revoked) while the start goes on, and the start still
 * records its placement and its audit row. A new call through a revoked handle is refused.
 *
 * A tool-scoped call runs on the tool call's signal (`ToolSpec.timeoutMs`, `tools.timeoutMs` by
 * default, 60 s): a tool that starts host services must declare `timeoutMs` of at least 120 s, or
 * a first start waiting on the owner's dialog is cut. Such a timeout falls inside
 * `whileDeviceStarting`, so the model gets the pipeline's "still starting" text (retry, and tell
 * the user when the tool's time limit is too short), never a bare timeout.
 */
const PERSON_SCOPE_TIMEOUT_MS = 120_000;
/** What a person-scoped request adds to its own `timeoutMs` (the device's round trip). */
const PERSON_REQUEST_SLACK_MS = 30_000;
/** The budget of one owed stop's delivery in {@link HostServiceAccess.deliverOwedStops}. */
const STOP_JOB_DEVICE_TIMEOUT_MS = 60_000;

/** The lifetime of a placement lock without renewal (renewed while held). */
const PLACEMENT_LOCK_TTL_MS = 30_000;
/**
 * How long a start, stop or delivery waits for another one of the same placement: past a start
 * that holds it for its whole budget ({@link PERSON_SCOPE_TIMEOUT_MS}, a 90 s dialog included).
 */
const PLACEMENT_LOCK_WAIT_MS = 150_000;

/** The lock of one placement (no `:`; `LockService` adds its prefix). */
const placementLockKey = (deviceId: string, extension: string, service: string): string =>
  `host-service-${deviceId}-${extension}-${service}`;

type HostAt = DeviceToolScope | DevicePersonScope;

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
  retryEnrollment?: HostRetryEnrollment;
}

/** Who and where a host service call is for, read from a scope the kernel issued. */
interface Resolved {
  orgId: string;
  accountId: string;
  deviceId: string;
  call: ToolCallContext | null;
}

/**
 * Reads `at`: a tool scope (`{ call, deviceId }` with the kernel's tool call context) or a person
 * scope (`{ person, deviceId }` with a live kernel-issued handle); anything else, a plain
 * `{ orgId, accountId }` or a handle the kernel did not issue or already revoked, is refused.
 */
function resolveAt(at: HostAt): Resolved {
  const deviceId = (at as { deviceId?: unknown })?.deviceId;
  if (typeof deviceId !== "string" || deviceId === "")
    throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
  const call = (at as Partial<DeviceToolScope>).call;
  if (call !== undefined) {
    // only the very context the kernel passed to a handler, while that handler runs: never a
    // copy, a context kept past its handler, or one built from strings
    if (!isLiveCall(call) || callScopeOf(call as ToolCallContext) === null)
      throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
    return { orgId: call.orgId, accountId: call.accountId, deviceId, call };
  }
  const person = personOf((at as Partial<DevicePersonScope>).person);
  // a handle bound to one device (a conversation target's call) reaches that device only
  if (person === null || (person.deviceId !== undefined && person.deviceId !== deviceId))
    throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
  return { orgId: person.orgId, accountId: person.accountId, deviceId, call: null };
}

/**
 * Host device services (local agents spec, Part 1): a service of a platform-trusted extension that
 * runs on its owner's personal machine outside the device sandbox, with the machine user's rights.
 * Admission, in this order, each refusal a `DeviceAccessError`:
 * 1. `host_not_declared`: the service is not in the approved manifest's
 *    `permissions.deviceAccess.hostServices`, a start's spec is not `host: true`, or the extension
 *    came from an org-owned catalog item (org uploads with code are refused at import; this is the
 *    backstop); `invalid_request`: a scope the kernel did not issue ({@link resolveAt});
 * 2. `capability_missing`: the extension is not enabled in the org;
 * 3. `not_owner`: a tool call whose trigger account is not the conversation's owner (calls act for
 *    the owner, unattended runs included);
 * 4. `not_personal_device`: the device is not a live personal device of the person (the
 *    conversation's owner for a tool call), or it has no owner (`deviceHasOwner`: a machine of
 *    theirs on a dial-in provider), or its provider cannot run device services;
 * 5. `host_consent_missing` when the consent the machine last reported has `hostServices:
 *    "never"` ({@link HostServiceGate}): refused without calling the provider
 *    ({@link HOST_CONSENT_NEVER_TEXT}), read inside the device's use under the shared permission
 *    authority locks, the provider call dispatched before they are released (a consent report
 *    recorded meanwhile owes the stop of what this call starts);
 * 6. A start needs a signed call, an applied consent for that start, or a live delegation.
 *    A page without authority receives `signature_required` with its device signing request.
 * 7. `host_consent_missing` when the machine refuses the start for its owner's consent (the
 *    dialog, the per-service approval of these files, a queued question on a machine without a
 *    display), mapped from the provider's structured refusal to a fixed text
 *    ({@link hostConsentText}); the provider's own message never reaches the model.
 * No platform or org setting (ceilings, project reach, outside-sandbox) takes part. A start passes
 * no command review: the on-machine consent to the exact files is the check, and each new process
 * is audited {@link HOST_SERVICE_STARTED_ACTION}. Where a host service runs is state
 * (`device_host_services`): the row is written before the machine is asked to start it and
 * deleted on a confirmed stop; a switch-off of the extension or of the device's provider (whose
 * machines are then closed with 4004, `DEVICE_CLOSE_PROVIDER_OFF`), its revision grant no longer
 * covering the service (`ExtensionRevisionGrants`), the machine's consent withdrawing it
 * (`MachineConsents`), the device's deletion, its person's removal from the org or their
 * account's disabling marks its rows owed in the same transaction, and {@link deliverOwedStops}
 * delivers them (again on the machine's next connect when it is away, and by
 * `HostServiceStopSweepJob` while it stays connected).
 * The provider gets each service by its id (`<extension>.<name>`). Every call goes through the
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
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    @Inject(DevicesService) private readonly devices: Pick<DevicesService, "list">,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(HostServiceGate) private readonly gate: Pick<HostServiceGate, "admit" | "consent">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** The placement lock ({@link withPlacement}). */
    @Inject(LockService) private readonly locks: Pick<LockService, "run">,
    /** The delivery of a stop owed again after a start ({@link oweIfOff}). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The notice of a device provider switched off ({@link announceProviderOff}). */
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(MachineConsentSigning) private readonly consentSigning: MachineConsentSigning,
    @Inject(SignedOps) private readonly signedOps: SignedOps,
    @Inject(SigningRequests) private readonly signingRequests: SigningRequests,
    @Inject(SignatureAsks) private readonly asks: SignatureAsks,
  ) {}

  private get db() {
    return this.kdb.db;
  }

  async requestSignature(
    caller: DeviceAccessCaller,
    at: DeviceToolScope,
    req: Parameters<DeviceAccessCtx["requestSignature"]>[1],
  ) {
    req = structuredClone(req);
    await this.assertDeclared(caller, req.service);
    const r = resolveAt(at);
    if (!r.call) throw new DeviceAccessError("invalid_request", "Use an interactive tool call.");
    return this.asks.request(
      caller,
      await this.admit(caller, r, { gate: true, signing: true }),
      req,
    );
  }
  async delegations(caller: DeviceAccessCaller, at: HostAt, req: { service: string }) {
    req = { service: req.service };
    await this.assertDeclared(caller, req.service);
    return this.asks.live(
      await this.admit(caller, resolveAt(at), { gate: true }),
      deviceServiceId(caller.extension, req.service),
    );
  }
  /**
   * Starts the host service on the person's machine, or finds it running on these files. A
   * service running other files (the extension was upgraded) is started again on the spec's
   * files, which needs the owner's consent to them again. The placement row is written before the
   * machine is asked to start anything, and the extension's enablement is read again after it,
   * so a switch-off that commits meanwhile either marks the row owed or refuses this start. A
   * start that made a new process writes one {@link HOST_SERVICE_STARTED_ACTION} audit row.
   */
  async ensure(
    caller: DeviceAccessCaller,
    at: HostAt,
    spec: DeviceServiceSpec,
    options?: { approvals?: SignedApproval[] },
    retryEnrollment?: HostRetryEnrollment,
  ): Promise<DeviceServiceStatus> {
    const supplied = checkedApprovals(options?.approvals);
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
    const r = resolveAt(at);
    if (r.call !== null && callScopeOf(r.call)?.watch === true)
      throw new Error(
        `plugin ${caller.extension}: ctx.deviceAccess.ensureHostService is not allowed in a tool watcher; a watcher's requests only reach a running service`,
      );
    const start = async (): Promise<DeviceServiceStatus> => {
      const a = await this.admit(caller, r, { gate: true });
      if (retryEnrollment !== undefined) a.retryEnrollment = retryEnrollment;
      const digest = deviceServiceFilesDigest(spec.files);
      return this.withPlacement(a, caller.extension, name, async () => {
        let found = await this.onDevice(caller, name, a, (h, p, sig) =>
          ensureOf(p)(h, nameOnlySpec(id), sig, { ifRunning: true }),
        );
        // a stop is owed (the extension was switched off since): delivered first; only this
        // confirmed stop clears the mark, and only the mark it read (a later switch-off's stays)
        const owed = await this.owedMark(a, caller.extension, name);
        if (owed !== null) {
          await this.onDevice(caller, name, a, (h, p, sig) =>
            (p.stopService as NonNullable<DeviceServiceMethods["stopService"]>)(h, id, sig),
          );
          if (!(await this.clearOwed(a, caller.extension, name, owed)))
            throw notEnabled(caller.extension);
          found = { ...found, state: "stopped", startedAt: null };
        }
        if (found.state === "running" && found.filesDigest === digest) {
          // Even a no-op ensure must reject a borrowed or revoked delegation.
          await this.asks.forMachine(a, id, supplied);
          // running on these files: its placement is recorded (a start whose row was lost too)
          await this.place(a, caller.extension, name, { digest, startedAt: found.startedAt });
          await this.oweIfOff(caller, a, name);
          return { ...found, name };
        }
        const approvals = retryEnrollment
          ? supplied
          : await this.asks.start(a, id, spec, digest, supplied, () =>
              this.offerStartConsent(caller, a, spec, id, digest),
            );
        // intent first: the row exists before the machine is asked to start anything, so a
        // switch-off, revocation or promotion committing from here on marks it owed; one
        // committed before is seen below
        await this.place(a, caller.extension, name, null);
        const refused = await this.startRefusal(caller, a.orgId, name);
        if (refused !== null) {
          // nothing ran: no row; a service running on other files: its stop is owed
          if (found.state !== "running") await this.unplace(a, caller.extension, name);
          else await this.oweStop(a.orgId, a.deviceId, caller.extension, name);
          throw refused;
        }
        let started: DeviceServiceStatus;
        try {
          started = await this.onDevice(caller, name, a, (h, p, sig) =>
            approvals?.length
              ? this.signedOps.withPending(a.orgId, a.deviceId, approvals, (wire) =>
                  ensureOf(p)(h, providerSpec, sig, { approvals: wire }),
                )
              : ensureOf(p)(h, providerSpec, sig, approvals ? { approvals } : undefined),
          );
        } catch (e) {
          // refused before anything started (consent, gate): nothing runs where nothing ran
          if (found.state !== "running" && e instanceof DeviceAccessError)
            await this.unplace(a, caller.extension, name);
          if (
            retryEnrollment === undefined &&
            e instanceof DeviceAccessError &&
            e.code === "host_consent_missing" &&
            e.details
          ) {
            const request = await this.offerStartConsent(caller, a, spec, id, digest, e.details);
            if (request)
              throw new DeviceAccessError(e.code, e.message, {
                cause: e,
                details: { ...e.details, signingRequestId: request.id },
              });
          }
          throw e;
        }
        if (started.state === "running") {
          await this.place(a, caller.extension, name, { digest, startedAt: started.startedAt });
          if (started.startedAt !== found.startedAt)
            await this.auditStart(caller, a, name, id, digest, started);
        }
        // switched off or revoked while the machine started it: the stop is owed again
        await this.oweIfOff(caller, a, name);
        return { ...started, name };
      });
    };
    return r.call !== null ? whileDeviceStarting(r.call, start) : start();
  }

  private async offerStartConsent(
    caller: DeviceAccessCaller,
    a: Admitted,
    spec: DeviceServiceSpec,
    id: string,
    digest: string,
    details?: DeviceConsentRefusalDetails,
  ) {
    try {
      const consent = await this.gate.consent(a.orgId, a.deviceId);
      // Before dispatch only a known off switch warrants combined consent. Otherwise the
      // machine decides whether it needs consent for these files after checking start authority.
      if (consent === "never" || (!details && consent !== "off")) return null;
      // the start's arguments are bound with its files: the machine refuses other arguments
      const service = {
        service: id,
        digest,
        entry: spec.entry,
        argsDigest: await hostServiceArgsDigest(spec.args),
      };
      const { superseded, ...snapshot } = caller;
      if (superseded?.()) return null;
      return await this.consentSigning.offer({
        orgId: a.orgId,
        deviceId: a.deviceId,
        ...(a.call && { conversationId: a.call.conversationId }),
        subject: consent === "on" ? service : { switch: "host-services", ...service },
        reason: details?.reason ?? "pending",
        ...(details?.prompt !== undefined && { prompt: details.prompt }),
        hostRetry: {
          caller: snapshot,
          spec: {
            ...spec,
            files: Object.fromEntries(
              Object.entries(spec.files).map(([path, bytes]) => [
                path,
                Buffer.from(bytes).toString("base64"),
              ]),
            ),
          },
        },
      });
    } catch (err) {
      this.log.warn("Could not offer signed host service consent", {
        orgId: a.orgId,
        deviceId: a.deviceId,
        service: id,
        error: err instanceof Error ? err.name : "UnknownError",
      });
      return null;
    }
  }

  async retryConsentedStart(data: SignedOpsJobData): Promise<void> {
    const ref = await this.signedOps.claimHostRetry(data);
    if (!ref) {
      await this.auditConsentRetry(data, "device_gone");
      return;
    }
    const { accountId, requestId } = ref;
    const { orgId, deviceId } = data;
    let outcome: string;
    try {
      const retry = await this.signingRequests.hostRetry(orgId, deviceId, accountId, requestId);
      if (!retry) {
        outcome = "request_unavailable";
      } else {
        const account = await this.db
          .selectFrom("accounts")
          .select("id")
          .where("id", "=", accountId)
          .where("status", "=", "active")
          .executeTakeFirst();
        if (!account) throw new ApiError("auth.account_disabled", "The account is unavailable.");
        if (retry.conversationId !== undefined) {
          const conversation = await this.db
            .selectFrom("conversations")
            .select("id")
            .where("org_id", "=", orgId)
            .where("id", "=", retry.conversationId)
            .where("account_id", "=", accountId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();
          if (!conversation) throw new ApiError("not_found", "The conversation is unavailable.");
        }
        const spec: DeviceServiceSpec = {
          ...retry.spec,
          files: Object.fromEntries(
            Object.entries(retry.spec.files).map(([path, bytes]) => [
              path,
              Buffer.from(bytes, "base64"),
            ]),
          ),
        };
        const subject = parseMachineConsentSubject(ref.subject);
        if (
          !("service" in subject) ||
          subject.service !== deviceServiceId(retry.caller.extension, spec.name) ||
          subject.entry !== spec.entry ||
          subject.digest !== deviceServiceFilesDigest(spec.files) ||
          subject.argsDigest !== (await hostServiceArgsDigest(spec.args))
        )
          throw new ApiError(
            "approval_signature_invalid",
            "The consent does not cover this host service start.",
          );
        const person = issuePersonHandle(orgId, accountId, deviceId);
        try {
          const result = await this.ensure(
            retry.caller,
            { person, deviceId },
            spec,
            { approvals: [ref.approval] },
            {
              machineId: retry.machineId,
              epoch: retry.epoch,
            },
          );
          outcome = result.state;
        } finally {
          revokePersonHandle(person);
        }
      }
    } catch (err) {
      outcome = err instanceof ApiError || err instanceof DeviceAccessError ? err.code : "failed";
      this.log.warn("Signed host service retry failed", { orgId, deviceId, requestId, outcome });
    }
    await this.auditConsentRetry(data, outcome, ref);
  }

  @Transactional()
  private async auditConsentRetry(
    { orgId, deviceId, seq }: SignedOpsJobData,
    outcome: string,
    ref?: { accountId: string; requestId: string },
  ) {
    await audit(this.db, {
      orgId,
      actorAccountId: ref?.accountId ?? null,
      action: "device.machine_consent_retry",
      target: deviceId,
      detail: { deviceId, seq, ...(ref && { requestId: ref.requestId }), outcome },
    });
  }

  /**
   * One request to the host service. `ifRunning` (forced in a watcher's call scope): a service
   * that is not running is refused `not_running` and nothing is started.
   */
  async request(
    caller: DeviceAccessCaller,
    at: HostAt,
    req: Parameters<DeviceAccessCtx["hostRequest"]>[1],
  ): Promise<Uint8Array> {
    req = { ...req };
    const supplied = checkedApprovals(req.approvals);
    await this.assertDeclared(caller, req.service);
    const id = deviceServiceId(caller.extension, req.service);
    const r = resolveAt(at);
    // a live call always carries the scope the kernel attached (resolveAt checked it)
    const scope = r.call !== null ? callScopeOf(r.call) : null;
    const ifRunning = req.ifRunning === true || scope?.watch === true;
    const a = await this.admit(caller, r, {
      gate: true,
      timeoutMs: req.timeoutMs + PERSON_REQUEST_SLACK_MS,
    });
    const approvals = await this.asks.forMachine(a, id, supplied);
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
    return this.onDevice(caller, req.service, a, (h, p, sig) => {
      const send = (wire?: SignedApproval[]) =>
        (p.serviceRequest as NonNullable<DeviceServiceMethods["serviceRequest"]>)(h, id, req.body, {
          timeoutMs: req.timeoutMs,
          ...(wire && { approvals: wire }),
          signal: sig,
        });
      return approvals?.length
        ? this.signedOps.withPending(a.orgId, a.deviceId, approvals, send)
        : send(approvals);
    });
  }

  /**
   * Stops the host service on the person's machine; a service that is not running is no error.
   * No gate: a stop is always admitted for the person's own device. The placement row goes once
   * the machine confirmed the stop.
   */
  async stop(caller: DeviceAccessCaller, at: HostAt, service: string): Promise<void> {
    await this.assertDeclared(caller, service);
    const id = deviceServiceId(caller.extension, service);
    const a = await this.admit(caller, resolveAt(at), { gate: false });
    await this.withPlacement(a, caller.extension, service, async () => {
      await this.onDevice(caller, service, a, (h, p, sig) =>
        (p.stopService as NonNullable<DeviceServiceMethods["stopService"]>)(h, id, sig),
      );
      await this.unplace(a, caller.extension, service);
    });
  }

  /**
   * The person's personal devices in the org, with what a host service needs on each: the machine
   * is connected (`online`), and its owner's host services switch as the machine last reported it
   * (`hostServices`: `on`, `off` or `never`; null before the machine reported its consent, or for a
   * device without an owner, which runs no host services). An admission reads the consent again
   * inside the device's use.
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
        hostServices: deviceHasOwner(
          d.provider === null ? undefined : this.providers.forDevice(d.provider),
        )
          ? await this.consentForDisplay(args.orgId, d.id)
          : null,
      })),
    );
  }

  /**
   * The machine's reported host services switch for display: null when none is stored, or when
   * the stored consent cannot be read (an admission refuses then: the gate fails closed).
   */
  private async consentForDisplay(orgId: string, deviceId: string): Promise<ConsentState | null> {
    try {
      return await this.gate.consent(orgId, deviceId);
    } catch (err) {
      this.log.warn("a device's stored consent cannot be read", { orgId, deviceId, err });
      return null;
    }
  }

  /**
   * The `device-provider-off` job body (owed by the switch-off's transaction,
   * `oweHostServicesStopOfProvider`): tells every gateway replica, over the bus, that `provider`
   * was switched off in the org (every org without one); each closes the machines it holds of
   * that provider's devices where the provider is off (`DialInGateway.providerOff`). A publish
   * failure fails the job, so the queue retries it.
   */
  async announceProviderOff(data: DeviceProviderOffJobData): Promise<void> {
    const notice: DeviceProviderOffNotice = { provider: data.provider, orgId: data.orgId ?? null };
    await this.bus.publish(DEVICE_PROVIDER_OFF_TOPIC, notice);
  }

  /**
   * The {@link HOST_SERVICES_STOP_JOB} body: delivers the owed stops `data` narrows to
   * (`device_host_services.stop_owed_at`), each through the machine's provider; a confirmed stop
   * deletes the row. A machine that is away (offline, its provider off or unavailable) keeps its
   * rows owed: its next connect owes the delivery again. A provider that cannot run device
   * services (`capability_missing`) keeps them owed without a retry. Any other failure fails the
   * job after the others were tried, so the queue retries it; the rows stay owed either way, and
   * the sweep (`HostServiceStopSweepJob`) owes them again while the machine stays connected.
   *
   * Only a confirmed stop clears a row, with one exception: a deleted device's rows are settled
   * (deleted) without one, because the device record is gone and no machine can ever confirm
   * them. That rests on the device side: the deletion revokes the machine and closes it with 4003
   * "deleted" at once; a member's removal deletes their devices and the connection's credential
   * re-check closes it with 4003 within a minute; a later connect is refused with 401. On each of
   * those terminal ends (and on SIGTERM / SIGINT) `capybara-device` stops every service it runs,
   * host services included, before it exits (`serveStaged` disposes the device; packages/device,
   * "start: the program's end stops host services"); only a network loss keeps them running, and
   * the next connect then ends that way. A disabled account's devices are not deleted: their rows
   * stay owed until a machine confirms the stop.
   */
  async deliverOwedStops(data: HostServicesStopJobData): Promise<void> {
    let q = this.db
      .selectFrom("device_host_services as h")
      .innerJoin("devices as d", (j) =>
        j.onRef("d.id", "=", "h.device_id").onRef("d.org_id", "=", "h.org_id"),
      )
      .select([
        "h.org_id",
        "h.device_id",
        "h.extension",
        "h.service",
        "d.owner_account_id",
        "d.deleted_at",
      ])
      .where("h.stop_owed_at", "is not", null);
    if (data.extension !== undefined) q = q.where("h.extension", "=", data.extension);
    if (data.orgId !== undefined) q = q.where("h.org_id", "=", data.orgId);
    if (data.deviceId !== undefined) q = q.where("h.device_id", "=", data.deviceId);
    // every org when the extension was disabled on the deployment (no orgId): the job then runs
    // as the platform (runJob) and delivers each stop in its own org below
    const rows = await q.execute();
    const failed: unknown[] = [];
    for (const r of rows) {
      if (r.deleted_at !== null) {
        // the device is gone: its machine is closed (4003) or refused (401), and capybara-device
        // stops its host services at that terminal end (see above); nothing can confirm it here
        await withOrgScope(r.org_id, () => this.settle(r));
        continue;
      }
      if (r.owner_account_id === null) continue;
      const use = useOf(r.org_id, r.owner_account_id, r.device_id, null);
      let err: unknown;
      try {
        // each stop in its device's org (a deployment-wide job reads every org's owed stops)
        err = await withOrgScope(r.org_id, () =>
          this.locks.run(
            placementLockKey(r.device_id, r.extension, r.service),
            { ttlMs: PLACEMENT_LOCK_TTL_MS, waitMs: PLACEMENT_LOCK_WAIT_MS },
            () => this.deliverOne(r, use),
          ),
        );
      } catch (e) {
        // a placement busy past the wait (a long start) stays owed; the others go on
        err = e;
      }
      if (err !== null) failed.push(err);
    }
    if (failed.length > 0)
      throw new Error(`${failed.length} owed host service stop(s) failed; retried by the queue`, {
        cause: failed[0],
      });
  }

  /**
   * One owed stop, under its placement lock: read again (an ensure may have delivered it), sent,
   * and the row deleted once the machine confirmed it. Null when delivered or kept owed for an
   * away machine; the error otherwise.
   */
  private async deliverOne(
    r: { org_id: string; device_id: string; extension: string; service: string },
    use: SandboxUseContext,
  ): Promise<unknown> {
    const still = await this.db
      .selectFrom("device_host_services")
      .select("stop_owed_at")
      .where("org_id", "=", r.org_id)
      .where("device_id", "=", r.device_id)
      .where("extension", "=", r.extension)
      .where("service", "=", r.service)
      .executeTakeFirst();
    if (still?.stop_owed_at == null) return null;
    try {
      await this.sandbox.withDeviceServices(
        use,
        requireHostServices,
        (h, p, sig) =>
          (p.stopService as NonNullable<DeviceServiceMethods["stopService"]>)(
            h,
            deviceServiceId(r.extension, r.service),
            sig,
          ),
        AbortSignal.timeout(STOP_JOB_DEVICE_TIMEOUT_MS),
      );
    } catch (err) {
      // away: the stop stays owed, delivered on the machine's next connect
      if (
        isDeviceOfflineError(err) ||
        err instanceof SandboxProviderUnreachableError ||
        (err instanceof ApiError &&
          (err.code === "device.unavailable" || err.code === "sandbox.unavailable"))
      ) {
        this.log.info("host service stop stays owed until the machine is back", {
          extension: r.extension,
          orgId: r.org_id,
          deviceId: r.device_id,
          service: r.service,
        });
        return null;
      }
      // a provider that cannot run device services never will: no retry, the stop stays owed.
      // Said once per mark: the sweep owes the delivery again every window while the machine
      // stays connected, and those deliveries log at debug only
      if (isProviderRefusal(err, "capability_missing")) {
        const fields = {
          extension: r.extension,
          orgId: r.org_id,
          deviceId: r.device_id,
          service: r.service,
        };
        const msg = "host service stop stays owed: the device's provider cannot stop it";
        if (Date.now() - still.stop_owed_at.getTime() < HOST_STOP_REOWE_AFTER_MS)
          this.log.warn(msg, fields);
        else this.log.debug(msg, fields);
        return null;
      }
      this.log.warn("owed host service stop not delivered", {
        extension: r.extension,
        orgId: r.org_id,
        deviceId: r.device_id,
        service: r.service,
        err,
      });
      return err;
    }
    // confirmed: nothing of it runs (a later switch-off's mark has nothing left to stop)
    await this.settle(r);
    return null;
  }

  /** Deletes an owed placement whose stop was confirmed (or whose device is deleted). */
  @Transactional()
  private async settle(r: {
    org_id: string;
    device_id: string;
    extension: string;
    service: string;
  }): Promise<void> {
    await this.db
      .deleteFrom("device_host_services")
      .where("org_id", "=", r.org_id)
      .where("device_id", "=", r.device_id)
      .where("extension", "=", r.extension)
      .where("service", "=", r.service)
      .where("stop_owed_at", "is not", null)
      .execute();
  }

  /**
   * Records the placement of the service on the admitted device: `null` writes the intent (the row
   * as it is, or a new one with no start yet), a start its digest and time. It never touches an
   * owed stop: only a confirmed stop clears that ({@link clearOwed}, {@link deliverOwedStops}).
   * Its own transaction, under the placement lock taken outside it.
   */
  @Transactional()
  private async place(
    a: Admitted,
    extension: string,
    service: string,
    started: { digest: string; startedAt: string | null } | null,
  ): Promise<void> {
    const startedAt =
      started?.startedAt != null && !Number.isNaN(Date.parse(started.startedAt))
        ? new Date(started.startedAt)
        : null;
    await this.db
      .insertInto("device_host_services")
      .values({
        org_id: a.orgId,
        device_id: a.deviceId,
        extension,
        service,
        digest: started?.digest ?? null,
        started_at: started === null ? null : startedAt,
      })
      .onConflict((oc) =>
        started === null
          ? oc.columns(["device_id", "extension", "service"]).doNothing()
          : oc
              .columns(["device_id", "extension", "service"])
              .doUpdateSet({ digest: started.digest, started_at: startedAt }),
      )
      .execute();
  }

  /**
   * Runs `fn` under the placement lock of (device, extension, service): starts, explicit stops and
   * owed stop deliveries of one placement never interleave. Taken outside any transaction, one at
   * a time (never two placement locks at once).
   */
  private withPlacement<T>(
    a: Admitted,
    extension: string,
    service: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.locks.run(
      placementLockKey(a.deviceId, extension, service),
      { ttlMs: PLACEMENT_LOCK_TTL_MS, waitMs: PLACEMENT_LOCK_WAIT_MS, signal: a.signal },
      fn,
    );
  }

  /** The owed stop mark of the placement, or null. */
  private async owedMark(a: Admitted, extension: string, service: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom("device_host_services")
      .select("stop_owed_at")
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .executeTakeFirst();
    return row?.stop_owed_at ?? null;
  }

  /**
   * After a confirmed stop: deletes the placement only while its owed mark is still `mark` (a
   * switch-off that bumped it since keeps it). Whether it was deleted.
   */
  @Transactional()
  private async clearOwed(
    a: Admitted,
    extension: string,
    service: string,
    mark: Date,
  ): Promise<boolean> {
    const r = await this.db
      .deleteFrom("device_host_services")
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      // the mark as read back (milliseconds; PG keeps microseconds)
      .where("stop_owed_at", ">=", mark)
      .where("stop_owed_at", "<", new Date(mark.getTime() + 1))
      .executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }

  /**
   * Why a host service of `caller` may not start or keep running now, or null. In a short
   * transaction of its own:
   * - the extension is on in the org and on the deployment, read with `FOR SHARE` on the org row
   *   and the `extension_installs` row: an org switch-off locks the org and a deployment
   *   switch-off or a promotion updates the install before it marks placements owed, so one still
   *   open waits this read out and is then seen (never a stale answer while its placement UPDATE
   *   missed a row inserted meanwhile);
   * - the calling revision's live grant still serves `permissions.deviceaccess.host:<service>`,
   *   read with its grant row `FOR SHARE` (a revocation still open is waited out and seen);
   * - when the install's approved revision is another one (a draining instance of an older
   *   revision, a promotion committed meanwhile), its grant serves the key too: a promotion to a
   *   revision that drops the service owes the stops of the rows it saw, and a start after it
   *   is refused here.
   * An instance with no revision record is governed by no grant (only the switches apply).
   * Called with the placement lock held, never the other way round.
   */
  @Transactional()
  private async startRefusal(
    caller: DeviceAccessCaller,
    orgId: string,
    service: string,
  ): Promise<DeviceAccessError | null> {
    await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .forShare()
      .executeTakeFirst();
    // deployment-wide: the extension's install record (none for a config-declared extension)
    const install = await this.db
      .selectFrom("extension_installs")
      .select(["desired_state", "approved_version", "approved_sha512"])
      .where("name", "=", caller.extension)
      .forShare()
      .executeTakeFirst();
    if (install !== undefined && install.desired_state !== "enabled")
      return notEnabled(caller.extension);
    if (!(await isExtensionEnabled(this.db, orgId, caller.extension)))
      return notEnabled(caller.extension);
    const own = await instanceRevision(this.db, caller.extension, {
      ...(caller.sha256 !== undefined && { sha256: caller.sha256 }),
      ...(caller.revision !== undefined && { revision: caller.revision }),
    });
    if (own === undefined) return null;
    const key = `${DEVICE_HOST_KEY_PREFIX}${service}`;
    if (own === null || !(await grantServesLocked(this.db, own, key)))
      return hostKeyRevoked(caller.extension, service);
    const approved =
      install?.approved_version != null && install.approved_sha512 != null
        ? {
            plugin: caller.extension,
            version: install.approved_version,
            sha512: install.approved_sha512,
          }
        : undefined;
    if (
      approved !== undefined &&
      (approved.version !== own.version || approved.sha512 !== own.sha512) &&
      !(await grantServesLocked(this.db, approved, key))
    )
      return hostKeyDropped(caller.extension, service);
    return null;
  }

  /**
   * After a start or a found running service: when it may not run now ({@link startRefusal}: the
   * extension switched off, the host key revoked, or a promotion dropped it while the machine
   * worked), the placement is marked owed and its delivery owed, so the stop is never lost.
   */
  private async oweIfOff(caller: DeviceAccessCaller, a: Admitted, service: string): Promise<void> {
    if ((await this.startRefusal(caller, a.orgId, service)) === null) return;
    await this.oweStop(a.orgId, a.deviceId, caller.extension, service);
  }

  @Transactional()
  private async oweStop(
    orgId: string,
    deviceId: string,
    extension: string,
    service: string,
  ): Promise<void> {
    const rows = await this.db
      .updateTable("device_host_services")
      .set({ stop_owed_at: sql<Date>`now()` as unknown as Date })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .returning(owedMarkMicros.as("mark"))
      .execute();
    const mark = latestMark(rows);
    if (mark !== null)
      await oweHostServicesDelivery(this.outbox, { orgId, deviceId, extension }, mark);
  }

  /** Deletes the placement (a confirmed stop, or a start refused before anything ran). */
  @Transactional()
  private async unplace(a: Admitted, extension: string, service: string): Promise<void> {
    await this.db
      .deleteFrom("device_host_services")
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .execute();
  }

  /**
   * Admits a call (steps 2 to 5 of the class comment; step 1 is the caller's): the person, the
   * device and the use the call works on.
   */
  private async admit(
    caller: DeviceAccessCaller,
    r: Resolved,
    opts: { gate: boolean; timeoutMs?: number; signing?: boolean },
  ): Promise<Admitted> {
    await this.assertEnabled(caller, r.orgId);
    const call = r.call;
    if (call !== null) {
      // the trigger account acts only when it is the conversation's owner (group threads,
      // another member's message): never for the owner by anyone else's word
      if (call.ownerAccountId === undefined || call.accountId !== call.ownerAccountId)
        throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
      const root =
        callScopeOf(call)?.facts?.rootConversationId ??
        (await rootConversationOf(this.db, call.conversationId));
      const conv = await this.db
        .selectFrom("conversations")
        .select(["account_id"])
        .where("id", "=", root)
        .where("org_id", "=", call.orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (conv === undefined)
        throw new DeviceAccessError("no_device", "The conversation does not exist.");
      // the owner of the conversation itself, not only by the call's word
      if (conv.account_id !== call.accountId)
        throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
    } else if (!(await this.isMember(r.orgId, r.accountId))) throw notPersonal();
    // the tool's chosen device must be a machine of the conversation's owner (the trigger account)
    await this.assertPersonalMachine(r.orgId, r.accountId, r.deviceId, opts.signing);
    return {
      orgId: r.orgId,
      accountId: r.accountId,
      deviceId: r.deviceId,
      use: useOf(r.orgId, r.accountId, r.deviceId, call),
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
    signing = false,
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
    if (signing && !deviceHasOwner(provider))
      throw new DeviceAccessError("signature_unavailable", SIGNATURE_UNAVAILABLE_TEXT);
    if (provider !== undefined && !deviceHasOwner(provider))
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
   * (step 5) when the call is gated: read inside the use and before anything reaches the machine's
   * services ({@link HostServiceGate.admit}: `fn` is dispatched under the gate's shared authority
   * locks). The machine's consent refusal (step 6) becomes the kernel's own text.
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
        (h, p, sig) =>
          a.gate
            ? this.gate.admit(
                a.orgId,
                a.deviceId,
                () => {
                  throw new HostConsentNever();
                },
                () => fn(h, p, sig),
                a.retryEnrollment,
              )
            : fn(h, p, sig),
        a.signal,
      );
    } catch (e) {
      const refusal = signedApprovalRefusalOf(e);
      if (refusal)
        throw new DeviceAccessError(
          "approval_signature_invalid",
          SIGNATURE_REFUSAL_TEXT[refusal.reason],
        );
      // the kernel's own refusal (step 5), told apart from a provider's of the same class
      const gateClosed = e instanceof HostConsentNever;
      if (gateClosed || isProviderRefusal(e, "host_consent_missing")) {
        const id = deviceServiceId(caller.extension, service);
        const details: DeviceConsentRefusalDetails | undefined = gateClosed
          ? { reason: "never" }
          : consentDetailsOf(e);
        this.log.info("Host service refused for consent", {
          orgId: a.orgId,
          deviceId: a.deviceId,
          service: id,
          reason: details?.reason ?? "unknown",
          ...(details?.prompt !== undefined && { prompt: details.prompt }),
        });
        throw new DeviceAccessError(
          "host_consent_missing",
          gateClosed ? HOST_CONSENT_NEVER_TEXT : hostConsentText(details, id),
          { cause: e, ...(details !== undefined && { details }) },
        );
      }
      if (e instanceof DeviceAccessError) throw e;
      // a provider that cannot run device services, refused with its own SDK copy's class
      if (isProviderRefusal(e, "capability_missing"))
        throw new DeviceAccessError("capability_missing", (e as Error).message, { cause: e });
      throw deviceRefusal(e, this.log);
    }
  }

  /**
   * One audit row per new process: whichever call saw the start first writes it (a check, then
   * the insert, as `device.service_started` does), in one transaction.
   */
  @Transactional()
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
      throw notEnabled(caller.extension);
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
 * A provider's `DeviceAccessError` with `code`, matched by name and code, never `instanceof`: a
 * provider may carry its own SDK copy (`host_consent_missing`: the owner has not allowed the
 * service; `capability_missing`: the provider cannot run device services).
 */
export function isProviderRefusal(
  e: unknown,
  code: "host_consent_missing" | "capability_missing",
): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { name?: unknown }).name === "DeviceAccessError" &&
    (e as { code?: unknown }).code === code
  );
}

/** The host gate's refusal inside the device's use (step 5), before any provider call. */
class HostConsentNever extends Error {
  constructor() {
    super(HOST_CONSENT_NEVER_TEXT);
    this.name = "HostConsentNever";
  }
}

function hostKeyRevoked(extension: string, service: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The platform revoked the host service ${service} for this revision of ${extension}; a super admin can restore it.`,
  );
}

function hostKeyDropped(extension: string, service: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The approved revision of ${extension} does not run the host service ${service}; this older revision is being replaced.`,
  );
}

function notEnabled(extension: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The extension ${extension} is not enabled in the organization.`,
  );
}

function notPersonal(cause?: unknown): DeviceAccessError {
  return new DeviceAccessError(
    "not_personal_device",
    "Host services run only on the person's own personal device; this device is not theirs.",
    cause === undefined ? undefined : { cause },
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

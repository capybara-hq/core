import {
  DEVICE_SERVICE_ROLL_CHECK,
  DeviceAccessError,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  deviceServiceFilesDigest,
  deviceServiceId,
  parseRollCheck,
  type ToolCallContext,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import type { ReviewRecord } from "../../conversations/events.js";
import { DEVICE_ACCESS_NOT_OWNER_TEXT } from "../../extensions/isolated/codecs/device-access.js";
import { launchCommand } from "../../sandbox/review/service-launch.js";
import { BROWSER_SERVICE } from "../../sandbox/service-networks.js";
import { assertServiceSpec } from "../../sandbox/service-spec.js";
import type { SandboxUseContext } from "../../sandbox/use-context.js";
import {
  type CallScope,
  callScopeOf,
  liveCallIdentity,
  whileDeviceStarting,
} from "../../tools/call-scope.js";
import {
  asNamed,
  assertCallOwner,
  assertDeclared,
  hostSpecRefused,
  launchArgv,
  launchEntry,
  refusal,
} from "./helpers.js";
import {
  type DeviceAccessCaller,
  type DeviceAccessHost,
  ROLL_CHECK_TIMEOUT_MS,
  ROLL_HOLD_CAP_MS,
  ROLL_HOLD_PREFIX,
} from "./types.js";

/**
 * Starts the service in the call's device, or finds it running. An `ifRunning` ensure first
 * (never starts anything): a running service is kept with no review. A stopped one is
 * launched only after the command review saw the command as it runs
 * (`env K=V … node <codeDir ?? stateDir>/<entry> <args…>`, the state directory as its working
 * directory) and allowed it; anything else refuses it (fail closed). The verdict is recorded
 * on the call (the call scope) and a start is audited `device.service_started`.
 */
export async function ensureService(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  call: ToolCallContext,
  spec: DeviceServiceSpec,
): Promise<DeviceServiceStatus> {
  // a timeout while this runs says the device was still starting (the tool pipeline's text)
  return whileDeviceStarting(call, () => ensureServiceNow(host, caller, call, spec));
}

async function ensureServiceNow(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  call: ToolCallContext,
  spec: DeviceServiceSpec,
): Promise<DeviceServiceStatus> {
  const { name, providerSpec, scope, facts, identity } = prepareEnsureInput(caller, call, spec);
  const use = await host.callUse(call, facts.rootConversationId, scope);
  const ensure = createEnsureRunner(host, caller, call, use, providerSpec, name, identity);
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
    if (await holdRoll(host, caller, use, providerSpec.name, name, digest, call.signal))
      return found;
  }
  // A stopped service is started on the caller's files even when the caller is draining (its
  // call still needs the service): the next call of the current instance rolls it forward, one
  // restart more during an upgrade.
  const { argv, record } = await reviewServiceLaunch(
    host,
    call,
    facts,
    scope,
    use,
    providerSpec,
    name,
    found,
  );
  return startReviewedService(
    host,
    caller,
    call,
    use,
    providerSpec,
    name,
    digest,
    argv,
    record,
    runsSpec,
    ensure,
  );
}

function prepareEnsureInput(
  caller: DeviceAccessCaller,
  call: ToolCallContext,
  spec: DeviceServiceSpec,
) {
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
  return { name, providerSpec, scope, facts, identity };
}

type EnsureRunner = (
  ifRunning: boolean,
  launch?: { intentId: string; previousStart: string | null },
) => Promise<DeviceServiceStatus>;

function createEnsureRunner(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  call: ToolCallContext,
  use: SandboxUseContext,
  providerSpec: DeviceServiceSpec,
  name: string,
  identity: ReturnType<typeof liveCallIdentity>,
): EnsureRunner {
  return async (ifRunning, launch) => {
    try {
      return asNamed(
        await host.services.ensure(use, providerSpec, call.signal, {
          ifRunning,
          ...(launch && { launch }),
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
      throw refusal(e, host.log);
    }
  };
}

async function reviewServiceLaunch(
  host: DeviceAccessHost,
  call: ToolCallContext,
  facts: NonNullable<CallScope["facts"]>,
  scope: CallScope,
  use: SandboxUseContext,
  providerSpec: DeviceServiceSpec,
  name: string,
  found: DeviceServiceStatus,
): Promise<{ argv: string[]; record: ReviewRecord }> {
  const reviewFacts = await host.devices.reviewFacts(
    call.orgId,
    facts.rootConversationId,
    call.conversationId,
  );
  if (reviewFacts === null || reviewFacts.deviceId !== use.deviceId)
    throw new DeviceAccessError("no_device", "The conversation has no device to run in.");
  const argv = launchArgv(providerSpec, found);
  const verdict = await host.review.review({
    orgId: call.orgId,
    conversationId: facts.rootConversationId,
    runId: facts.runId,
    accountId: call.accountId,
    toolKey: "Bash",
    input: { command: launchCommand(argv) },
    // the kernel's own fact: this command is the extension's declared service (`allow.service`)
    serviceEntry: launchEntry(providerSpec, found),
    ...(reviewFacts.localDevice && {
      serviceLaunch: {
        deviceId: use.deviceId,
        name: providerSpec.name,
        entry: providerSpec.entry,
        codeDir: found.codeDir,
        argv,
      },
    }),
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
  return { argv, record };
}

async function startReviewedService(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  call: ToolCallContext,
  use: SandboxUseContext,
  providerSpec: DeviceServiceSpec,
  name: string,
  digest: string,
  argv: string[],
  record: ReviewRecord,
  runsSpec: (st: DeviceServiceStatus) => boolean,
  ensure: EnsureRunner,
): Promise<DeviceServiceStatus> {
  // another call may have started it since the first look (that call audits its own start):
  // found running now, this call started nothing and audits nothing
  const raced = await ensure(true);
  if (raced.state === "running" && runsSpec(raced)) return raced;
  // another call started it on other files meanwhile, or the review took long enough for a
  // person to take over: the same holds as at the first look
  if (
    raced.state === "running" &&
    (await holdRoll(host, caller, use, providerSpec.name, name, digest, call.signal))
  )
    return raced;
  // Commit the reviewed intent under the run claim before dispatch. Reach cleanup
  // must treat even an unconfirmed launch as potentially running.
  const rolled = raced.state === "running";
  const intentId = await host.recordAuthorizedServiceLaunch(call, use.deviceId, {
    extension: caller.extension,
    service: name,
    serviceId: providerSpec.name,
    deviceId: use.deviceId,
    argv,
    decision: record.decision,
    rule: record.rule,
    // a roll replaces a process running other files; a start follows a stopped service
    reason: rolled ? "files_changed" : "start",
    filesDigest: digest,
    ...(rolled && {
      replacedStartedAt: raced.startedAt,
      ...(raced.filesDigest !== undefined && { replacedFilesDigest: raced.filesDigest }),
    }),
  });
  const started = await ensure(false, { intentId, previousStart: raced.startedAt });
  // a provider that reports the digest but kept the old files would have every later call
  // reviewed again for nothing: a broken provider, said as such
  if (started.state === "running" && !runsSpec(started)) {
    host.log.error("device provider kept a service on other files after a start", {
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
  return started;
}

/**
 * Whether a roll of a running service onto `digest` is held now ({@link rollHeld}), logged
 * with the reason when it is.
 */
async function holdRoll(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  use: SandboxUseContext,
  serviceId: string,
  name: string,
  digest: string,
  signal: AbortSignal,
): Promise<boolean> {
  const held = await rollHeld(host, caller, use, serviceId, digest, signal);
  if (held === null) return false;
  host.log.info("device service roll deferred", {
    extension: caller.extension,
    service: name,
    deviceId: use.deviceId,
    reason: held,
  });
  return true;
}

/**
 * Whether the calling extension instance is draining, superseded on this replica, or behind the
 * deployment's enabled package.
 */
async function staleCallerReason(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
): Promise<string | null> {
  if (caller.superseded?.() === true) return "superseded: the calling instance is draining";
  const sha = caller.sha256 ?? null;
  if (sha === null) return null;
  const loaded = host.registry.current(caller.extension);
  if (loaded === undefined || (loaded.sha256 ?? null) !== sha)
    return "superseded: this replica runs another package of the extension";
  // deployment-wide: the extension's install record, not an org's data
  const row = await host.db
    .selectFrom("extension_installs")
    .select("sha256")
    .where("name", "=", caller.extension)
    .where("desired_state", "=", "enabled")
    .executeTakeFirst();
  if (row !== undefined && row.sha256 !== sha)
    return "stale: the deployment enabled another package of the extension";
  return null;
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
async function rollHeld(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  use: SandboxUseContext,
  serviceId: string,
  digest: string,
  signal: AbortSignal,
): Promise<string | null> {
  const stale = await staleCallerReason(host, caller);
  if (stale !== null) return stale;
  try {
    // abort-any(rare): once per device service roll check
    const answer = await host.services.request(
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
      if ((await host.redis.hsetnx(key, "first", String(now))) === 1)
        await host.redis.pexpire(key, ROLL_HOLD_CAP_MS * 2);
      const first = Number(await host.redis.hget(key, "first"));
      if (Number.isFinite(first) && now - first >= ROLL_HOLD_CAP_MS) {
        host.log.warn("device service roll no longer held by its busy answer", {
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

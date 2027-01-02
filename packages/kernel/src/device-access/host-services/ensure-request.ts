import {
  type DeviceAccessCtx,
  DeviceAccessError,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  deviceServiceFilesDigest,
  deviceServiceId,
  isDeviceRequestNotSent,
} from "@capybara-hq/plugin-sdk";
import { readEnrollment } from "../../devices/owner-consent.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { nameOnlySpec } from "../../sandbox/device-services.js";
import { baselineRules } from "../../sandbox/operation-rules.js";
import { assertServiceSpec } from "../../sandbox/service-spec.js";
import { callScopeOf, whileDeviceStarting } from "../../tools/call-scope.js";
import type { DeviceAccessCaller } from "../device-access.service.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { hostPlan, missing, restarting } from "../host-intents.js";
import { localRequest } from "../local-admissions.js";
import type { HostInvocation } from "../person-handles.js";
import { HOST_SCOPE_TEXT } from "../scope-text.js";
import { admitCall, assertDeclared, runOnDevice } from "./admission.js";
import { ensureOf, PERSON_REQUEST_SLACK_MS, requireHostServices } from "./errors.js";
import {
  oweIfOff,
  readOwedMark,
  readPlacement,
  requireCurrentAttempt,
  requireIntent,
} from "./placements.js";
import { checkRecovery, stopUnconfirmed } from "./recovery.js";
import { agentServiceStates } from "./state.js";
import type { Admitted, HostAt, HostServiceHost } from "./types.js";

/**
 * Starts the host service on the person's machine, or finds it running on these files. A
 * service running other files (the extension was upgraded) is started again on the spec's
 * files, which needs the owner's consent to them again. The placement row is written before the
 * machine is asked to start anything, and the extension's enablement is read again after it,
 * so a switch-off that commits meanwhile either marks the row owed or refuses this start. A
 * start that made a new process writes one `HOST_SERVICE_STARTED_ACTION` audit row.
 */
export async function ensureHostService(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  at: HostAt,
  rawSpec: DeviceServiceSpec,
  rotation?: string,
): Promise<DeviceServiceStatus> {
  const spec = structuredClone(rawSpec);
  const name = spec.name;
  await assertDeclared(host, caller, name);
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
  const r = host.resolveAt(at, caller.extension);
  const setup = r.setup;
  if (setup) setup.attempts++;
  if (r.call !== null && callScopeOf(r.call)?.watch === true)
    throw new Error(
      `plugin ${caller.extension}: ctx.deviceAccess.ensureHostService is not allowed in a tool watcher; a watcher's requests only reach a running service`,
    );
  let stage: "host.prepare" | "host.probe" | "host.intent" | "host.install" | "host.complete" =
    "host.prepare";
  const localSetup = id === LOCAL_SERVICE && !r.invocation && !rotation && !r.call;
  const explicitSetup =
    localSetup &&
    setup?.extension === caller.extension &&
    setup.deviceId === r.deviceId &&
    setup.attempts === 1;
  const requireUnsent = (ready: boolean) =>
    id === LOCAL_SERVICE && !rotation && !explicitSetup && (localSetup || !ready);
  const start = async (): Promise<DeviceServiceStatus> => {
    const a = await admitCall(host, caller, r, { gate: true });
    const digest = deviceServiceFilesDigest(spec.files);
    a.digest = digest;
    return host.withPlacement(a, caller.extension, name, async () => {
      if (rotation) {
        const denied = await host.startRefusal(caller, a.orgId, name);
        if (denied) throw denied;
      }
      const placement = await host.orderedHostWrite(a, () =>
        host.intents.prepare(
          a,
          hostPlan(caller, spec),
          !r.call && !rotation,
          rotation,
          r.invocation,
          explicitSetup,
        ),
      );
      // Only the committed prepare result can report a new first-message review.
      if (placement === "startReviewRequested") throw missing(placement);
      if (placement === "retiring") throw stopUnconfirmed();
      if (placement === "rotating") throw restarting();
      if ("intentId" in placement) {
        // An outer transaction may still roll back. A late commit may outlive the UI action.
        if (setup && setup.extension === caller.extension && setup.deviceId === a.deviceId)
          afterCommit(() => {
            if (r.live())
              setup.review = {
                deviceId: a.deviceId,
                intentId: placement.intentId,
                service: id,
                digest,
              };
          });
        throw missing();
      }
      if (id === LOCAL_SERVICE && !rotation && !placement.sealed)
        await checkLocalInstallation(host, a, caller.extension, explicitSetup);
      a.validate = async () => {
        const current = await readPlacement(
          host,
          {
            orgId: a.orgId,
            deviceId: a.deviceId,
            extension: caller.extension,
            service: name,
          },
          true,
        );
        const enrollment = await readEnrollment(host.db, a);
        const statusOk = placement.sealed
          ? current?.status === "sealed"
          : current !== undefined && ["installing", "ready"].includes(current.status);
        if (
          !current ||
          !enrollment ||
          current.account_id !== a.accountId ||
          current.machine_id !== enrollment.machineId ||
          current.epoch !== enrollment.ceiling.epoch ||
          current.placement_id !== placement.placementId ||
          current.digest !== digest ||
          !statusOk
        )
          throw restarting();
        if ("recovery" in placement && placement.recovery)
          await checkRecovery(host.db, a, placement.recovery, {
            machineId: enrollment.machineId,
            epoch: enrollment.ceiling.epoch,
            ceilingRevision: enrollment.ceiling.revision,
          });
        if (a.install) {
          await requireCurrentAttempt(host, a, placement.placementId);
          await requireIntent(host, a, caller.extension, name, placement.placementId);
        }
      };
      const { network } = await host.sandbox.devicePolicy({
        orgId: a.orgId,
        deviceId: a.deviceId,
      });
      stage = "host.probe";
      const found = await runOnDevice(host, caller, name, a, (h, p, sig) =>
        ensureOf(p)(
          h,
          nameOnlySpec(id),
          { rules: baselineRules(p.declarations, network), ifRunning: true },
          sig,
        ),
      );
      stage = "host.intent";
      // Owed stops run through exact retirement. An ensure cannot settle earlier debt.
      const owed = await readOwedMark(host, a, caller.extension, name);
      if (owed !== null) throw restarting();
      if (
        (placement.sealed || localSetup) &&
        (await reuseHostStart(host, a, placement, found, digest))
      )
        return { ...found, name };
      a.install = {
        requireUnsent: requireUnsent(placement.ready),
        orgId: a.orgId,
        deviceId: a.deviceId,
        extension: caller.extension,
        service: name,
        placementId: placement.placementId,
      };
      // intent first: the row exists before the machine is asked to start anything, so a
      // switch-off, revocation or promotion committing from here on marks it owed; one
      // committed before is seen below
      await host.orderedHostWrite(a, () =>
        host.place(a, caller.extension, name, placement.placementId, null),
      );
      const refused = await host.startRefusal(caller, a.orgId, name);
      if (refused !== null) {
        // nothing ran: no row; a service running on other files: its stop is owed
        if (found.state !== "running")
          await host.orderedHostWrite(a, () =>
            host.unplace(a, caller.extension, name, placement.placementId),
          );
        else await host.oweStop(a.orgId, a.deviceId, caller.extension, name);
        throw refused;
      }
      stage = "host.install";
      let dispatched = false;
      const started = await runOnDevice(host, caller, name, a, (h, p, sig) => {
        dispatched = true;
        return ensureOf(p)(
          h,
          providerSpec,
          {
            rules: baselineRules(p.declarations, network),
            placement: { placementId: placement.placementId, generation: placement.generation },
          },
          sig,
        );
      }).catch(async (e: unknown) => {
        // A machine refusal covers only this dispatch. Preserve earlier uncertainty.
        if (dispatched && e instanceof DeviceAccessError && e.code === "host_consent_missing")
          await host.orderedHostWrite(a, () =>
            host.unplaceUnstarted(a, caller.extension, name, placement.placementId),
          );
        throw e;
      });
      stage = "host.complete";
      if (started.state === "running" && started.filesDigest === digest) {
        await host.orderedHostWrite(a, () =>
          host.place(a, caller.extension, name, placement.placementId, {
            digest,
            startedAt: started.startedAt,
          }),
        );
        if (started.startedAt !== found.startedAt)
          await host.auditStart(caller, a, name, id, digest, started);
      } else
        host.log.warn("Host service start failed", {
          stage,
          reason: "CHECK_FAILED",
          orgId: r.orgId,
          deviceId: r.deviceId,
        });
      // switched off or revoked while the machine started it: the stop is owed again
      await oweIfOff(host, caller, a, name);
      return { ...started, name };
    });
  };
  try {
    return await (r.call !== null ? whileDeviceStarting(r.call, start) : start());
  } catch (error) {
    host.log.warn("Host service start failed", {
      stage,
      reason: failureReason(error),
      orgId: r.orgId,
      deviceId: r.deviceId,
    });
    throw error;
  }
}

async function checkLocalInstallation(
  host: HostServiceHost,
  a: Admitted,
  extension: string,
  explicitSetup: boolean,
) {
  const state = (
    await agentServiceStates(host.db, a.orgId, a.accountId, extension, a.deviceId)
  ).get(a.deviceId);
  if (state === "restarting") throw restarting();
  if (state === "stop_unconfirmed" && !explicitSetup) throw stopUnconfirmed();
  // Only a fresh setup action may send the very same installation again. A
  // name-only probe never proves which placement an unconfirmed process uses.
  if (
    (state === "pending" && !explicitSetup) ||
    state === "service_stopping" ||
    state === "stopping"
  )
    throw new DeviceAccessError(
      "provider_unavailable",
      "A previous host start or stop is still pending.",
    );
}

// A second setup click can wait for another replica to finish. Reuse only a
// confirmed start of this exact placement after a fresh gated probe.
async function reuseHostStart(
  host: HostServiceHost,
  a: Admitted,
  placement: { placementId: string; sealed: boolean },
  found: DeviceServiceStatus,
  digest: string,
) {
  if (found.state !== "running" || found.filesDigest !== digest) {
    if (placement.sealed) throw restarting();
    return false;
  }
  const tracked = await host.db
    .selectFrom("device_host_services as h")
    .innerJoin("device_service_placements as p", "p.placement_id", "h.placement_id")
    .leftJoin("device_host_service_starts as s", "s.placement_id", "h.placement_id")
    .select(["h.started_at", "s.state"])
    .where("p.org_id", "=", a.orgId)
    .where("p.status", "=", placement.sealed ? "sealed" : "ready")
    .where("h.org_id", "=", a.orgId)
    .where("h.device_id", "=", a.deviceId)
    .where("h.placement_id", "=", placement.placementId)
    .where("h.digest", "=", digest)
    .where("h.stop_owed_at", "is", null)
    .executeTakeFirst();
  if (placement.sealed && !tracked) throw restarting();
  return (
    placement.sealed ||
    (tracked?.state === "running" &&
      found.startedAt !== null &&
      tracked.started_at?.getTime() === Date.parse(found.startedAt))
  );
}

function failureReason(error: unknown) {
  if (error instanceof DeviceAccessError) {
    if (error.code === "host_consent_missing" || error.code === "capability_missing")
      return "GRANT_STALE";
    if (error.code === "provider_unavailable" || error.code === "no_device")
      return "TRANSPORT_UNAVAILABLE";
  }
  if (error instanceof Error && error.name === "TimeoutError") return "TRANSPORT_UNAVAILABLE";
  return "CHECK_FAILED";
}

/**
 * A stop has no ensure authority, including name-only probes. Keep both calls gated and recheck
 * placement, consent and policy between status and dispatch.
 */
async function requestTargetStop(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  a: Admitted,
  id: string,
  req: Parameters<DeviceAccessCtx["hostRequest"]>[1],
  placement: { placement_id: string; digest: string },
  invocation: HostInvocation,
): Promise<Uint8Array> {
  const body = localRequest(req.body);
  if (
    body.op !== "stop" ||
    body.conversationId !== invocation.conversationId ||
    id !== "local-agents.agents"
  )
    throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
  const guarded = <T>(send: () => Promise<T>, checkStop = false) =>
    host.gate.admit(
      a,
      id,
      placement.digest,
      () => {
        if (!a.live()) throw restarting();
        return send();
      },
      async () => {
        await host.admissions.validate(a, id, placement.placement_id);
        if (checkStop && (await invocation.stopFinished?.())) throw restarting();
      },
      async () => {
        const denied = await host.startRefusal(caller, a.orgId, req.service);
        if (denied) throw denied;
      },
    );
  const response = await host.sandbox.withTargetStop(
    a.use,
    body.conversationId,
    req.timeoutMs,
    async (instanceId, running, stop) => {
      await host.admissions.prepare(
        a,
        id,
        placement.placement_id,
        instanceId,
        req.body,
        invocation,
      );
      // Only a real status reply or a reply to this exact request settles
      // delivery. An unavailable instance never enters this callback.
      if (!(await guarded(running))) return { answer: undefined };
      return { answer: await guarded(stop, true) };
    },
    a.signal,
  );
  if (response) await invocation.stopAcknowledged?.();
  if (!response?.answer)
    throw new DeviceAccessError(
      "not_running",
      "The host service is not running; nothing was started.",
    );
  return response.answer;
}

/**
 * One request to the host service. `ifRunning` (forced in a watcher's call scope): a service
 * that is not running is refused `not_running` and nothing is started.
 */
export async function requestHostService(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  at: HostAt,
  rawReq: Parameters<DeviceAccessCtx["hostRequest"]>[1],
): Promise<Uint8Array> {
  const req = { ...rawReq, body: Uint8Array.from(rawReq.body) };
  await assertDeclared(host, caller, req.service);
  const id = deviceServiceId(caller.extension, req.service);
  const r = host.resolveAt(at, caller.extension);
  // a live call always carries the scope the kernel attached (resolveAt checked it)
  const scope = r.call !== null ? callScopeOf(r.call) : null;
  const ifRunning = req.ifRunning === true || scope?.watch === true;
  const a = await admitCall(host, caller, r, {
    gate: true,
    timeoutMs: req.timeoutMs + PERSON_REQUEST_SLACK_MS,
  });
  const placement = await readPlacement(host, {
    orgId: a.orgId,
    deviceId: a.deviceId,
    service: req.service,
    extension: caller.extension,
  });
  if (!placement) throw missing();
  if (placement.status !== "ready" && placement.status !== "sealed") throw restarting();
  a.digest = placement.digest;
  const refusal = await host.startRefusal(caller, a.orgId, req.service);
  if (refusal) throw refusal;
  const invocation = r.invocation;
  if (invocation?.call === "stop")
    return requestTargetStop(host, caller, a, id, req, placement, invocation);
  const { network } = await host.sandbox.devicePolicy({ orgId: a.orgId, deviceId: a.deviceId });
  if (ifRunning) {
    const st = await runOnDevice(host, caller, req.service, a, (h, p, sig) =>
      ensureOf(p)(
        h,
        nameOnlySpec(id),
        { rules: baselineRules(p.declarations, network), ifRunning: true },
        sig,
      ),
    );
    if (st.state !== "running")
      throw new DeviceAccessError(
        "not_running",
        `The host service ${req.service} is not running; nothing was started.`,
      );
  }
  // from here the service may act: a timeout of this call never says nothing was sent
  if (scope !== null) scope.reached = true;
  return host.sandbox.withDeviceServices(
    a.use,
    requireHostServices,
    async (h, p, sig) => {
      const prepared = await host.admissions.prepare(
        a,
        id,
        placement.placement_id,
        h.id,
        req.body,
        invocation,
      );
      let raw: Uint8Array;
      let invoked = false;
      try {
        const request = p.serviceRequest;
        if (!request)
          throw new DeviceAccessError("capability_missing", "Service requests are unavailable.");
        raw = await host.gate.admit(
          a,
          id,
          placement.digest,
          () => {
            if (invoked || !a.live()) throw restarting();
            invoked = true;
            return request(h, id, req.body, {
              timeoutMs: req.timeoutMs,
              signal: sig,
              ...(prepared && { admission: prepared.admission }),
            });
          },
          () => host.admissions.validate(a, id, placement.placement_id, prepared),
          async () => {
            const denied = await host.startRefusal(caller, a.orgId, req.service);
            if (denied) throw denied;
          },
        );
      } catch (e) {
        if (prepared)
          await host.admissions.finish(
            prepared,
            undefined,
            !invoked || (prepared.admission.action.kind === "answer" && isDeviceRequestNotSent(e)),
          );
        throw e;
      }
      if (prepared) await host.admissions.finish(prepared, raw);
      return raw;
    },
    a.signal,
  );
}

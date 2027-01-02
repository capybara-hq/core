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
import { OfflineBeforeEnqueue } from "../../sandbox/request-not-sent.js";
import { assertServiceSpec } from "../../sandbox/service-spec.js";
import { callScopeOf, whileDeviceStarting } from "../../tools/call-scope.js";
import type { DeviceAccessCaller } from "../device-access.service.js";
import { hostPlan, missing, restarting } from "../host-intents.js";
import { localRequest } from "../local-admissions.js";
import type { HostInvocation } from "../person-handles.js";
import { HOST_SCOPE_TEXT } from "../scope-text.js";
import { admitCall, assertDeclared, runOnDevice } from "./admission.js";
import { ensureOf, PERSON_REQUEST_SLACK_MS, requireHostServices } from "./errors.js";
import { oweIfOff, readOwedMark, readPlacement, requireIntent } from "./placements.js";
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
        ),
      );
      // Only the committed prepare result can report a new first-message review.
      if (placement === "startReviewRequested") throw missing(placement);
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
        if (a.install) await requireIntent(host, a, caller.extension, name, placement.placementId);
      };
      const { network } = await host.sandbox.devicePolicy({
        orgId: a.orgId,
        deviceId: a.deviceId,
      });
      const found = await runOnDevice(host, caller, name, a, (h, p, sig) =>
        ensureOf(p)(
          h,
          nameOnlySpec(id),
          { rules: baselineRules(p.declarations, network), ifRunning: true },
          sig,
        ),
      );
      // Owed stops run through exact retirement. An ensure cannot settle earlier debt.
      const owed = await readOwedMark(host, a, caller.extension, name);
      if (placement.sealed) {
        const tracked = await host.db
          .selectFrom("device_host_services")
          .select("placement_id")
          .where("org_id", "=", a.orgId)
          .where("device_id", "=", a.deviceId)
          .where("placement_id", "=", placement.placementId)
          .where("digest", "=", digest)
          .where("stop_owed_at", "is", null)
          .executeTakeFirst();
        if (!tracked || owed !== null || found.state !== "running" || found.filesDigest !== digest)
          throw restarting();
        return { ...found, name };
      }
      if (owed !== null) throw restarting();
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
      a.install = {
        orgId: a.orgId,
        deviceId: a.deviceId,
        extension: caller.extension,
        service: name,
        placementId: placement.placementId,
      };
      const started = await runOnDevice(host, caller, name, a, (h, p, sig) =>
        ensureOf(p)(
          h,
          providerSpec,
          {
            rules: baselineRules(p.declarations, network),
            placement: { placementId: placement.placementId, generation: placement.generation },
          },
          sig,
        ),
      ).catch(async (e: unknown) => {
        // The owner denied this start on the machine: nothing runs for this placement, so the
        // row written as its intent goes (a row of a service already running stays)
        if (e instanceof DeviceAccessError && e.code === "host_consent_missing")
          await host.orderedHostWrite(a, () =>
            host.unplaceUnstarted(a, caller.extension, name, placement.placementId),
          );
        throw e;
      });
      if (started.state === "running" && started.filesDigest === digest) {
        await host.orderedHostWrite(a, () =>
          host.place(a, caller.extension, name, placement.placementId, {
            digest,
            startedAt: started.startedAt,
          }),
        );
        if (started.startedAt !== found.startedAt)
          await host.auditStart(caller, a, name, id, digest, started);
      }
      // switched off or revoked while the machine started it: the stop is owed again
      await oweIfOff(host, caller, a, name);
      return { ...started, name };
    });
  };
  return r.call !== null ? whileDeviceStarting(r.call, start) : start();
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
            !invoked ||
              (prepared.admission.action.kind === "answer" &&
                (isDeviceRequestNotSent(e) || e instanceof OfflineBeforeEnqueue)),
          );
        // The isolated transport carries non-delivery across the provider
        // boundary. Preserve the public offline error for the caller.
        if (
          e instanceof Error &&
          isDeviceRequestNotSent(e) &&
          e.cause instanceof OfflineBeforeEnqueue
        )
          throw e.cause;
        throw e;
      }
      if (prepared) await host.admissions.finish(prepared, raw);
      return raw;
    },
    a.signal,
  );
}

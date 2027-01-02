import {
  DeviceAccessError,
  deviceServiceId,
  type PersonalDeviceView,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { deviceRoot } from "../../devices/conversation-policy.js";
import { ApiError } from "../../errors.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import type { DeviceCallAuthority } from "../../sandbox/device-call-authority.js";
import { deviceHasOwner } from "../../sandbox/device-owner.js";
import type { DeviceServiceMethods } from "../../sandbox/sandbox.service.js";
import { hostCall } from "../../tools/host-call.js";
import type { DeviceAccessCaller } from "../device-access.service.js";
import { HOST_SCOPE_TEXT } from "../scope-text.js";
import {
  consentDetailsOf,
  deviceRefusal,
  HOST_NOT_OWNER_TEXT,
  hostConsentText,
  isProviderRefusal,
  notEnabled,
  notPersonal,
  PERSON_SCOPE_TIMEOUT_MS,
  requireHostServices,
} from "./errors.js";
import { isHostRotation } from "./state.js";
import {
  type Admitted,
  authorityFits,
  type HostServiceHost,
  type Resolved,
  useOf,
} from "./types.js";

/**
 * Step 1 of the admission: the service is one of the approved manifest's host services, and the
 * extension did not come from an org-owned catalog item.
 */
export async function assertDeclared(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  service: string,
): Promise<void> {
  if (!(caller.hostServices ?? []).includes(service))
    throw new DeviceAccessError(
      "host_not_declared",
      `The device service ${JSON.stringify(service)} is not declared in permissions.deviceAccess.hostServices of ${caller.extension}.`,
    );
  if (await isOrgOwned(host, caller.extension))
    throw new DeviceAccessError(
      "host_not_declared",
      `${caller.extension} is an organization's own plugin; only platform plugins may run host services.`,
    );
}

/** Whether the extension came from an org-owned catalog item (its install's or a source's). */
async function isOrgOwned(host: HostServiceHost, extension: string): Promise<boolean> {
  const row = await host.db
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

export async function assertEnabled(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  orgId: string,
): Promise<void> {
  if (!(await isExtensionEnabled(host.db, orgId, caller.extension)))
    throw notEnabled(caller.extension);
}

export async function isMember(
  host: HostServiceHost,
  orgId: string,
  accountId: string,
): Promise<boolean> {
  const m = await host.db
    .selectFrom("memberships")
    .select("account_id")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  return m !== undefined;
}

/**
 * Admits a call (steps 2 to 5 of `HostServiceAccess`; step 1 is the caller's): the person, the
 * device and the use the call works on.
 */
export async function admitCall(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  r: Resolved,
  opts: { gate: boolean; timeoutMs?: number },
): Promise<Admitted> {
  await assertEnabled(host, caller, r.orgId);
  const call = r.call;
  if (call !== null) {
    // the trigger account acts only when it is the conversation's owner (group threads,
    // another member's message): never for the owner by anyone else's word
    const original = hostCall(call, caller.extension);
    if (!original || original.accountId !== original.ownerAccountId)
      throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
    const conv = await deviceRoot(host.db, r.orgId, original.conversationId);
    if (
      !conv ||
      conv.id !== original.rootConversationId ||
      conv.device_policy === "none" ||
      (conv.device_policy === "selected" && conv.device_id !== r.deviceId)
    )
      throw new DeviceAccessError("no_device", "The conversation cannot use this computer.");
    // the owner of the conversation itself, not only by the call's word
    if (conv.account_id !== r.accountId)
      throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
  } else if (!(await isMember(host, r.orgId, r.accountId))) throw notPersonal();
  // the tool's chosen device must be a machine of the conversation's owner (the trigger account)
  await assertPersonalMachine(host, r.orgId, r.accountId, r.deviceId);
  const verified = call && hostCall(call, caller.extension);
  if (!r.live() || (call && !verified) || !authorityFits(r, caller.extension))
    throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
  return {
    orgId: r.orgId,
    accountId: r.accountId,
    deviceId: r.deviceId,
    use: useOf(
      r.orgId,
      r.accountId,
      r.deviceId,
      verified?.conversationId ?? null,
      r.authority as DeviceCallAuthority,
    ),
    signal: verified?.signal ?? AbortSignal.timeout(opts.timeoutMs ?? PERSON_SCOPE_TIMEOUT_MS),
    call,
    gate: opts.gate,
    live: r.live,
  };
}

/**
 * The device is a live personal device of `accountId` in the org, on a dial-in provider (a
 * machine of theirs) that serves the org now; `not_personal_device` otherwise (a device of
 * someone else's reads the same as a missing one).
 */
async function assertPersonalMachine(
  host: HostServiceHost,
  orgId: string,
  accountId: string,
  deviceId: string,
): Promise<void> {
  const row = await host.db
    .selectFrom("devices")
    .select(["provider"])
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .where("owner_kind", "=", "personal")
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (row === undefined) throw notPersonal();
  const provider = host.providers.forDevice(row.provider);
  if (provider !== undefined && !deviceHasOwner(provider))
    throw new DeviceAccessError(
      "not_personal_device",
      "Host services run only on a device connected from the person's own machine (capybara-device); this device is not one.",
    );
  try {
    await host.access.usable(orgId, accountId, deviceId);
  } catch (e) {
    if (e instanceof ApiError && e.code === "device.not_found") throw notPersonal(e);
    throw deviceRefusal(e, host.log);
  }
}

/**
 * Runs `fn` on the admitted device's provider (a silent use of the device), after the host gate
 * (step 5) when the call is gated: read inside the use and before anything reaches the machine's
 * services (`HostServiceGate.admit`: `fn` is dispatched under the gate's shared authority
 * locks). The machine's consent refusal (step 6) becomes the kernel's own text.
 */
export async function runOnDevice<T>(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  service: string,
  a: Admitted,
  fn: (h: SandboxHandle, p: DeviceServiceMethods, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  try {
    return await host.sandbox.withDeviceServices(
      a.use,
      requireHostServices,
      async (h, p, sig) => {
        const install = a.install;
        if (install) a.attempt = await host.orderedHostWrite(a, () => host.beginInstall(install));
        const attempt = a.attempt;
        let invoked = false;
        if (!a.gate) return fn(h, p, sig);
        try {
          return await host.gate.admit(
            a,
            deviceServiceId(caller.extension, service),
            a.digest ?? "",
            () => {
              if (!a.live()) throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
              invoked = true;
              return fn(h, p, sig);
            },
            a.validate,
            async () => {
              const denied = await host.startRefusal(caller, a.orgId, service);
              if (denied) throw denied;
            },
          );
        } catch (error) {
          if (install && attempt?.first && !invoked)
            await runOutsideTransaction(() => host.skipFirstInstall(install, attempt));
          throw error;
        }
      },
      a.signal,
    );
  } catch (e) {
    // Only the kernel can report a new start review. A malformed provider error
    // must not carry this field through the pass-through paths or the cause.
    const flagged = typeof e === "object" && e !== null && "startReviewRequested" in e;
    if (
      isProviderRefusal(e, "host_consent_missing") ||
      (flagged && e instanceof DeviceAccessError && e.code === "host_consent_missing")
    ) {
      const id = deviceServiceId(caller.extension, service);
      const details = consentDetailsOf(e);
      host.log.info("Host service refused for consent", {
        orgId: a.orgId,
        deviceId: a.deviceId,
        service: id,
        reason: details?.reason ?? "unknown",
      });
      throw new DeviceAccessError("host_consent_missing", hostConsentText(details, id), {
        ...(!flagged && { cause: e }),
        ...(details !== undefined && { details }),
      });
    }
    if (flagged)
      throw new DeviceAccessError(
        "provider_unavailable",
        "The device provider returned an invalid error.",
      );
    if (e instanceof DeviceAccessError) throw e;
    // a provider that cannot run device services, refused with its own SDK copy's class
    if (isProviderRefusal(e, "capability_missing"))
      throw new DeviceAccessError("capability_missing", (e as Error).message, { cause: e });
    throw deviceRefusal(e, host.log);
  }
}

function providerOfDevice(host: HostServiceHost, provider: string | { id: string } | null) {
  if (provider === null) return undefined;
  const id = typeof provider === "string" ? provider : provider.id;
  return host.providers.forDevice(id);
}

/**
 * The machine's reported host services switch for display: null when none is stored, or when
 * the stored consent cannot be read (an admission refuses then: the gate fails closed).
 */
async function consentForDisplay(
  host: HostServiceHost,
  orgId: string,
  deviceId: string,
): Promise<boolean | null> {
  try {
    return await host.gate.consent(orgId, deviceId);
  } catch (err) {
    host.log.warn("a device's stored consent cannot be read", { orgId, deviceId, err });
    return null;
  }
}

/**
 * The person's personal devices in the org, with what a host service needs on each: the machine
 * is connected (`online`), and its owner's host services switch as the machine last reported it
 * (a boolean, or null before the machine reported its ceiling or for a
 * device without an owner, which runs no host services). An admission reads the consent again
 * inside the device's use.
 */
export async function listPersonalDevices(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  args: { orgId: string; accountId: string },
): Promise<PersonalDeviceView[]> {
  await assertEnabled(host, caller, args.orgId);
  if (!(await isMember(host, args.orgId, args.accountId))) return [];
  const { items } = await host.devices.list(args.orgId, args.accountId);
  return Promise.all(
    items.map(async (d) => ({
      deviceId: d.id,
      name: d.name ?? "Personal",
      online: d.online === true,
      lastSeenAt: d.machine?.lastSeenAt ?? null,
      restartingHostServices: (
        await host.db
          .selectFrom("device_service_placements")
          .select(["service", "rotation_from", "status"])
          .where(sql<boolean>`NOT (status='retired' AND coalesce(next_spec ? 'recovery',false))`)
          .where("org_id", "=", args.orgId)
          .where("device_id", "=", d.id)
          .where("extension", "=", caller.extension)
          .where("status", "in", ["sealed", "retiring", "retired", "installing"])
          .execute()
      )
        .filter((r) => isHostRotation(r) && caller.hostServices?.includes(r.service))
        .map((r) => r.service),
      // Only this extension's declared host services, on this person's own device
      hostServiceStarts: (
        await host.db
          .selectFrom("device_host_service_starts as s")
          // Bind to the recorded start, never the current caller or a pending replacement.
          // Read only the revision metadata, not the service files in the placement spec.
          .leftJoin("device_service_placements as p", (j) =>
            j
              .onRef("p.placement_id", "=", "s.placement_id")
              .onRef("p.org_id", "=", "s.org_id")
              .onRef("p.device_id", "=", "s.device_id")
              .onRef("p.extension", "=", "s.extension")
              .onRef("p.service", "=", "s.service")
              .on("s.state", "=", "running"),
          )
          .leftJoin("extension_packages as pkg", (j) =>
            j
              .onRef("pkg.name", "=", "s.extension")
              .on("pkg.sha256", "=", sql<string>`p.spec #>> '{caller,sha256}'`),
          )
          .select([
            "s.service",
            "s.state",
            "s.at",
            sql<string | null>`coalesce(p.spec #>> '{caller,revision,version}',pkg.version)`.as(
              "version",
            ),
          ])
          .where("s.org_id", "=", args.orgId)
          .where("s.device_id", "=", d.id)
          .where("s.extension", "=", caller.extension)
          .orderBy("s.service")
          .execute()
      )
        .filter((r) => caller.hostServices?.includes(r.service))
        .map((r) => ({
          service: r.service,
          state: r.state,
          at: r.at.toISOString(),
          version: r.version,
        })),
      hostServices: deviceHasOwner(providerOfDevice(host, d.provider))
        ? await consentForDisplay(host, args.orgId, d.id)
        : null,
    })),
  );
}

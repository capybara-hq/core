import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { servesDialIn } from "../../sandbox/providers.js";
import { deviceNotFound } from "../errors.js";
import {
  dialInProviderUnavailable,
  isUniqueViolation,
  nameTaken,
  providerDialIn,
  providerNotOn,
  providerPausedMessage,
  providerRequired,
} from "./helpers.js";
import type { DevicesHost } from "./host.js";
import { assertNameFree, defaultOf, lockMember } from "./locks.js";
import type { DeviceView } from "./types.js";

/**
 * The provider a new device of `orgId` is bound to: `named` when it serves the org now
 * (one of `DeviceProviderSelection.onInOrg`), else the org's default
 * (`DeviceProviderSelection.defaultFor`) when none is named; never another one.
 */
async function providerFor(
  host: DevicesHost,
  orgId: string,
  named: string | undefined,
): Promise<string> {
  const on = await host.selection.onInOrg(orgId);
  if (named !== undefined) {
    const entry = on.find((e) => e.plugin === named);
    if (!entry) {
      const paused =
        (await host.selection.isOnInOrg(orgId, named)) &&
        (await host.selection.provisioningPaused(named));
      throw providerNotOn(named, on, paused);
    }
    if (servesDialIn(entry)) throw providerDialIn(named);
    return named;
  }
  const fallback = await host.selection.defaultFor(orgId);
  if (!fallback) {
    const saved = await host.selection.defaultNameFor(orgId);
    if (
      saved != null &&
      (await host.selection.isOnInOrg(orgId, saved)) &&
      (await host.selection.provisioningPaused(saved))
    ) {
      throw new ApiError("device.provider_required", providerPausedMessage(saved));
    }
    throw providerRequired(on);
  }
  if (servesDialIn(fallback)) throw providerDialIn(fallback.plugin);
  return fallback.plugin;
}

/**
 * Inserts a named personal device under the person's membership lock, after the limit
 * and name checks, and audits `device.created` (with its provider). Runs in the caller's
 * transaction.
 */
async function insertNamed(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  name: string,
  provider: string,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown>,
  dialIn = false,
): Promise<string> {
  await lockMember(host, orgId, accountId);
  const { n } = await host.db
    .selectFrom("devices")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("owner_kind", "=", "personal")
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  const max = host.config.get().devices.maxPersonal;
  if (Number(n) >= max) {
    throw new ApiError(
      "device.limit_reached",
      `You already have ${max} devices in this organization; delete one to create another`,
    );
  }
  await assertNameFree(host, orgId, accountId, name);
  if (await host.selection.provisioningPaused(provider)) {
    throw dialIn ? dialInProviderUnavailable(provider, true) : providerNotOn(provider, [], true);
  }
  const id = randomUUID();
  try {
    await host.db
      .insertInto("devices")
      .values({
        id,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: accountId,
        name,
        provider,
      })
      .execute();
  } catch (e) {
    if (isUniqueViolation(e, "devices_name_uq")) throw nameTaken();
    throw e;
  }
  await audit(host.db, {
    actorAccountId: accountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "device.created",
    target: id,
    detail: { name, provider, ...auditDetail },
  });
  return id;
}

export async function createDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  input: { name: string; provider?: string },
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<DeviceView> {
  const provider = await providerFor(host, orgId, input.provider);
  await host.publication.assertCurrent();
  const id = await insertNamed(
    host,
    orgId,
    accountId,
    input.name,
    provider,
    actorTokenId,
    auditDetail ?? {},
  );
  return host.get(orgId, accountId, id);
}

export async function createDialInDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  provider: string,
  name: string,
): Promise<{ id: string }> {
  const option = (await host.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
  if (!option?.canCreate) throw dialInProviderUnavailable(provider, option !== undefined);
  const id = await insertNamed(host, orgId, accountId, name, provider, undefined, {}, true);
  return { id };
}

/**
 * The refusals {@link createDevice} would raise, read without locks or writes (a precheck before a
 * confirmation card): the provider (named and not on in the org, or none and no default), the
 * person's limit, a name already taken. Throws the same {@link ApiError}s; a race still ends in
 * `create`'s own refusal.
 */
export async function checkCreateDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  name: string,
  provider?: string,
): Promise<void> {
  await providerFor(host, orgId, provider);
  const { n } = await host.db
    .selectFrom("devices")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("owner_kind", "=", "personal")
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  const max = host.config.get().devices.maxPersonal;
  if (Number(n) >= max) {
    throw new ApiError(
      "device.limit_reached",
      `You already have ${max} devices in this organization; delete one to create another`,
    );
  }
  await assertNameFree(host, orgId, accountId, name);
}

export async function ensureDefaultDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
): Promise<string | null> {
  const live = await defaultOf(host, orgId, accountId);
  if (live) return live.id;
  const provider = await host.selection.defaultFor(orgId);
  if (!provider || servesDialIn(provider)) return null;
  return host.insertDefault(orgId, accountId, provider.plugin);
}

export async function insertDefaultDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  provider: string,
): Promise<string | null> {
  await lockMember(host, orgId, accountId, "share");
  const live = await defaultOf(host, orgId, accountId);
  if (live) return live.id;
  if (await host.selection.provisioningPaused(provider)) return null;
  await host.publication.assertCurrent();
  await host.db
    .insertInto("devices")
    .values({
      id: randomUUID(),
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      name: null,
      is_default: true,
      provider,
    })
    .onConflict((oc) =>
      oc
        .columns(["org_id", "owner_account_id"])
        .where(sql<boolean>`is_default AND deleted_at IS NULL`)
        .doNothing(),
    )
    .execute();
  const row = await defaultOf(host, orgId, accountId);
  if (row === undefined) throw new Error("the default device was not created");
  // Direct default creation also runs outside list(), where there is no later view check.
  await host.publication.assertCurrent();
  return row.id;
}

/**
 * The person's IM default (what `/device` set): the device their next new IM conversation
 * uses. Null when none was set, or the chosen one is deleted (the row is cleared with it).
 */
export async function imDefaultDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
): Promise<string | null> {
  const row = await host.db
    .selectFrom("device_defaults as d")
    .innerJoin("devices as e", "e.id", "d.device_id")
    .select("e.id")
    .where("d.org_id", "=", orgId)
    .where("d.account_id", "=", accountId)
    .where("e.org_id", "=", orgId)
    .where("e.owner_kind", "=", "personal")
    .where("e.owner_account_id", "=", accountId)
    .where("e.deleted_at", "is", null)
    .executeTakeFirst();
  return row?.id ?? null;
}

/**
 * Sets the person's IM default. Only one of their own live devices in the org, usable now
 * (`device.not_found` / `device.unavailable` otherwise); the row is written by one
 * statement that re-checks the device is live. There is no row lock, so a delete racing
 * past that check can leave a stale row; reads ignore it ({@link imDefaultDevice} joins on
 * `deleted_at IS NULL`).
 */
export async function setImDefaultDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  deviceId: string,
): Promise<void> {
  await host.access.usable(orgId, accountId, deviceId);
  const written = await host.db
    .insertInto("device_defaults")
    .columns(["org_id", "account_id", "device_id"])
    .expression(
      host.db
        .selectFrom("devices")
        .select([
          sql<string>`${orgId}::text`.as("org_id"),
          sql<string>`${accountId}::text`.as("account_id"),
          "id",
        ])
        .where("id", "=", deviceId)
        .where("org_id", "=", orgId)
        .where("owner_kind", "=", "personal")
        .where("owner_account_id", "=", accountId)
        .where("deleted_at", "is", null),
    )
    .onConflict((oc) =>
      oc
        .columns(["org_id", "account_id"])
        .doUpdateSet({ device_id: deviceId, updated_at: new Date() }),
    )
    .executeTakeFirst();
  if (Number(written.numInsertedOrUpdatedRows ?? 0) === 0) throw deviceNotFound();
}

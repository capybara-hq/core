import { sql } from "kysely";
import { serverAllows } from "../devices/owner-consent.js";
import type { DeviceHostMethod } from "../extensions/isolated/codecs/device-arguments.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import type { BoundDeviceCall } from "./provider-dispatch.js";

/** Who a provider call acts for: the device owner's account, or the kernel's worker. */
export type DeviceCallPrincipal = BoundDeviceCall["principal"];
type AccountPrincipal = Extract<DeviceCallPrincipal, { kind: "account" }>;

/**
 * One narrow owner entry: exactly `methods` act for the owner read from the kernel's rows; every
 * other call under it runs as the worker (and an owner-only method is refused outright). `live`
 * reads those rows again, so an owner removed or disabled, an org deleted, or a device whose owner
 * or provider changed ends the call instead of downgrading it.
 */
export interface NarrowOwner {
  readonly entry: NarrowEntry;
  readonly targetCall?: ConversationTargetCall;
  readonly methods: readonly DeviceHostMethod[];
  readonly owner: AccountPrincipal;
  readonly orgId: string;
  readonly deviceId: string;
  readonly provider: string;
  /** `ensureService` starts exactly this service on exactly these files (rotation, intent). */
  readonly spec?: { readonly service: string; readonly digest: string };
  /** The services reached are this plugin's own (`<plugin>.<name>`, a conversation target's). */
  readonly plugin?: string;
  /** The one command tag a status read names (`operationReconcile`). */
  readonly tag?: string;
  readonly live: () => Promise<boolean>;
}

export interface DeviceCallGrant {
  /** The principal of every call outside {@link DeviceCallGrant.narrow}'s method. */
  readonly base: DeviceCallPrincipal;
  readonly narrow?: NarrowOwner;
}

declare const authorityBrand: unique symbol;
/**
 * The authority a kernel entry point hands explicitly to the lease call it makes, and the lease
 * point to the provider it binds. Opaque: only this module mints one, and the isolated host reads
 * it with {@link authorityGrant}. Never carried in async context, never built from a request,
 * provider or child value.
 */
export interface DeviceCallAuthority {
  readonly [authorityBrand]: true;
}

const grants = new WeakMap<object, DeviceCallGrant>();

function mint(grant: DeviceCallGrant): DeviceCallAuthority {
  const authority = Object.freeze({}) as DeviceCallAuthority;
  grants.set(authority, Object.freeze(grant));
  return authority;
}

/** What `authority` grants, or undefined for anything this module did not mint. */
export function authorityGrant(authority: unknown): DeviceCallGrant | undefined {
  return typeof authority === "object" && authority !== null ? grants.get(authority) : undefined;
}

/** The kernel's own work: status reads, stops, cleanup and limits (`WORKER_METHODS`). */
export const WORKER_AUTHORITY: DeviceCallAuthority = mint({
  base: Object.freeze({ kind: "worker" }),
});

/**
 * An acting account: the actor of an agent run's use, or the viewer of the owner's panel (the
 * explicit `caller.viewer` scope). The device still admits only its owner.
 */
export function accountAuthority(who: {
  accountId: string;
  conversationId: string | null;
}): DeviceCallAuthority {
  return mint({
    base: Object.freeze({
      kind: "account",
      accountId: who.accountId,
      conversationId: who.conversationId,
    }),
  });
}

/**
 * What brings the device's own instance up before a service starts on it. An entry that starts a
 * service holds these too, or its start is refused whenever the device was suspended. Each is
 * checked against the device's current limits (`assertWithinAuthority`), so none widens access.
 */
const INSTANCE_START = ["createFileSystem", "create", "resume"] as const;

/**
 * The narrow owner entries and the methods each may call as the owner. Each is minted only by its
 * resolver below, from the kernel's own rows, and only by the one kernel module named (the
 * call-site check in `device-call-authority-callers.test.ts`).
 */
export const NARROW_ENTRY_METHODS = Object.freeze({
  /** The conversation-deleted notice (`ConversationNoticeDelivery`). */
  deletionNotice: ["serviceRequest"],
  /** The owed loopback refresh job (`LoopbackGrants.refresh`), `ifRunning` only. */
  loopbackRefresh: ["ensureService"],
  /** The service network renewal job (`ServiceNetworkDelivery.deliver`). */
  networkDelivery: ["syncServiceNetwork"],
  /** A grant rotation's replacement of the host service it retired (`HostServiceAccess.rotate`). */
  grantRotation: ["ensureService", ...INSTANCE_START],
  /** The start the owner approved, carried out by its job (`HostServiceAccess.retryHostIntent`). */
  hostIntent: ["ensureService", ...INSTANCE_START],
  /**
   * A conversation target's call for the owner's own message (`ExternalConversationsService`);
   * the methods are fixed by the call kind ({@link CONVERSATION_TARGET_METHODS}).
   */
  conversationTarget: ["ensureService", "serviceRequest", ...INSTANCE_START],
  /**
   * The reconcile job's status read of an uncertain command (`SandboxOperationReconcileJob`):
   * the operation row's own tag only, while the row is still unresolved.
   */
  operationReconcile: ["backgroundStatus"],
} as const satisfies Record<string, readonly DeviceHostMethod[]>);
export type NarrowEntry = keyof typeof NARROW_ENTRY_METHODS;

/** A conversation target call's owner methods, fixed by the call kind (never the extension's). */
export const CONVERSATION_TARGET_METHODS = Object.freeze({
  start: ["ensureService", "serviceRequest", ...INSTANCE_START],
  send: ["ensureService", "serviceRequest", ...INSTANCE_START],
  answer: ["ensureService", "serviceRequest", ...INSTANCE_START],
  stop: ["serviceRequest"],
  deleted: ["serviceRequest"],
} as const satisfies Record<string, readonly DeviceHostMethod[]>);
export type ConversationTargetCall = keyof typeof CONVERSATION_TARGET_METHODS;

/** The narrow entry an authority serves and what it binds, or undefined. */
export function narrowEntryOf(authority: unknown):
  | {
      entry: NarrowEntry;
      methods: readonly DeviceHostMethod[];
      orgId: string;
      deviceId: string;
      plugin?: string;
    }
  | undefined {
  const narrow = authorityGrant(authority)?.narrow;
  return (
    narrow && {
      entry: narrow.entry,
      methods: narrow.methods,
      orgId: narrow.orgId,
      deviceId: narrow.deviceId,
      ...(narrow.plugin !== undefined && { plugin: narrow.plugin }),
    }
  );
}

interface DeviceOwnerRow {
  owner: string;
  provider: string | null;
}

/** The device's owner and provider while the device stands and its owner is an active member. */
async function liveDeviceOwner(
  db: KernelDb,
  orgId: string,
  deviceId: string,
): Promise<DeviceOwnerRow | undefined> {
  return (
    db
      .selectFrom("devices as d")
      .innerJoin("accounts as a", "a.id", "d.owner_account_id")
      .innerJoin("memberships as m", (j) =>
        j.onRef("m.account_id", "=", "d.owner_account_id").onRef("m.org_id", "=", "d.org_id"),
      )
      // an org's deletion leaves its devices' rows standing: the org itself must stand
      .innerJoin("orgs as o", (j) =>
        j.onRef("o.id", "=", "d.org_id").on("o.deleted_at", "is", null),
      )
      .select(["d.owner_account_id as owner", "d.provider"])
      .where("d.id", "=", deviceId)
      .where("d.org_id", "=", orgId)
      .where("d.deleted_at", "is", null)
      .where("a.status", "=", "active")
      .executeTakeFirst()
  );
}

async function narrow(
  db: KernelDb,
  entry: NarrowEntry,
  device: { orgId: string; deviceId: string },
  bind: {
    conversationId: string | null;
    methods?: readonly DeviceHostMethod[];
    targetCall?: ConversationTargetCall;
    spec?: { service: string; digest: string };
    plugin?: string;
    tag?: string;
    /** The entry's own rows, read now and again by `live` (the owner they must name). */
    rows: (owner: string) => Promise<boolean>;
  },
): Promise<DeviceCallAuthority | null> {
  const row = await liveDeviceOwner(db, device.orgId, device.deviceId);
  if (!row || row.provider === null || !(await bind.rows(row.owner))) return null;
  const { owner, provider } = row;
  const live = async () => {
    const now = await liveDeviceOwner(db, device.orgId, device.deviceId);
    return now?.owner === owner && now.provider === provider && (await bind.rows(owner));
  };
  return mint({
    base: Object.freeze({ kind: "worker" }),
    narrow: Object.freeze({
      entry,
      methods: Object.freeze([...(bind.methods ?? NARROW_ENTRY_METHODS[entry])]),
      owner: Object.freeze({
        kind: "account",
        accountId: owner,
        conversationId: bind.conversationId,
      }),
      orgId: device.orgId,
      deviceId: device.deviceId,
      provider,
      ...(bind.spec && { spec: Object.freeze({ ...bind.spec }) }),
      ...(bind.targetCall && { targetCall: bind.targetCall }),
      ...(bind.plugin !== undefined && { plugin: bind.plugin }),
      ...(bind.tag !== undefined && { tag: bind.tag }),
      live,
    }),
  });
}

/**
 * The conversation-deleted notice's authority (the coordinator's PR2 ruling): the owner is the
 * account of the deleted conversation's own row, which must own the device and be an active
 * member. Null drops the notice: it never runs as the worker instead.
 */
export async function deletionNoticeAuthority(
  db: KernelDb,
  notice: { orgId: string; deviceId: string; conversationId: string },
): Promise<DeviceCallAuthority | null> {
  return narrow(db, "deletionNotice", notice, {
    conversationId: notice.conversationId,
    rows: async (owner) => {
      const c = await db
        .selectFrom("conversations")
        .select("account_id")
        .where("id", "=", notice.conversationId)
        .where("org_id", "=", notice.orgId)
        .executeTakeFirst();
      return c?.account_id === owner;
    },
  });
}

/** The owed loopback refresh's authority: the owner of the refreshed device's own row. */
export async function loopbackRefreshAuthority(
  db: KernelDb,
  device: { orgId: string; deviceId: string },
): Promise<DeviceCallAuthority | null> {
  return narrow(db, "loopbackRefresh", device, { conversationId: null, rows: async () => true });
}

/** The network delivery's authority: the owner of the delivered-to device's own row. */
export async function networkDeliveryAuthority(
  db: KernelDb,
  device: { orgId: string; deviceId: string },
): Promise<DeviceCallAuthority | null> {
  return narrow(db, "networkDelivery", device, { conversationId: null, rows: async () => true });
}

/**
 * A grant rotation's replacement (the coordinator's 4th entry): the owner is the placement row's
 * account, which must own the device; only the placement the rotation retired (`retired` and
 * dispatched, or `installing` from it) is replaced, and only with the recorded spec (`service`,
 * files `digest`).
 * Null drops the replacement: it never runs as the worker.
 */
export async function grantRotationAuthority(
  db: KernelDb,
  rotation: {
    orgId: string;
    deviceId: string;
    extension: string;
    service: string;
    placementId: string;
    spec: { service: string; digest: string };
  },
): Promise<DeviceCallAuthority | null> {
  return narrow(db, "grantRotation", rotation, {
    conversationId: null,
    spec: rotation.spec,
    rows: async (owner) => {
      const p = await db
        .selectFrom("device_service_placements")
        .select([
          "account_id",
          "placement_id",
          "rotation_from",
          "status",
          "spec",
          "next_spec",
          "install_dispatched_at",
        ])
        .where("org_id", "=", rotation.orgId)
        .where("device_id", "=", rotation.deviceId)
        .where("extension", "=", rotation.extension)
        .where("service", "=", rotation.service)
        .executeTakeFirst();
      if (p?.account_id !== owner) return false;
      // `retired` is reached only through a rotation's seal or retirement of a placement handed to
      // the machine (`ready`, `sealed`, or a dispatched install): an owner's explicit retirement
      // retires only a rotation already under way, an install never sent ends `stopped`, and an
      // ordinary stop is `stopped` too, never replaced. So the placement must have been
      // dispatched. A replacement under way (`installing` from it) continues the same rotation.
      const retired =
        p.placement_id === rotation.placementId &&
        p.status === "retired" &&
        p.install_dispatched_at !== null;
      const resuming = p.rotation_from === rotation.placementId && p.status === "installing";
      const plan = (p.next_spec ?? p.spec) as {
        service?: unknown;
        digest?: unknown;
        recovery?: { digest?: unknown };
      } | null;
      return (
        (retired || resuming) &&
        plan?.service === rotation.spec.service &&
        (plan.recovery?.digest ?? plan.digest) === rotation.spec.digest
      );
    },
  });
}

/**
 * The approved start's authority (the coordinator's 5th entry): the owner is the decision row's
 * account, which decided it themselves (`decision.actor`), allowed it and must own the device; the
 * row stays claimed by this dispatch (`dispatchedAt`), unexpired, its consent unrevoked, and only
 * its recorded spec (`service`, files `digest`) is started. Null drops the start.
 */
export async function hostIntentAuthority(
  db: KernelDb,
  intent: {
    orgId: string;
    deviceId: string;
    intentId: string;
    dispatchedAt: Date;
    spec: { service: string; digest: string };
  },
): Promise<DeviceCallAuthority | null> {
  return narrow(db, "hostIntent", intent, {
    conversationId: null,
    spec: intent.spec,
    rows: async (owner) => {
      const d = await db
        .selectFrom("device_host_decisions")
        .select(["account_id", "decision", "scope", "dispatched_at"])
        .where("org_id", "=", intent.orgId)
        .where("device_id", "=", intent.deviceId)
        .where("id", "=", intent.intentId)
        .where("kind", "=", "start")
        .where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      const decision = d?.decision as { actor?: unknown; allow?: unknown } | null | undefined;
      const scope = d?.scope as { service?: unknown; digest?: unknown } | undefined;
      if (
        !d ||
        d.account_id !== owner ||
        decision?.actor !== owner ||
        decision.allow !== true ||
        d.dispatched_at?.getTime() !== intent.dispatchedAt.getTime() ||
        scope?.service !== intent.spec.service ||
        scope.digest !== intent.spec.digest
      )
        return false;
      return serverAllows(
        db.db,
        { orgId: intent.orgId, deviceId: intent.deviceId, accountId: owner },
        "service",
        intent.spec.service,
        intent.spec.digest,
      );
    },
  });
}

/**
 * A conversation target call's authority (the coordinator's 6th entry): the owner is the external
 * conversation's account, which must own the device the conversation is bound to; the conversation
 * names `plugin` as its target, stands (a `deleted` call is about a deleted one, and needs it
 * deleted), and the call kind fixes the methods. Only `plugin`'s own services are reached (the
 * host service access also requires them declared). Null: the call reaches no device as the owner.
 */
export async function conversationTargetAuthority(
  db: KernelDb,
  target: {
    orgId: string;
    deviceId: string;
    conversationId: string;
    plugin: string;
    call: ConversationTargetCall;
  },
): Promise<DeviceCallAuthority | null> {
  const methods = CONVERSATION_TARGET_METHODS[target.call];
  if (!methods) return null;
  return narrow(db, "conversationTarget", target, {
    conversationId: target.conversationId,
    methods,
    plugin: target.plugin,
    targetCall: target.call,
    rows: async (owner) => {
      const c = await db
        .selectFrom("conversations")
        .select(["account_id", "device_id", "external", "deleted_at"])
        .where("id", "=", target.conversationId)
        .where("org_id", "=", target.orgId)
        .where("kind", "=", "external")
        .executeTakeFirst();
      return (
        c?.account_id === owner &&
        c.device_id === target.deviceId &&
        c.external?.extension === target.plugin &&
        (target.call === "deleted") === (c.deleted_at !== null)
      );
    },
  });
}

/**
 * The reconcile job's status read (the coordinator's 7th entry): the owner is the operation row's
 * own account, which must own the device; the read names only the row's own tag, and only while
 * the row stays unresolved (`dispatching` or `started-or-unknown`, not legacy) on that device.
 * A read discloses (exit code, write-merge paths), so it never runs as the worker. Null: no read.
 */
export async function operationReconcileAuthority(
  db: KernelDb,
  operation: {
    orgId: string;
    deviceId: string;
    operationId: string;
    accountId: string;
    conversationId: string | null;
    tag: string;
  },
): Promise<DeviceCallAuthority | null> {
  return narrow(db, "operationReconcile", operation, {
    conversationId: operation.conversationId,
    tag: operation.tag,
    rows: async (owner) => {
      if (owner !== operation.accountId) return false;
      const row = await db
        .selectFrom("sandbox_operation_intents")
        .select(["account_id", "device_id", "tag", "state", "legacy"])
        .where("org_id", "=", operation.orgId)
        .where("operation_id", "=", operation.operationId)
        .executeTakeFirst();
      return (
        row?.account_id === owner &&
        row.device_id === operation.deviceId &&
        row.tag === operation.tag &&
        !row.legacy &&
        (row.state === "dispatching" || row.state === "started-or-unknown")
      );
    },
  });
}

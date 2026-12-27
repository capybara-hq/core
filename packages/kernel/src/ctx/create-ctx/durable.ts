import {
  type DurableEffectOptions,
  type ExtensionManifest,
  type ExtensionOutbox,
  type ExtensionOutboxEffect,
  INBOX_KEY,
  type InboxCtx,
  InboxError,
  type InboxPost,
  TRIGGERS_KEY_PREFIX,
  type TriggerCause,
  TriggerError,
  type TriggerEvent,
  type TriggersCtx,
} from "@capybara-hq/plugin-sdk";
import type { Kysely } from "kysely";
import { appendEffect } from "../../infra/database/extension-handoff.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import { assertEffectKey, type ExtensionEffect } from "../durable-effects.service.js";
import type { ExtensionAuthority } from "./authority.js";
import type { KernelDeps } from "./types.js";

/**
 * A plain-data copy of an emitted event, taken once at the ctx boundary (check-then-use): every
 * own enumerable field is read once (a getter cannot change a value after it was validated),
 * prototypes and accessors are dropped. `cause.call` keeps its original reference, since the
 * pipeline's call scope is a symbol-keyed field and the context holds an `AbortSignal`, neither of
 * which a clone keeps; only its scope is read. Data that cannot be cloned is `invalid_event`.
 */
export function snapshotTriggerEvent(event: TriggerEvent): TriggerEvent {
  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    throw new TriggerError("invalid_event", "the event must be an object");
  }
  try {
    const { cause, ...rest } = event;
    const snap = structuredClone(rest) as TriggerEvent;
    if (cause === undefined) return snap;
    if (typeof cause !== "object" || cause === null) {
      snap.cause = cause;
      return snap;
    }
    const plain: Record<string, unknown> = { ...cause };
    if ("call" in plain) {
      const { call, ...others } = plain;
      snap.cause = { ...structuredClone(others), call } as TriggerCause;
    } else {
      snap.cause = structuredClone(plain) as TriggerCause;
    }
    return snap;
  } catch (err) {
    throw new TriggerError("invalid_event", "the event must be plain data", { cause: err });
  }
}

export interface DurableApis {
  effectTransactions: WeakMap<object, Kysely<unknown>>;
  addOutbox: ExtensionOutbox["add"];
  checkQueuePermission: () => Promise<void>;
  oweQueueJob: (
    effect: Extract<ExtensionOutboxEffect, { kind: "queue" }>,
    options: DurableEffectOptions,
  ) => Promise<void>;
  admitStagedEffect: (effect: ExtensionEffect) => Promise<void>;
  triggersApi: TriggersCtx | undefined;
  inboxApi: InboxCtx | undefined;
}

/**
 * Builds the durable outbox, queue-effect admission, `ctx.triggers` and `ctx.inbox` surfaces
 * for one extension instance.
 */
export function createDurableApis(
  deps: KernelDeps,
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
  queueHasDefined: (queueName: string) => boolean,
): DurableApis {
  const effectTransactions = new WeakMap<object, Kysely<unknown>>();
  const warnedLegacyEffects = new Set<"trigger" | "inbox.post">();
  const durable = async (
    orgId: string,
    effect: ExtensionEffect,
    options: DurableEffectOptions | undefined,
  ) => {
    const backend = deps.durableEffects?.();
    if (!backend) throw new Error("Durable extension effects are not available in this process.");
    const scope = currentScope();
    if (scope?.kind === "org" && scope.orgId !== orgId) {
      throw new Error("Extension effect org does not match the invocation scope");
    }
    if (options === undefined && (effect.kind === "trigger" || effect.kind === "inbox.post")) {
      if (!warnedLegacyEffects.has(effect.kind)) {
        const method = effect.kind === "trigger" ? "ctx.triggers.emit" : "ctx.inbox.post";
        deps.log.warn(
          `${method} without idempotencyKey is deprecated and will be removed in the next release`,
          { plugin: name },
        );
        warnedLegacyEffects.add(effect.kind);
      }
      return withOrgScope(orgId, () => backend.commit(name, orgId, undefined, effect));
    }
    const key = options?.idempotencyKey;
    assertEffectKey(key);
    const tx = options?.tx && effectTransactions.get(options.tx);
    if (options?.tx !== undefined && !tx) {
      throw new Error("The effect requires a live transaction from this extension's ctx.db");
    }
    if (tx === undefined) {
      return withOrgScope(orgId, () => backend.commit(name, orgId, key, effect));
    }
    const envelope = await withOrgScope(orgId, () => backend.prepare(name, orgId, key, effect, tx));
    await appendEffect(tx, name, envelope);
    return { status: "staged", idempotencyKey: key };
  };

  const addOutbox = (async (effect: ExtensionOutboxEffect, options: DurableEffectOptions) => {
    await authority.revoked("permissions.outbox");
    const snapshot = structuredClone(effect);
    if (!snapshot?.orgId || typeof snapshot.orgId !== "string") {
      throw new Error("An extension outbox effect requires an org id");
    }
    if (snapshot.kind === "inbox.resolve" && !perms.inbox) {
      throw new Error("Resolving an inbox item requires inbox permission");
    }
    if (snapshot.kind !== "inbox.resolve" && snapshot.kind !== "queue") {
      throw new Error("Unknown extension outbox effect kind");
    }
    const result = await durable(snapshot.orgId, snapshot, options);
    return options.tx ? result : undefined;
  }) as ExtensionOutbox["add"];

  // The isolated tier's ctx.queue.add: a job on the extension's own queue, owed through the
  // outbox only because that is how the broker implements it, so it is governed by
  // permissions.queue like the in-process add, never by permissions.outbox.
  /** Refuses (audited, actionable) unless `permissions.queue` is declared and served. */
  const checkQueuePermission = async (): Promise<void> => {
    if (!perms.queue) authority.refuse("permissions.queue", "permissions.queue", "undeclared");
    await authority.revoked("permissions.queue");
  };

  const oweQueueJob = async (
    effect: Extract<ExtensionOutboxEffect, { kind: "queue" }>,
    options: DurableEffectOptions,
  ): Promise<void> => {
    await checkQueuePermission();
    const snapshot = structuredClone(effect);
    if (snapshot?.kind !== "queue" || !queueHasDefined(snapshot.queue)) {
      throw new Error("The job's queue is not one this extension defined");
    }
    if (!snapshot.orgId || typeof snapshot.orgId !== "string") {
      throw new Error("An extension queue job requires an org id");
    }
    await durable(snapshot.orgId, snapshot, options);
  };

  // The isolated tier stages the transaction-bound forms of ctx.outbox.add, ctx.triggers.emit and
  // ctx.inbox.post in the broker, outside this ctx: it asks here first, per kind, with the checks
  // the direct form runs. The declaration first, then the grant; a revision without a lease is
  // refused (fail closed): the staged form is only brokered for a leased revision.
  const admitStagedEffect = async (effect: ExtensionEffect): Promise<void> => {
    switch (effect?.kind) {
      case "queue":
        await authority.served("permissions.outbox", perms.outbox === true);
        return;
      case "inbox.resolve":
        await authority.served("permissions.outbox", perms.outbox === true);
        await authority.served(INBOX_KEY, perms.inbox === true);
        return;
      case "inbox.post":
        await authority.served(INBOX_KEY, perms.inbox === true);
        return;
      case "trigger": {
        const type = String((effect.data as { type?: unknown } | null)?.type);
        // as ctx.triggers.emit: an undeclared type is the event's error, not a refused grant
        if (!(perms.triggers?.emit ?? []).includes(type)) {
          throw new TriggerError(
            "type_not_declared",
            `event type "${type}" is not declared in permissions.triggers.emit of ${name}`,
          );
        }
        await authority.served(`${TRIGGERS_KEY_PREFIX}${type}`, true);
        return;
      }
      default:
        throw new Error("Unknown extension effect kind");
    }
  };

  // ctx.triggers: only with permissions.triggers; the event types come from the approved manifest
  // (a frozen copy: the extension changing its manifest object later changes nothing), and the
  // event is stored in its own org's scope (TriggerEventsService checks the rest)
  const triggersApi: TriggersCtx | undefined = perms.triggers
    ? {
        emit: (async (event: TriggerEvent, options?: DurableEffectOptions) => {
          // one snapshot, read once: what is checked is what is stored
          const snap = snapshotTriggerEvent(event);
          if (typeof snap.orgId !== "string" || snap.orgId === "") {
            throw new TriggerError("invalid_event", "invalid event: missing_org_id");
          }
          // an undeclared type has no key in the grant: say what is wrong with the event
          // rather than refusing a permission the manifest never asked for
          if (!(perms.triggers?.emit ?? []).includes(String(snap.type))) {
            throw new TriggerError(
              "type_not_declared",
              `event type "${String(snap.type)}" is not declared in permissions.triggers.emit of ${name}`,
            );
          }
          await authority.revoked(`${TRIGGERS_KEY_PREFIX}${String(snap.type)}`);
          return durable(snap.orgId, { kind: "trigger", data: snap }, options);
        }) as TriggersCtx["emit"],
        // a handle bound to this extension and the call's run, in the call's org (the service
        // checks the context is the pipeline's and its run is of that org)
        causeOf: async (call) => {
          const b = deps.triggers?.();
          if (!b) throw new Error("Trigger events are not available in this process.");
          await authority.revokedAll(
            (perms.triggers?.emit ?? []).map((type) => `${TRIGGERS_KEY_PREFIX}${type}`),
            "permissions.triggers",
          );
          const orgId: unknown =
            typeof call === "object" && call !== null ? (call as { orgId?: unknown }).orgId : "";
          if (typeof orgId !== "string" || orgId === "") {
            throw new TriggerError(
              "invalid_event",
              "causeOf takes the tool call context the kernel passed to the handler",
            );
          }
          // read once: the scope and the service get the same org
          return withOrgScope(orgId, () => b.causeOf(name, orgId, call));
        },
      }
    : undefined;

  // ctx.inbox: only with permissions.inbox; items are posted and resolved as this extension (the
  // kernel checks the link is one of its own pages), in the item's org scope, from a plain-data
  // copy read once (what is checked is what is stored)
  const inboxApi: InboxCtx | undefined = perms.inbox
    ? {
        post: (async (p: InboxPost, options?: DurableEffectOptions) => {
          await authority.revoked(INBOX_KEY);
          let snap: InboxPost;
          try {
            snap = structuredClone(p);
          } catch (err) {
            throw new InboxError("invalid_item", "the item must be plain data", { cause: err });
          }
          if (
            typeof snap !== "object" ||
            snap === null ||
            typeof snap.orgId !== "string" ||
            snap.orgId === ""
          ) {
            throw new InboxError("invalid_item", "invalid inbox item: missing_org_id");
          }
          return durable(snap.orgId, { kind: "inbox.post", data: snap }, options);
        }) as InboxCtx["post"],
        resolve: async (args) => {
          const b = deps.inbox?.();
          if (!b) throw new Error("The inbox is not available in this process.");
          await authority.revoked(INBOX_KEY);
          const orgId = (args as { orgId?: unknown } | null)?.orgId;
          const itemId = (args as { itemId?: unknown } | null)?.itemId;
          if (typeof orgId !== "string" || orgId === "" || typeof itemId !== "string") {
            throw new InboxError("not_found", "inbox item not found");
          }
          await withOrgScope(orgId, () => b.resolveForPlugin(name, orgId, itemId));
        },
      }
    : undefined;

  return {
    effectTransactions,
    addOutbox,
    checkQueuePermission,
    oweQueueJob,
    admitStagedEffect,
    triggersApi,
    inboxApi,
  };
}

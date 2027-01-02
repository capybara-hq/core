import { ToolError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type {
  AutomationsService,
  GrantWriteSource,
  UpdateTaskInput,
} from "../../../automations/automations.service.js";
import { readAutomationSettings } from "../../../automations/effective-settings.js";
import { AutomationStore } from "../../../automations/store.js";
import type { Automation } from "../../../automations/types.js";
import type { KernelSchemaDb } from "../../../db/kernel-schema.js";
import { ApiError } from "../../../errors.js";
import type { KernelConfigService } from "../../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../../infra/database/kernel-db.js";
import { TransactionHost } from "../../../infra/database/transaction-host.js";
import { Transactional } from "../../../infra/database/transactional.decorator.js";
import type { OrgRole } from "../../../orgs/roles.js";
import type { BuiltinCallContext, CallPolicyContext, ToolListingScope } from "../../registry.js";
import {
  AUTOMATIONS_OFF_TEXT,
  AUTOMATIONS_UNAVAILABLE_TEXT,
  automationErrorText,
  cardChangedText,
  NOT_A_MEMBER_TEXT,
} from "./errors.js";
import { cardOf, uniqueSorted, type Words } from "./formatting.js";
import { roleOf } from "./targets.js";

/** The task service as the tools use it (bound at start; null when not loaded here). */
export type AutomationService = Pick<
  AutomationsService,
  "create" | "update" | "listOwn" | "remove" | "addGrants" | "removeGrant" | "chatTargets"
>;

/**
 * Where the automation tools find the task service: a registration port. `AutomationsModule` imports
 * `ToolsModule` (its grants resolve the agent's tools through `ToolRegistry`, which lists these
 * builtins), so the service cannot be injected into the builtins; `AutomationsModule` binds it here
 * from `onModuleInit` instead, as the domain operations register into `PlatformOperations`. Null
 * until bound (an application without `AutomationsModule`).
 */
@Injectable()
export class AutomationToolsPort {
  private service: AutomationService | null = null;

  bind(service: AutomationService): void {
    this.service = service;
  }

  get(): AutomationService | null {
    return this.service;
  }
}

export interface AutomationToolsDeps {
  /** The kernel-schema handle of the current context. */
  db: () => KernelSchemaDb;
  config: Pick<KernelConfigService, "get">;
  store: Pick<AutomationStore, "getTask" | "listGrants">;
  /** The task service, or null when this application does not load it. */
  service: () => AutomationService | null;
  /** `AutomationUpdate`'s write (its field change and grant changes commit together). */
  updates: Pick<AutomationUpdates, "apply">;
  /** The conversation's zone: its latest `run_context`, else the org's, else UTC. */
  timeZoneOf: (orgId: string, conversationId: string) => Promise<string>;
  /** The clock (epoch ms), for the next run shown on cards and lists. */
  now: () => number;
}

/**
 * `AutomationUpdate`'s write in one transaction: the field change, then (with `approvedTools`) the
 * task's grants replaced by exactly that list. Each service call is `@Transactional` and joins
 * this one, so a refused grant rolls the field change back too.
 */
@Injectable()
export class AutomationUpdates {
  constructor(
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(AutomationStore) private readonly store: AutomationStore,
  ) {}

  @Transactional()
  async apply(
    svc: Pick<AutomationService, "update" | "addGrants" | "removeGrant">,
    orgId: string,
    accountId: string,
    task: Automation,
    patch: UpdateTaskInput,
    approvedTools: readonly string[] | undefined,
    source: GrantWriteSource,
  ): Promise<Automation> {
    const updated =
      Object.keys(patch).length > 0
        ? await svc.update(orgId, accountId, task.id, patch, source.caller)
        : task;
    if (approvedTools !== undefined) {
      const next = uniqueSorted(approvedTools);
      const held = (await this.store.listGrants(this.db.db, task.id)).map((g) => g.toolKey);
      for (const k of held.filter((k) => !next.includes(k))) {
        await svc.removeGrant(orgId, accountId, task.id, k);
      }
      const added = next.filter((k) => !held.includes(k));
      if (added.length > 0) {
        await svc.addGrants(
          orgId,
          accountId,
          task.id,
          added.map((toolKey) => ({ toolKey })),
          source,
        );
      }
    }
    return updated;
  }
}

export interface AutomationRuntime {
  db: () => KernelSchemaDb;
  now: () => number;
  timeZoneOf: (orgId: string, conversationId: string) => Promise<string>;
  updates: Pick<AutomationUpdates, "apply">;
  service: () => Promise<AutomationService>;
  unavailable: (scope: ToolListingScope) => Promise<string | null>;
  sameAsApproved: (ctx: BuiltinCallContext, tool: string, now: Words) => Promise<void>;
  liveRole: (ctx: BuiltinCallContext) => Promise<OrgRole>;
  call: <T>(fn: () => Promise<T>, ctx: { id?: string; zone?: string }) => Promise<T>;
  grantKeys: (taskId: string) => Promise<string[]>;
  zoneOf: (
    task: Automation,
    ctx: Pick<CallPolicyContext, "orgId" | "conversationId">,
  ) => Promise<string>;
  ownTask: (orgId: string, accountId: string, id: string) => Promise<Automation | null>;
}

export function createAutomationRuntime(deps: AutomationToolsDeps): AutomationRuntime {
  /**
   * The service, or a refusal (the tools are hidden then too: {@link unavailable}). Defensive:
   * `AutomationsModule` is reachable on every role (through ChannelsModule / KernelModule), so the
   * port is expected to be bound; the path stays for an application built without it.
   */
  const service = async (): Promise<AutomationService> => {
    const s = deps.service();
    if (s === null) throw new ToolError(AUTOMATIONS_UNAVAILABLE_TEXT);
    return s;
  };

  /** Not loaded on this replica, or turned off in the org: one read per listing. */
  const unavailable = async (scope: ToolListingScope): Promise<string | null> => {
    if (deps.service() === null) return AUTOMATIONS_UNAVAILABLE_TEXT;
    const memoKey = "automations:enabled";
    let enabled = scope.memo?.get(memoKey) as Promise<boolean> | undefined;
    if (enabled === undefined) {
      enabled = readAutomationSettings(deps.db(), deps.config, scope.orgId).then((s) => s.enabled);
      scope.memo?.set(memoKey, enabled);
    }
    return (await enabled) ? null : AUTOMATIONS_OFF_TEXT;
  };

  /**
   * The card the person approved for this call (`approvals.summary` of the call's latest
   * approved attempt); undefined when the call has no approval (a direct call outside the
   * pipeline: the pipeline never runs a fixed ask without one).
   */
  async function approvedCard(ctx: BuiltinCallContext): Promise<Words | null | undefined> {
    if (ctx.runId === undefined) return undefined;
    const row = await deps
      .db()
      .selectFrom("approvals")
      .select("summary")
      .where("org_id", "=", ctx.orgId)
      .where("run_id", "=", ctx.runId)
      .where("call_id", "=", ctx.callId)
      .where("status", "=", "approved")
      .orderBy("attempt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row === undefined ? undefined : row.summary;
  }

  /** Refuses the run when the card it would show now differs from the approved one. */
  async function sameAsApproved(ctx: BuiltinCallContext, tool: string, now: Words): Promise<void> {
    const shown = await approvedCard(ctx);
    if (shown === undefined) return;
    const c = cardOf(now);
    if (shown === null || shown.zh !== c.zh || shown.en !== c.en) {
      throw new ToolError(cardChangedText(tool));
    }
  }

  /** The person's live role, refused when they are no longer a member. */
  async function liveRole(ctx: BuiltinCallContext): Promise<OrgRole> {
    const role = await roleOf(deps.db(), ctx.orgId, ctx.accountId);
    if (role === null) throw new ToolError(NOT_A_MEMBER_TEXT);
    return role;
  }

  /** Runs a service call, turning its refusals into actionable tool errors. */
  async function call<T>(fn: () => Promise<T>, ctx: { id?: string; zone?: string }): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ApiError) throw new ToolError(automationErrorText(e, ctx));
      throw e;
    }
  }

  /** The task's approved tool keys, sorted. */
  const grantKeys = async (taskId: string): Promise<string[]> =>
    uniqueSorted((await deps.store.listGrants(deps.db(), taskId)).map((g) => g.toolKey));

  /**
   * The zone a task's time trigger is read in: its own, or for an event task (no zone) the
   * conversation's, as on create.
   */
  const zoneOf = (
    task: Automation,
    ctx: Pick<CallPolicyContext, "orgId" | "conversationId">,
  ): Promise<string> =>
    task.trigger.kind === "event"
      ? deps.timeZoneOf(ctx.orgId, ctx.conversationId)
      : Promise.resolve(task.trigger.timeZone);

  /** The person's own live task, or null. */
  async function ownTask(orgId: string, accountId: string, id: string): Promise<Automation | null> {
    const task = await deps.store.getTask(deps.db(), orgId, id);
    return task !== null && task.accountId === accountId ? task : null;
  }

  return {
    db: deps.db,
    now: deps.now,
    timeZoneOf: deps.timeZoneOf,
    updates: deps.updates,
    service,
    unavailable,
    sameAsApproved,
    liveRole,
    call,
    grantKeys,
    zoneOf,
    ownTask,
  };
}

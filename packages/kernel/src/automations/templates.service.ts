import type { AutomationTemplate, LocalizedText } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { AgentView } from "../agents/agents.service.js";
import { AgentsFromTemplate, type TemplatePreview } from "../agents/from-template.service.js";
import { orgUsable } from "../catalog/org-intent.js";
import { readMessageContext } from "../conversations/message-context.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { OrgRole } from "../orgs/roles.js";
import {
  AutomationsService,
  type GrantWriteSource,
  type TriggerInput,
  type UpdateTaskInput,
} from "./automations.service.js";
import { automationForbidden, automationNotFound } from "./errors.js";
import type { Automation, AutomationTemplateRef, AutomationTrigger } from "./types.js";

/** A template offered in the org: a plugin usable there ships it (spec §4.2-§4.3). */
export interface OfferedAutomationTemplate {
  plugin: string;
  /** The catalog version that serves the org. */
  version: string;
  name: string;
  title: LocalizedText;
  description: LocalizedText;
  agent: string;
  prompt: string;
  trigger: AutomationTemplate["trigger"];
  mode: AutomationTemplate["mode"];
  grants: AutomationTemplate["grants"];
  unattendedAsk: "fail" | "wait" | null;
  coalesceSeconds: number | null;
  hash: string;
  /** The caller's live automation from this template, null without one. */
  activeAutomationId: string | null;
}

/** Which agent an activation uses: a new one from the plugin's agent template, or one of the member's. */
export type ActivationAgent = { kind: "new" } | { kind: "existing"; agentId: string };

export interface ActivationPreview {
  template: OfferedAutomationTemplate;
  /** The new agent's preview (`agent.kind = "new"`), as the from-template preview gives it. */
  agentPreview: TemplatePreview | null;
  /** `<template hash>.<agent preview hash or "existing">`; activation refuses another one. */
  previewHash: string;
  grants: AutomationTemplate["grants"];
  prompt: string;
}

export const templateNotFound = () =>
  new ApiError(
    "automation.template_not_found",
    "The automation template does not exist or its plugin is not available in this organization",
  );

const templatePreviewStale = () =>
  new ApiError(
    "automation.template_preview_stale",
    "The automation template or its agent changed since the preview; preview it again",
  );

const templateActive = (automationId: string) =>
  new ApiError("automation.template_active", "You already have an automation from this template", [
    { automationId },
  ]);

const textOf = (t: LocalizedText) => (typeof t === "string" ? t : t.en);

const templateUpdateStale = () =>
  new ApiError(
    "automation.template_update_stale",
    "The template changed again since this update was shown; look at it again",
  );

/** The automation trigger a template gives (an event trigger's source is the plugin itself). */
function taskTriggerOf(t: OfferedAutomationTemplate): TriggerInput {
  return t.trigger.kind === "cron"
    ? { kind: "cron", expr: t.trigger.expr }
    : {
        kind: "event",
        source: t.plugin,
        types: t.trigger.types,
        ...(t.trigger.filter.length > 0 && { filter: t.trigger.filter }),
      };
}

/** The comparable part of a stored trigger (a cron's zone is the member's, not the template's). */
function triggerKey(t: AutomationTrigger | TriggerInput): string {
  if (t.kind === "cron") return JSON.stringify(["cron", t.expr]);
  if (t.kind === "event") return JSON.stringify(["event", t.source, t.types, t.filter ?? []]);
  return JSON.stringify([t.kind]);
}

/** What applying a template update would change (spec §4.4); absent fields stay as they are. */
export interface AutomationTemplateDiff {
  prompt?: [string, string];
  trigger?: [AutomationTrigger, TriggerInput];
  mode?: [string, string];
  coalesceSeconds?: [number | null, number | null];
  unattendedAsk?: [string | null, string | null];
  grantsAdded: string[];
  grantsRemoved: string[];
  /** The serving template's hash and version: the apply / dismiss request names this hash. */
  hash: string;
  version: string;
}

/**
 * Plugin automation templates (spec 2026-12-18 §4.3): the templates offered in an org, the preview
 * and the member's activation, which writes the agent (when new) and the automation in one
 * transaction and opens the agent's pending connector request after the commit.
 */
@Injectable()
export class AutomationTemplatesService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(AutomationsService) private readonly automations: AutomationsService,
    @Inject(AgentsFromTemplate) private readonly fromTemplate: AgentsFromTemplate,
  ) {}

  /** The templates of plugins usable in the org, with the caller's automation from each. */
  async list(orgId: string, accountId: string): Promise<OfferedAutomationTemplate[]> {
    const db = this.kdb.db;
    const rows = await db
      .selectFrom("catalog_items as c")
      .innerJoin("catalog_item_versions as v", (j) =>
        j
          .onRef("v.item_id", "=", "c.id")
          .on(sql<boolean>`v.version = coalesce(c.platform_synced_version, c.latest_version)`),
      )
      .select((eb) => [
        "c.id as item_id",
        "c.name as plugin",
        "v.version",
        "v.automation_templates",
        orgUsable(db, orgId, eb.ref("c.id")).as("usable"),
      ])
      .where("c.deleted_at", "is", null)
      .where(sql<boolean>`jsonb_array_length(v.automation_templates) > 0`)
      .orderBy("c.name")
      .execute();
    const usable = rows.filter((r) => r.usable);
    if (usable.length === 0) return [];
    const mine = await db
      .selectFrom("automations")
      .select(["id", "template_ref"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("origin", "=", "plugin")
      .where("deleted_at", "is", null)
      .execute();
    const active = new Map(
      mine.map((m) => [`${m.template_ref?.plugin}:${m.template_ref?.name}`, m.id]),
    );
    return usable.flatMap((r) =>
      r.automation_templates.map(({ template: t, hash }) => ({
        plugin: r.plugin,
        version: r.version,
        name: t.name,
        title: t.title,
        description: t.description,
        agent: t.agent,
        prompt: t.prompt,
        trigger: t.trigger,
        mode: t.mode,
        grants: t.grants,
        unattendedAsk: t.unattendedAsk ?? null,
        coalesceSeconds: t.coalesceSeconds ?? null,
        hash,
        activeAutomationId: active.get(`${r.plugin}:${t.name}`) ?? null,
      })),
    );
  }

  private async offered(
    orgId: string,
    accountId: string,
    plugin: string,
    name: string,
  ): Promise<OfferedAutomationTemplate> {
    const t = (await this.list(orgId, accountId)).find(
      (x) => x.plugin === plugin && x.name === name,
    );
    if (!t) throw templateNotFound();
    return t;
  }

  /** The live platform agent template `<plugin>:<agent>` of the template's plugin (its id). */
  private async agentTemplateId(t: OfferedAutomationTemplate): Promise<string> {
    const row = await this.kdb.db
      .selectFrom("platform_agent_templates")
      .select("id")
      .where("plugin_name", "=", t.plugin)
      .where("name", "=", t.agent)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) throw templateNotFound();
    return row.id;
  }

  async preview(
    orgId: string,
    accountId: string,
    req: { plugin: string; name: string; agent: ActivationAgent },
  ): Promise<ActivationPreview> {
    const t = await this.offered(orgId, accountId, req.plugin, req.name);
    const agentPreview =
      req.agent.kind === "new"
        ? await this.fromTemplate.preview(orgId, await this.agentTemplateId(t))
        : null;
    return {
      template: t,
      agentPreview,
      previewHash: `${t.hash}.${agentPreview?.previewHash ?? "existing"}`,
      grants: t.grants,
      prompt: t.prompt,
    };
  }

  /**
   * Activates the template for the caller: the agent (new from the plugin's agent template, or
   * theirs) and the automation (`origin = plugin`, `templateRef`) in one transaction; the pending
   * connector request of a new agent after the commit. 409 `automation.template_preview_stale`
   * for another preview hash, `automation.template_active` when the caller has one already.
   */
  async activate(
    orgId: string,
    accountId: string,
    source: GrantWriteSource,
    req: {
      plugin: string;
      name: string;
      agent: ActivationAgent;
      previewHash: string;
      timeZone?: string | undefined;
    },
  ): Promise<Automation> {
    const { task, agent } = await this.activateInTransaction(orgId, accountId, source, req);
    if (agent !== null) await this.fromTemplate.afterCommit(orgId, agent.view, agent.role);
    return task;
  }

  @Transactional()
  private async activateInTransaction(
    orgId: string,
    accountId: string,
    source: GrantWriteSource,
    req: {
      plugin: string;
      name: string;
      agent: ActivationAgent;
      previewHash: string;
      timeZone?: string | undefined;
    },
  ): Promise<{ task: Automation; agent: { view: AgentView; role: OrgRole } | null }> {
    const t = await this.offered(orgId, accountId, req.plugin, req.name);
    if (t.activeAutomationId !== null) throw templateActive(t.activeAutomationId);
    const dot = req.previewHash.indexOf(".");
    const templateHash = dot < 0 ? req.previewHash : req.previewHash.slice(0, dot);
    const agentHash = dot < 0 ? "" : req.previewHash.slice(dot + 1);
    if (templateHash !== t.hash) throw templatePreviewStale();
    let agentId: string;
    let created: { view: AgentView; role: OrgRole } | null = null;
    if (req.agent.kind === "new") {
      try {
        const { agent, role } = await this.fromTemplate.write(orgId, accountId, {
          templateId: await this.agentTemplateId(t),
          name: textOf(t.title),
          previewHash: agentHash,
        });
        created = { view: agent, role };
        agentId = agent.id;
      } catch (e) {
        if (e instanceof ApiError && e.code === "agent.template_preview_stale") {
          throw templatePreviewStale();
        }
        throw e;
      }
    } else {
      if (agentHash !== "existing") throw templatePreviewStale();
      agentId = req.agent.agentId;
    }
    const ref: AutomationTemplateRef = {
      plugin: t.plugin,
      name: t.name,
      version: t.version,
      hash: t.hash,
    };
    const trigger = taskTriggerOf(t);
    try {
      const task = await this.automations.create(
        orgId,
        accountId,
        source,
        {
          agentId,
          name: textOf(t.title),
          prompt: t.prompt,
          trigger,
          mode: t.mode,
          grants: t.grants.map((g) => ({ toolKey: g.toolKey })),
          ...(t.unattendedAsk !== null && { unattendedAsk: t.unattendedAsk }),
          ...(t.coalesceSeconds !== null && { coalesceSeconds: t.coalesceSeconds }),
          fromTemplate: ref,
        },
        req.timeZone,
      );
      return { task, agent: created };
    } catch (e) {
      // two activations at once: the unique index keeps one; the other is told which
      // (the transaction is aborted: no further read in it; the caller lists it again)
      if ((e as { code?: string }).code === "23505") throw templateActive("");
      throw e;
    }
  }

  /** The caller's plugin automation and the template now serving it; 404 otherwise. */
  private async ownTemplated(
    orgId: string,
    accountId: string,
    id: string,
  ): Promise<{ task: Automation; ref: AutomationTemplateRef; t: OfferedAutomationTemplate }> {
    const task = await this.automations.get(orgId, { accountId }, id);
    if (task.origin !== "plugin" || task.templateRef === null) throw automationNotFound();
    if (task.accountId !== accountId) throw automationForbidden();
    const ref = task.templateRef;
    const t = (await this.list(orgId, accountId)).find(
      (x) => x.plugin === ref.plugin && x.name === ref.name,
    );
    if (!t) throw templateNotFound();
    return { task, ref, t };
  }

  /** What applying the serving template to the caller's automation would change (spec §4.4). */
  async updateDiff(orgId: string, accountId: string, id: string): Promise<AutomationTemplateDiff> {
    const { task, t } = await this.ownTemplated(orgId, accountId, id);
    const have = new Set(
      (await this.automations.grants(orgId, { accountId }, id)).map((g) => g.toolKey),
    );
    const want = new Set(t.grants.map((g) => g.toolKey));
    const trigger = taskTriggerOf(t);
    const unattended = t.unattendedAsk;
    return {
      ...(task.prompt !== t.prompt && { prompt: [task.prompt, t.prompt] }),
      ...(triggerKey(task.trigger) !== triggerKey(trigger) && { trigger: [task.trigger, trigger] }),
      ...(task.mode !== t.mode && { mode: [task.mode, t.mode] }),
      ...(task.coalesceSeconds !== t.coalesceSeconds && {
        coalesceSeconds: [task.coalesceSeconds, t.coalesceSeconds],
      }),
      ...(task.unattendedAsk !== unattended && { unattendedAsk: [task.unattendedAsk, unattended] }),
      grantsAdded: [...want].filter((k) => !have.has(k)),
      grantsRemoved: [...have].filter((k) => !want.has(k)),
      hash: t.hash,
      version: t.version,
    };
  }

  /**
   * Applies or dismisses the serving template's update for the caller's automation (spec §4.4):
   * apply takes over the prompt, trigger, mode, unattended setting and coalescing and the grants
   * (added ones approved here); dismiss changes nothing but records the hash. Either clears the
   * update mark. 409 `automation.template_update_stale` for another hash.
   */
  @Transactional()
  async applyUpdate(
    orgId: string,
    accountId: string,
    id: string,
    req: { action: "apply" | "dismiss"; hash: string; timeZone?: string | undefined },
    source: GrantWriteSource,
  ): Promise<Automation> {
    const { task, ref, t } = await this.ownTemplated(orgId, accountId, id);
    if (req.hash !== t.hash) throw templateUpdateStale();
    if (req.action === "apply") {
      const diff = await this.updateDiff(orgId, accountId, id);
      const trigger = taskTriggerOf(t);
      // a schedule replacing an event trigger needs a zone: the member's (as on activation)
      const zone =
        diff.trigger !== undefined && trigger.kind === "cron" && task.trigger.kind === "event"
          ? (req.timeZone ??
            (
              await readMessageContext(this.kdb.db, {
                orgId,
                accountId,
                ...(req.timeZone !== undefined && { browser: { timeZone: req.timeZone } }),
              })
            ).timeZone ??
            "UTC")
          : undefined;
      const patch: UpdateTaskInput = {
        prompt: t.prompt,
        ...(diff.trigger !== undefined && { trigger }),
        ...(zone !== undefined && { timeZone: zone }),
        ...(diff.mode !== undefined && { mode: t.mode }),
        coalesceSeconds: t.coalesceSeconds,
        unattendedAsk: t.unattendedAsk,
      };
      await this.automations.update(orgId, accountId, id, patch, source.caller);
      for (const key of diff.grantsRemoved) {
        await this.automations.removeGrant(orgId, accountId, id, key);
      }
      if (diff.grantsAdded.length > 0) {
        await this.automations.addGrants(
          orgId,
          accountId,
          id,
          diff.grantsAdded.map((toolKey) => ({ toolKey })),
          source,
        );
      }
    }
    await this.kdb.db
      .updateTable("automations")
      .set({
        template_ref: JSON.stringify({ ...ref, version: t.version, hash: t.hash }),
        template_update: null,
        updated_at: new Date(),
      })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .execute();
    return this.automations.get(orgId, { accountId }, id);
  }
}

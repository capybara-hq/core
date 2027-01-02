import { randomUUID } from "node:crypto";
import type { AgentView } from "../../agents/agent-lookup.js";
import { readMessageContext } from "../../conversations/message-context.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import type { OrgRole } from "../../orgs/roles.js";
import { authorizeAutomationWrite } from "../computer-policy.js";
import { type EffectiveAutomationSettings, readAutomationSettings } from "../effective-settings.js";
import { acceptanceFixed, automationDisabled, runNowUnsupported } from "../errors.js";
import { oweAutomationFire, oweAutomationSettleUnfired } from "../job-ids.js";
import { pluginUsableIn } from "../plugin-lifecycle.js";
import { jitterForGap } from "../schedule-math.js";
import type { AutomationPatch } from "../store.js";
import type { Automation, AutomationTrigger, TaskRun } from "../types.js";
import {
  checkModeFits,
  checkTrigger,
  expiryOf,
  fireAt,
  isNonToolGrantKey,
  requiredText,
  resolveUpdatePick,
  toTimeTriggerInput,
  withZone,
} from "./helpers.js";
import type { AutomationsHost } from "./host.js";
import type { AutomationCaller } from "./types.js";
import {
  type AutomationActor,
  type CreateTaskInput,
  type GrantWriteSource,
  NAME_MAX,
  PROMPT_MAX,
  type TaskTarget,
  type UpdateTaskInput,
} from "./types.js";

/** Verifies automations are enabled and neither member nor org active caps are exceeded. */
async function assertCreateLimits(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  settings: EffectiveAutomationSettings,
): Promise<void> {
  if (!settings.enabled) throw automationDisabled();
  if ((await host.store.countActive(host.db, orgId, accountId)) >= settings.maxTasksPerMember) {
    throw new ApiError(
      "automation.limit_reached",
      `You already have ${settings.maxTasksPerMember} automations in this organization; delete one to create another`,
    );
  }
  if ((await host.store.countActive(host.db, orgId)) >= settings.maxTasksPerOrg) {
    throw new ApiError(
      "automation.limit_reached",
      `This organization already has ${settings.maxTasksPerOrg} automations; delete one to create another`,
    );
  }
}

/** Validates and resolves the initial trigger and sampled gap for a new automation. */
async function resolveCreateTrigger(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  input: CreateTaskInput,
  now: Date,
  settings: EffectiveAutomationSettings,
  browserTimeZone?: string,
): Promise<{ trigger: AutomationTrigger; gap: number | null }> {
  if (input.trigger.kind === "event") {
    const trigger = await host.checkEventTrigger(orgId, input.trigger, settings);
    return { trigger, gap: null };
  }
  const timeZone =
    input.timeZone ??
    (
      await readMessageContext(host.db, {
        orgId,
        accountId,
        ...(browserTimeZone !== undefined && { browser: { timeZone: browserTimeZone } }),
      })
    ).timeZone ??
    "UTC";
  const timed = withZone(input.trigger, timeZone);
  const gap = checkTrigger(timed, now, settings);
  return { trigger: timed, gap };
}

/** Creates an automation, its initial grants, and its audit record under the org lock. */
export async function createTask(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  source: GrantWriteSource,
  input: CreateTaskInput,
  browserTimeZone?: string,
): Promise<Automation> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, accountId, "automations.use");
  const t = host.db;
  const settings = await readAutomationSettings(t, host.config, orgId);
  await assertCreateLimits(host, orgId, accountId, settings);
  const noComputer = await authorizeAutomationWrite(
    t,
    orgId,
    accountId,
    source.caller,
    undefined,
    input,
  );

  const name = requiredText(input.name, "name", NAME_MAX);
  const prompt = requiredText(input.prompt, "prompt", PROMPT_MAX);
  const agent = await host.agents.get(orgId, input.agentId, accountId);
  const now = new Date();
  const { trigger, gap } = await resolveCreateTrigger(
    host,
    orgId,
    accountId,
    input,
    now,
    settings,
    browserTimeZone,
  );
  checkModeFits(input.mode, trigger);
  const target: TaskTarget = {
    mode: input.mode,
    conversationId: input.conversationId ?? null,
    chat: input.chat ?? null,
  };
  await host.checkTarget(orgId, accountId, agent.id, target);
  const pick = {
    model: input.model ?? null,
    effort: input.effort ?? null,
    deviceId: input.deviceId ?? null,
  };
  await host.checkPick(orgId, accountId, agent, target.mode, pick);
  const expiresAt = expiryOf(input.expiresAt ?? null, trigger, now, settings);
  const deviceId = await host.taskDeviceOf(orgId, { ...target, deviceId: pick.deviceId });
  const pending = deviceId !== null && (await host.devices.needsOwnerDecision(orgId, deviceId));
  const grants = await host.resolveGrants(orgId, role, agent, input.grants ?? [], deviceId, source);
  const id = randomUUID();
  const jitter = jitterForGap(id, gap);
  const task = await host.store.insertTask(t, {
    id,
    orgId,
    accountId,
    agentId: agent.id,
    name,
    prompt,
    trigger,
    ...target,
    ...pick,
    ...(noComputer && { noComputer: true as const }),
    unattendedAsk: input.unattendedAsk ?? null,
    coalesceSeconds: input.coalesceSeconds ?? null,
    ...(input.fromTemplate !== undefined && {
      origin: "plugin" as const,
      templateRef: input.fromTemplate,
    }),
    status: pending ? "paused" : "active",
    nextRunAt: pending ? null : fireAt(trigger, now, jitter),
    jitterSeconds: jitter,
    expiresAt,
  });
  for (const g of grants) await host.store.addGrant(t, id, g);
  await audit(t, {
    actorAccountId: accountId,
    orgId,
    action: "automation.created",
    target: id,
    detail: {
      name,
      agentId: agent.id,
      mode: target.mode,
      trigger,
      grants: grants.map((g) => g.toolKey),
    },
  });
  return task;
}

/** Rejects structural edits on acceptance-originated automations. */
function assertAcceptanceEditable(task: Automation, patch: UpdateTaskInput): void {
  if (
    task.origin === "acceptance" &&
    (patch.trigger !== undefined ||
      patch.timeZone !== undefined ||
      patch.agentId !== undefined ||
      patch.mode !== undefined ||
      patch.conversationId !== undefined ||
      patch.chat !== undefined)
  ) {
    throw acceptanceFixed();
  }
}

/** Revalidates tool grants when a task switches to a different agent. */
async function applyAgentChange(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  role: OrgRole,
  task: Automation,
  nextAgentId: string,
  changes: AutomationPatch,
): Promise<AgentView> {
  const agent = await host.agents.get(orgId, nextAgentId, accountId);
  changes.agentId = agent.id;
  // the grants were approved for the old agent's tools: each must hold for the new agent
  // too (refused, so the creator sees which), and takes the new agent's definition; network
  // and git and sandbox tier grants belong to no tool and stay as they are
  const held = (await host.store.listGrants(host.db, task.id)).filter(
    (g) => !isNonToolGrantKey(g.toolKey),
  );
  const regranted = await host.resolveGrants(
    orgId,
    role,
    agent,
    held.map((g) => ({
      toolKey: g.toolKey,
      ...(g.connectorId !== null && { connectorId: g.connectorId }),
    })),
    null,
    { approvedBy: "revalidation" },
  );
  for (const g of regranted) await host.store.addGrant(host.db, task.id, g);
  return agent;
}

/** Validates and applies trigger or time-zone changes on an automation update. */
async function applyTriggerChange(
  host: AutomationsHost,
  orgId: string,
  task: Automation,
  patch: UpdateTaskInput,
  now: Date,
  settings: EffectiveAutomationSettings,
  changes: AutomationPatch,
): Promise<void> {
  if (patch.trigger?.kind === "event") {
    // an event automation has no zone, tick or jitter: the next run time is cleared
    changes.trigger = await host.checkEventTrigger(orgId, patch.trigger, settings);
    changes.jitterSeconds = 0;
    changes.nextRunAt = null;
    return;
  }
  if (patch.trigger === undefined && patch.timeZone === undefined) return;
  // an event automation has no zone or tick to keep: a time trigger replacing its event
  // trigger names both
  const current = task.trigger.kind === "event" ? null : task.trigger;
  const zone = patch.timeZone ?? current?.timeZone;
  const base = patch.trigger ?? toTimeTriggerInput(current);
  if (zone === undefined || base === undefined) {
    throw new ApiError(
      "validation_failed",
      "An event automation takes a new trigger and a time zone together",
    );
  }
  const trigger = withZone(base, zone);
  const gap = checkTrigger(trigger, now, settings);
  changes.trigger = trigger;
  changes.jitterSeconds = jitterForGap(task.id, gap);
  if (task.status === "active") {
    changes.nextRunAt = fireAt(trigger, now, changes.jitterSeconds);
  }
}

/** Validates and applies model, effort, and device changes on an automation update. */
async function applyPickChange(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  task: Automation,
  target: TaskTarget,
  agentId: string,
  newAgent: AgentView | undefined,
  patch: UpdateTaskInput,
  changes: AutomationPatch,
): Promise<void> {
  // model, effort and device: `new` mode takes all three and `subject` mode a model and effort
  // (leaving them clears them), checked when they or the agent change
  const pick = resolveUpdatePick(target.mode, patch, task);
  await host.checkPick(
    orgId,
    accountId,
    newAgent ?? (await host.agents.get(orgId, agentId, accountId)),
    target.mode,
    pick,
    patch.deviceId !== undefined,
  );
  if (pick.model !== task.model) changes.model = pick.model;
  if (pick.effort !== task.effort) changes.effort = pick.effort;
  if (pick.deviceId !== task.deviceId) changes.deviceId = pick.deviceId;
  const nextDevice = await host.taskDeviceOf(orgId, { ...target, deviceId: pick.deviceId });
  if (
    task.status === "active" &&
    nextDevice &&
    nextDevice !== (await host.taskDeviceOf(orgId, task)) &&
    (await host.devices.needsOwnerDecision(orgId, nextDevice))
  ) {
    changes.status = "paused";
    changes.nextRunAt = null;
  }
}

/** Creator only: an org admin gets `automation.forbidden`, anyone else `automation.not_found`. */
export async function updateTask(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  id: string,
  patch: UpdateTaskInput,
  caller: AutomationCaller,
): Promise<Automation> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, accountId, "automations.use");
  const t = host.db;
  const task = await host.lockOwn(orgId, accountId, role, id);
  await authorizeAutomationWrite(t, orgId, accountId, caller, task, patch);
  assertAcceptanceEditable(task, patch);
  const settings = await readAutomationSettings(t, host.config, orgId);
  const now = new Date();
  const changes: AutomationPatch = {};
  if (patch.name !== undefined) changes.name = requiredText(patch.name, "name", NAME_MAX);
  if (patch.prompt !== undefined) {
    changes.prompt = requiredText(patch.prompt, "prompt", PROMPT_MAX);
  }

  const agentId = patch.agentId ?? task.agentId;
  let newAgent: AgentView | undefined;
  if (patch.agentId !== undefined && patch.agentId !== task.agentId) {
    newAgent = await applyAgentChange(host, orgId, accountId, role, task, patch.agentId, changes);
  }

  const target: TaskTarget = {
    mode: patch.mode ?? task.mode,
    conversationId: patch.conversationId !== undefined ? patch.conversationId : task.conversationId,
    chat: patch.chat !== undefined ? patch.chat : task.chat,
  };
  const targetChanged =
    changes.agentId !== undefined ||
    patch.mode !== undefined ||
    patch.conversationId !== undefined ||
    patch.chat !== undefined;
  if (targetChanged) {
    await host.checkTarget(orgId, accountId, agentId, target);
    Object.assign(changes, target);
  }

  await applyTriggerChange(host, orgId, task, patch, now, settings, changes);
  // the mode and the trigger after the patch must fit (subject needs events, chat needs time)
  if (patch.trigger !== undefined || patch.mode !== undefined) {
    checkModeFits(target.mode, changes.trigger ?? task.trigger);
  }
  if (patch.unattendedAsk !== undefined) changes.unattendedAsk = patch.unattendedAsk;
  if (patch.coalesceSeconds !== undefined) changes.coalesceSeconds = patch.coalesceSeconds;

  const pickChanged =
    patch.model !== undefined ||
    patch.effort !== undefined ||
    patch.deviceId !== undefined ||
    targetChanged;
  if (pickChanged) {
    await applyPickChange(host, orgId, accountId, task, target, agentId, newAgent, patch, changes);
  }
  if (patch.expiresAt !== undefined) {
    changes.expiresAt = expiryOf(patch.expiresAt, changes.trigger ?? task.trigger, now, settings);
  }

  if (
    Object.keys(changes).length &&
    (await host.invalidateDeviceGrant(orgId, task.id, accountId)) &&
    task.status === "active"
  ) {
    Object.assign(changes, {
      status: "paused",
      pauseReason: "creator",
      pausedBy: accountId,
      nextRunAt: null,
    });
  }
  const updated = (await host.store.updateTask(t, task.id, changes)) ?? task;
  await audit(t, {
    actorAccountId: accountId,
    orgId,
    action: "automation.updated",
    target: task.id,
    detail: { fields: Object.keys(changes).sort() },
  });
  return updated;
}

/** The creator, or an org admin (`automations.manage`); a task not active is returned as is. */
export async function pauseTask(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  id: string,
): Promise<Automation> {
  const { task, byAdmin } = await host.lockManaged(orgId, actor.accountId, id, "org.read");
  if (task.status !== "active") return task;
  await host.invalidateDeviceGrant(orgId, task.id, actor.accountId);
  const paused = await host.store.updateTask(host.db, task.id, {
    status: "paused",
    pauseReason: byAdmin ? "admin" : "creator",
    pausedBy: actor.accountId,
    nextRunAt: null,
  });
  await audit(host.db, {
    actorAccountId: actor.accountId,
    orgId,
    action: "automation.paused",
    target: task.id,
    detail: { reason: byAdmin ? "admin" : "creator", creator: task.accountId },
  });
  return paused ?? task;
}

/**
 * The creator (`automations.use`), or an org admin. The next run is computed from now (missed ticks
 * are not caught up) and the failure count starts over. An ended task cannot be resumed.
 */
export async function resumeTask(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  id: string,
  caller: AutomationCaller,
): Promise<Automation> {
  const { task, byAdmin } = await host.lockManaged(orgId, actor.accountId, id, "automations.use");
  await authorizeAutomationWrite(host.db, orgId, task.accountId, caller, task);
  if (task.status === "active") return task;
  await host.requireDelegation(orgId, task);
  if (task.status === "ended") throw new ApiError("conflict", "This automation has ended");
  if (
    task.templateRef !== null &&
    !(await pluginUsableIn(host.db, orgId, task.templateRef.plugin))
  ) {
    throw new ApiError(
      "conflict",
      "This automation's plugin is off in this organization; it resumes when the plugin is back",
    );
  }
  const settings = await readAutomationSettings(host.db, host.config, orgId);
  if (!settings.enabled) throw automationDisabled();
  const now = new Date();
  // an event automation has no next run time
  const next = task.trigger.kind === "event" ? null : fireAt(task.trigger, now, task.jitterSeconds);
  if (next === null && task.trigger.kind !== "event") {
    throw new ApiError("automation.once_in_past", "The task's time has passed; set a new time");
  }
  const resumed = await host.store.updateTask(host.db, task.id, {
    status: "active",
    pauseReason: null,
    pausedBy: null,
    consecutiveFailures: 0,
    nextRunAt: next,
  });
  await audit(host.db, {
    actorAccountId: actor.accountId,
    orgId,
    action: "automation.resumed",
    target: task.id,
    detail: { byAdmin, creator: task.accountId },
  });
  return resumed ?? task;
}

/** The creator, or an org admin. */
export async function removeTask(
  host: AutomationsHost,
  orgId: string,
  actor: AutomationActor,
  id: string,
): Promise<void> {
  const { task, byAdmin } = await host.lockManaged(orgId, actor.accountId, id, "org.read");
  await host.invalidateDeviceGrant(orgId, task.id, actor.accountId);
  await host.store.softDelete(host.db, task.id);
  await audit(host.db, {
    actorAccountId: actor.accountId,
    orgId,
    action: "automation.deleted",
    target: task.id,
    detail: { byAdmin, creator: task.accountId, name: task.name },
  });
}

/**
 * "Run now" (spec §6), creator only: a task run for the request time, outside the schedule (no
 * unique-key conflict with a tick, and `next_run_at` does not move), fired at once through the
 * fire job its transaction owes. `trial`: an attended trial run whose approvals become the task's
 * grants (§7). Counted in the rate limit like any run. An ended task cannot run; a paused one
 * can (only its creator gets here: the run is `manual`, which the fire's paused check lets by).
 * An event automation has neither (`automation.run_now_unsupported`): its runs are made from its
 * events (collaboration spec §4.1).
 */
export async function runTaskNow(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  id: string,
  opts: { trial: boolean; caller: AutomationCaller },
): Promise<TaskRun> {
  const { role } = await host.orgLock.lockAndAuthorize(orgId, accountId, "automations.use");
  const t = host.db;
  const task = await host.lockOwn(orgId, accountId, role, id);
  if (task.status === "ended") throw new ApiError("conflict", "This automation has ended");
  const noComputer = await authorizeAutomationWrite(t, orgId, accountId, opts.caller, task);
  if (task.trigger.kind === "event") throw runNowUnsupported();
  if (task.status === "paused") await host.requireDelegation(orgId, task);
  const settings = await readAutomationSettings(t, host.config, orgId);
  if (!settings.enabled) throw automationDisabled();
  const run = await host.store.insertRun(t, {
    id: randomUUID(),
    taskId: task.id,
    orgId,
    scheduledFor: new Date(),
    trial: opts.trial,
    manual: true,
    noComputer,
  });
  if (!run) throw new ApiError("conflict", "The task is being run; retry");
  await audit(t, {
    actorAccountId: accountId,
    orgId,
    action: "automation.run_now",
    target: task.id,
    detail: { taskRunId: run.id, trial: opts.trial },
  });
  await oweAutomationFire(host.outbox, run.id, orgId);
  // a fire job that fails for good before its claim leaves the run to this check (`removed`)
  await oweAutomationSettleUnfired(host.outbox, run.id, orgId, run.scheduledFor, null);
  return run;
}

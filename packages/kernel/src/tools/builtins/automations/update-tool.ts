import { ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";
import type { UpdateTaskInput } from "../../../automations/automations.service.js";
import type { Automation } from "../../../automations/types.js";
import { BUILTIN } from "../../builtin-names.js";
import type { BuiltinCallContext, BuiltinTool, CallPolicyContext } from "../../registry.js";
import { clip, display } from "../sandbox/common.js";
import {
  BOTH_TRIGGERS_TEXT,
  INVALID_UPDATE_TEXT,
  NOTHING_TO_UPDATE_TEXT,
  notYoursText,
} from "./errors.js";
import {
  ask,
  deny,
  nextRunWords,
  sameTarget,
  scheduleWords,
  targetFields,
  targetWords,
  toolsWords,
  triggerOf,
  uniqueSorted,
  updateChatError,
  type Words,
  withZone,
} from "./formatting.js";
import type { AutomationRuntime } from "./runtime.js";
import {
  CHAT_SCHEMA,
  CRON_SCHEMA,
  MODE_SCHEMA,
  NAME_MAX,
  PROMPT_MAX,
  PROMPT_SHOWN,
  RUN_AT_SCHEMA,
  TOOL_KEYS_SCHEMA,
  UpdateInput,
} from "./schemas.js";
import { resolveModeTarget, storedTarget } from "./targets.js";

const nothingToUpdate = (i: UpdateInput) =>
  i.name === undefined &&
  i.prompt === undefined &&
  i.cron === undefined &&
  i.runAt === undefined &&
  i.mode === undefined &&
  i.chat === undefined &&
  i.approvedTools === undefined;

const UPDATE_SPEC: ToolSpec = {
  name: BUILTIN.AutomationUpdate,
  description:
    "Change one of the user's automations: its name, prompt, schedule, where it runs (a new " +
    "conversation, this conversation or an IM chat, and the agent) or its approved tools. Pass " +
    "the task id and only the fields to change; approvedTools replaces the whole list. Every " +
    "call asks the user to approve the change first. It does not pause, resume or delete a task.",
  keyArgs: ["id"],
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1, maxLength: 100, description: "The task id." },
      name: { type: "string", minLength: 1, maxLength: NAME_MAX, description: "A new name." },
      prompt: {
        type: "string",
        minLength: 1,
        maxLength: PROMPT_MAX,
        description: "A new prompt for every later run.",
      },
      cron: CRON_SCHEMA,
      runAt: RUN_AT_SCHEMA,
      mode: MODE_SCHEMA,
      chat: {
        ...CHAT_SCHEMA,
        description: 'For mode "chat": the IM chat every run posts into; replaces the target.',
      },
      approvedTools: {
        ...TOOL_KEYS_SCHEMA,
        description: `${TOOL_KEYS_SCHEMA.description} Replaces the task's whole list; pass [] to remove every approved tool, omit it to keep the list.`,
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
};

function parseUpdateInput(
  raw: unknown,
): { ok: true; input: UpdateInput } | { ok: false; error: ToolError } {
  const parsed = UpdateInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: new ToolError(INVALID_UPDATE_TEXT) };
  const input = parsed.data;
  if (input.cron !== undefined && input.runAt !== undefined) {
    return { ok: false, error: new ToolError(BOTH_TRIGGERS_TEXT) };
  }
  const bad = updateChatError(input);
  if (bad !== null) return { ok: false, error: bad };
  if (nothingToUpdate(input)) return { ok: false, error: new ToolError(NOTHING_TO_UPDATE_TEXT) };
  return { ok: true, input };
}

function formatApprovedToolsDiff(
  approvedTools: readonly string[] | undefined,
  grants: readonly string[],
): Words {
  if (approvedTools === undefined) {
    // the tools the task keeps are part of what the person approves
    const kept = toolsWords(grants);
    return {
      zh: `预先批准的工具：${kept.zh}（不变）`,
      en: `approved tools: ${kept.en} (unchanged)`,
    };
  }
  const next = uniqueSorted(approvedTools);
  const added = next.filter((k) => !grants.includes(k));
  const removed = grants.filter((k) => !next.includes(k));
  const all = toolsWords(next);
  const delta: Words[] = [];
  if (added.length > 0) {
    delta.push({ zh: `新增 ${added.join("、")}`, en: `adds ${added.join(", ")}` });
  }
  if (removed.length > 0) {
    delta.push({ zh: `移除 ${removed.join("、")}`, en: `removes ${removed.join(", ")}` });
  }
  const dZh = delta.length > 0 ? `（${delta.map((d) => d.zh).join("；")}）` : "（不变）";
  const dEn = delta.length > 0 ? ` (${delta.map((d) => d.en).join("; ")})` : " (unchanged)";
  return {
    zh: `预先批准的工具：${all.zh}${dZh}`,
    en: `approved tools: ${all.en}${dEn}`,
  };
}

async function updateCard(
  rt: AutomationRuntime,
  input: UpdateInput,
  task: Automation,
  grants: readonly string[],
  ctx: Pick<CallPolicyContext, "orgId" | "accountId" | "conversationId">,
): Promise<Words> {
  const zh: string[] = [];
  const en: string[] = [];
  if (input.name !== undefined && input.name.trim() !== task.name) {
    zh.push(`名称「${clip(task.name, 80)}」→「${clip(input.name, 80)}」`);
    en.push(`name "${clip(task.name, 80)}" → "${clip(input.name, 80)}"`);
  }
  if (input.prompt !== undefined && input.prompt.trim() !== task.prompt) {
    const shown = clip(input.prompt, PROMPT_SHOWN);
    zh.push(`新提示词「${shown}」`);
    en.push(`new prompt "${shown}"`);
  }
  const trigger = triggerOf(input);
  if (trigger !== undefined) {
    const before = scheduleWords(task.trigger);
    const after = scheduleWords(withZone(trigger, await rt.zoneOf(task, ctx)));
    zh.push(`时间 ${before.zh} → ${after.zh}`);
    en.push(`schedule ${before.en} → ${after.en}`);
  }
  if (input.mode !== undefined) {
    const db = rt.db();
    const before = await storedTarget(db, task);
    const after = await resolveModeTarget(db, input.mode, input.chat, ctx);
    if (!sameTarget(before, after)) {
      const b = targetWords(before, ctx.conversationId);
      const a = targetWords(after, ctx.conversationId);
      zh.push(`运行位置 ${b.zh} → ${a.zh}`);
      en.push(`runs in ${b.en} → ${a.en}`);
    }
  }
  if (input.chat?.agentId !== undefined && input.chat.agentId !== task.agentId) {
    zh.push(`智能体 ${clip(task.agentId, 80)} → ${clip(input.chat.agentId, 80)}`);
    en.push(`agent ${clip(task.agentId, 80)} → ${clip(input.chat.agentId, 80)}`);
  }
  const tools = formatApprovedToolsDiff(input.approvedTools, grants);
  zh.push(tools.zh);
  en.push(tools.en);
  const name = clip(task.name, 80);
  const none = { zh: "没有改动", en: "no changes" };
  return {
    zh: `修改自动化「${name}」：${zh.length > 0 ? zh.join("；") : none.zh}`,
    en: `Change the automation "${name}": ${en.length > 0 ? en.join("; ") : none.en}`,
  };
}

async function buildUpdatePatch(
  rt: AutomationRuntime,
  input: UpdateInput,
  task: Automation,
  zone: string,
  ctx: BuiltinCallContext,
): Promise<UpdateTaskInput> {
  const patch: UpdateTaskInput = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.prompt !== undefined) patch.prompt = input.prompt;
  const trigger = triggerOf(input);
  if (trigger !== undefined) {
    patch.trigger = trigger;
    // an event task has no zone of its own: a time trigger replacing it takes the conversation's
    if (task.trigger.kind === "event") patch.timeZone = zone;
  }
  if (input.mode !== undefined) {
    const target = await resolveModeTarget(rt.db(), input.mode, input.chat, ctx);
    const f = targetFields(target);
    patch.mode = f.mode;
    patch.conversationId = f.conversationId ?? null;
    patch.chat = f.chat ?? null;
    // the chat's agent maps to the service's task agent (the HTTP shape stays flat)
    if (input.chat?.agentId !== undefined) patch.agentId = input.chat.agentId;
  }
  return patch;
}

export function updateAutomationTool(rt: AutomationRuntime): BuiltinTool {
  return {
    spec: UPDATE_SPEC,
    defaultPolicy: "ask",
    unavailable: rt.unavailable,
    async callPolicy(raw, ctx) {
      const key = BUILTIN.AutomationUpdate;
      const checked = parseUpdateInput(raw);
      if (!checked.ok) return deny(key, checked.error.message);
      const { input } = checked;
      const task = await rt.ownTask(ctx.orgId, ctx.accountId, input.id);
      if (task === null) return deny(key, notYoursText(input.id));
      const grants = await rt.grantKeys(task.id);
      return ask(key, await updateCard(rt, input, task, grants, ctx));
    },
    async run(raw, ctx) {
      const checked = parseUpdateInput(raw);
      if (!checked.ok) throw checked.error;
      const { input } = checked;
      const svc = await rt.service();
      const task = await rt.ownTask(ctx.orgId, ctx.accountId, input.id);
      if (task === null) throw new ToolError(notYoursText(input.id));
      await rt.sameAsApproved(
        ctx,
        BUILTIN.AutomationUpdate,
        await updateCard(rt, input, task, await rt.grantKeys(task.id), ctx),
      );
      const zone = await rt.zoneOf(task, ctx);
      const patch = await buildUpdatePatch(rt, input, task, zone, ctx);
      const updated = await rt.call(
        () =>
          rt.updates.apply(svc, ctx.orgId, ctx.accountId, task, patch, input.approvedTools, {
            caller: { kind: "conversation", conversationId: ctx.conversationId },
            approvedBy: ctx.personallyConfirmed ? "personal-confirmation" : "none",
          }),
        { id: input.id, zone },
      );
      const grants = await rt.grantKeys(updated.id);
      const when = scheduleWords(updated.trigger);
      const where = targetWords(await storedTarget(rt.db(), updated), ctx.conversationId);
      const next = updated.status === "active" ? nextRunWords(updated.trigger, rt.now()) : null;
      return {
        content: [
          {
            type: "text",
            text:
              `Updated automation "${updated.name}" (id ${updated.id}): runs ${when.en} in ` +
              `${where.en}; status ${updated.status}${next === null ? "" : `; next run ${next}`}. ` +
              `Approved tools: ${toolsWords(grants).en}.`,
          },
        ],
        display: display(`已修改自动化「${updated.name}」`, `Updated automation "${updated.name}"`),
      };
    },
  };
}

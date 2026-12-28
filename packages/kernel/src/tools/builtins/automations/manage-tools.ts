import { ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";
import type { ChatTarget } from "../../../automations/automations.service.js";
import { BUILTIN } from "../../builtin-names.js";
import type { BuiltinTool } from "../../registry.js";
import { localTime } from "../current-time.js";
import { clip, display } from "../sandbox/common.js";
import { INVALID_ID_TEXT, notYoursText } from "./errors.js";
import { scheduleWords, targetWords } from "./formatting.js";
import type { AutomationRuntime } from "./runtime.js";
import { IdInput } from "./schemas.js";
import { storedTarget } from "./targets.js";

const LIST_SPEC: ToolSpec = {
  name: BUILTIN.AutomationList,
  description:
    "List the user's automations in this organization: id, name, schedule with its time " +
    "zone, status, next run and where runs go. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const TARGETS_SPEC: ToolSpec = {
  name: BUILTIN.AutomationTargets,
  description:
    "List the IM chats automation runs can be delivered to for the user in this " +
    "organization: each chat's connection id, chat id, chat type and the connection's agent id, " +
    "with a label naming the connection. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const DELETE_SPEC: ToolSpec = {
  name: BUILTIN.AutomationDelete,
  description:
    "Delete one of the user's automations for good: it never runs again; past conversations " +
    "stay. Use it when the user asks to stop or remove a task. Only the user's own tasks can be " +
    "deleted.",
  keyArgs: ["id"],
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1, maxLength: 100, description: "The task id." },
    },
    required: ["id"],
    additionalProperties: false,
  },
};

/** A target's fields in the model-facing line (`AutomationTargets`). */
const targetLine = (t: ChatTarget): string =>
  `- ${clip(t.label, 120)}: connectionId=${t.connectionId}, chatId=${t.chatId}, ` +
  `chatType=${t.chatType}, agentId=${t.agentId} (${clip(t.connectionName, 80)}, ${t.plugin})`;

export function listAutomationsTool(rt: AutomationRuntime): BuiltinTool {
  return {
    spec: LIST_SPEC,
    defaultPolicy: "allow",
    unavailable: rt.unavailable,
    async run(_raw, ctx) {
      const svc = await rt.service();
      await rt.liveRole(ctx);
      const tasks = await rt.call(() => svc.listOwn(ctx.orgId, { accountId: ctx.accountId }), {});
      if (tasks.length === 0) {
        return {
          content: [{ type: "text", text: "The user has no automations in this organization." }],
          display: display("没有自动化", "No automations"),
        };
      }
      const db = rt.db();
      const lines: string[] = [];
      for (const t of tasks) {
        const where = targetWords(await storedTarget(db, t), ctx.conversationId).en;
        const status =
          t.status === "paused" && t.pauseReason !== null ? `paused (${t.pauseReason})` : t.status;
        const next =
          t.nextRunAt === null || t.trigger.kind === "event"
            ? "none"
            : localTime(t.nextRunAt, t.trigger.timeZone).local.slice(0, 16).replace("T", " ");
        lines.push(
          `- ${t.id}: "${t.name}", ${scheduleWords(t.trigger).en}, ${status}, next run ${next}, ` +
            `runs in ${where}`,
        );
      }
      return {
        content: [
          {
            type: "text",
            text: `The user's automations (${tasks.length}):\n${lines.join("\n")}`,
          },
        ],
        display: display(`列出自动化（${tasks.length} 个）`, `Listed ${tasks.length} automations`),
      };
    },
  };
}

export function targetsAutomationsTool(rt: AutomationRuntime): BuiltinTool {
  return {
    spec: TARGETS_SPEC,
    defaultPolicy: "allow",
    unavailable: rt.unavailable,
    async run(_raw, ctx) {
      const svc = await rt.service();
      await rt.liveRole(ctx);
      const items = await rt.call(() => svc.chatTargets(ctx.orgId, ctx.accountId), {});
      if (items.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                "The user has no IM chats automation runs can be delivered to in this " +
                "organization; a chat appears once the user has messaged the channel's bot or " +
                "talked in a group.",
            },
          ],
          display: display("没有可送达的聊天", "No delivery chats"),
        };
      }
      return {
        content: [
          {
            type: "text",
            text:
              `The IM chats this user can deliver automation runs to (${items.length}):\n` +
              items.map(targetLine).join("\n"),
          },
        ],
        display: display(
          `可送达的聊天（${items.length} 个）`,
          `Listed ${items.length} delivery chats`,
        ),
      };
    },
  };
}

export function deleteAutomationTool(rt: AutomationRuntime): BuiltinTool {
  return {
    spec: DELETE_SPEC,
    // deleting one's own task only narrows what runs (spec §11)
    defaultPolicy: "allow",
    unavailable: rt.unavailable,
    async run(raw, ctx) {
      const parsed = IdInput.safeParse(raw);
      if (!parsed.success) throw new ToolError(INVALID_ID_TEXT);
      const { id } = parsed.data;
      const svc = await rt.service();
      // only the person's own task, even for an org admin (who may delete others' on the page)
      const task = await rt.ownTask(ctx.orgId, ctx.accountId, id);
      if (task === null) throw new ToolError(notYoursText(id));
      await rt.liveRole(ctx);
      await rt.call(() => svc.remove(ctx.orgId, { accountId: ctx.accountId }, task.id), { id });
      return {
        content: [{ type: "text", text: `Deleted automation "${task.name}" (id ${task.id}).` }],
        display: display(`已删除自动化「${task.name}」`, `Deleted automation "${task.name}"`),
      };
    },
  };
}

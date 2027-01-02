import { ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";
import type { TriggerInput } from "../../../automations/automations.service.js";
import { BUILTIN } from "../../builtin-names.js";
import type { BuiltinCallContext, BuiltinTool, CallPolicyContext } from "../../registry.js";
import { clip, display } from "../sandbox/common.js";
import { INVALID_CREATE_TEXT, ONE_TRIGGER_TEXT } from "./errors.js";
import {
  ask,
  createChatError,
  deny,
  filterWords,
  nextRunWords,
  scheduleWords,
  type Target,
  targetFields,
  targetWords,
  toolsWords,
  triggerCount,
  triggerOf,
  uniqueSorted,
  type Words,
  withZone,
} from "./formatting.js";
import type { AutomationRuntime } from "./runtime.js";
import {
  CHAT_SCHEMA,
  CREATE_MODE_SCHEMA,
  CRON_SCHEMA,
  CreateInput,
  EVENT_TRIGGER_SCHEMA,
  NAME_MAX,
  PROMPT_MAX,
  RUN_AT_SCHEMA,
  TOOL_KEYS_SCHEMA,
} from "./schemas.js";
import { resolveModeTarget } from "./targets.js";

interface CreatePlan {
  trigger: TriggerInput | undefined;
  zone: string;
  target: Target;
  tools: string[];
  agentId: string;
}

async function createPlan(
  rt: AutomationRuntime,
  input: CreateInput,
  ctx: CallPolicyContext | BuiltinCallContext,
): Promise<CreatePlan> {
  const trigger = triggerOf(input);
  const zone = await rt.timeZoneOf(ctx.orgId, ctx.conversationId);
  const target = await resolveModeTarget(rt.db(), input.mode, input.chat, ctx);
  return {
    trigger,
    zone,
    target,
    tools: uniqueSorted(input.approvedTools ?? []),
    agentId: input.chat?.agentId ?? ctx.agentId,
  };
}

function unattendedAskWords(askValue: CreateInput["unattendedAsk"]): Words {
  if (askValue === undefined) return { zh: "", en: "" };
  if (askValue === "fail") {
    return {
      zh: "；无人值守时的提问：直接失败",
      en: "; a question in an unattended run fails the call",
    };
  }
  return {
    zh: "；无人值守时的提问：等待回答",
    en: "; a question in an unattended run waits for the user",
  };
}

function createCard(
  input: CreateInput,
  p: CreatePlan,
  conversationId: string,
  runAgentId: string,
): Words {
  const when = scheduleWords(withZone(p.trigger as TriggerInput, p.zone));
  const where = targetWords(p.target, conversationId);
  const tools = toolsWords(p.tools);
  const filter = filterWords(input.trigger?.filter ?? []);
  const askSuffix = unattendedAskWords(input.unattendedAsk);
  const name = clip(input.name, NAME_MAX);
  const agent =
    p.agentId === runAgentId
      ? { zh: "", en: "" }
      : { zh: `；以智能体 ${p.agentId} 运行`, en: `; runs as agent ${p.agentId}` };
  return {
    zh: `创建自动化「${name}」：${when.zh}${filter === null ? "" : `；筛选：${filter}`}；运行位置：${where.zh}${agent.zh}；预先批准的工具：${tools.zh}${askSuffix.zh}`,
    en: `Create the automation "${name}": ${when.en}${filter === null ? "" : `; filter: ${filter}`}; runs in ${where.en}${agent.en}; approved tools: ${tools.en}${askSuffix.en}`,
  };
}

const CREATE_SPEC: ToolSpec = {
  name: BUILTIN.AutomationCreate,
  description:
    "Create an automation for the user: this agent runs the prompt on a schedule (cron), " +
    "once at a time (runAt), in the user's time zone, or when events happen (trigger: an event " +
    "source, types and an optional filter on their facts), acting as the user. Each run starts a new " +
    "conversation, posts into this conversation, or posts into an IM chat the user names with " +
    'chat. Use it when the user asks for something recurring or later ("every weekday at 9 ' +
    'send me a brief", "remind me at 3 pm"). Every call asks the user to approve the whole task ' +
    "first. Runs happen without the user present: write the prompt so it stands on its own, and " +
    "list in approvedTools the tools a run needs without asking. Do not use it for work to do now.",
  keyArgs: ["name"],
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        minLength: 1,
        maxLength: NAME_MAX,
        description: 'A short name for the task, e.g. "Morning brief".',
      },
      prompt: {
        type: "string",
        minLength: 1,
        maxLength: PROMPT_MAX,
        description:
          "The message each run starts with, written as the user's instruction to this agent.",
      },
      cron: CRON_SCHEMA,
      runAt: RUN_AT_SCHEMA,
      trigger: EVENT_TRIGGER_SCHEMA,
      mode: CREATE_MODE_SCHEMA,
      chat: {
        ...CHAT_SCHEMA,
        description: 'For mode "chat": the IM chat every run posts into.',
      },
      approvedTools: TOOL_KEYS_SCHEMA,
      unattendedAsk: {
        type: "string",
        enum: ["fail", "wait"],
        description:
          "What a question asked in an unattended run does: fail the call, or wait for the user. " +
          "Omit to follow the organization's default.",
      },
    },
    required: ["name", "prompt", "mode"],
    additionalProperties: false,
  },
};

export function createAutomationTool(rt: AutomationRuntime): BuiltinTool {
  return {
    spec: CREATE_SPEC,
    defaultPolicy: "ask",
    unavailable: rt.unavailable,
    async callPolicy(raw, ctx) {
      const key = BUILTIN.AutomationCreate;
      const parsed = CreateInput.safeParse(raw);
      if (!parsed.success) return deny(key, INVALID_CREATE_TEXT);
      if (triggerCount(parsed.data) !== 1) return deny(key, ONE_TRIGGER_TEXT);
      const bad = createChatError(parsed.data);
      if (bad !== null) return deny(key, bad.message);
      const p = await createPlan(rt, parsed.data, ctx);
      return ask(key, createCard(parsed.data, p, ctx.conversationId, ctx.agentId));
    },
    async run(raw, ctx) {
      const parsed = CreateInput.safeParse(raw);
      if (!parsed.success) throw new ToolError(INVALID_CREATE_TEXT);
      const input = parsed.data;
      const bad = createChatError(input);
      if (bad !== null) throw bad;
      const svc = await rt.service();
      const p = await createPlan(rt, input, ctx);
      if (p.trigger === undefined || triggerCount(input) !== 1) {
        throw new ToolError(ONE_TRIGGER_TEXT);
      }
      // the zone and target are recomputed now: they must be the ones the person approved
      await rt.sameAsApproved(
        ctx,
        BUILTIN.AutomationCreate,
        createCard(input, p, ctx.conversationId, ctx.agentId),
      );
      const trigger = p.trigger;
      const task = await rt.call(
        () =>
          svc.create(
            ctx.orgId,
            ctx.accountId,
            {
              caller: { kind: "conversation", conversationId: ctx.conversationId },
              approvedBy: ctx.personallyConfirmed ? "personal-confirmation" : "none",
            },
            {
              agentId: p.agentId,
              name: input.name,
              prompt: input.prompt,
              trigger,
              timeZone: p.zone,
              ...targetFields(p.target),
              grants: p.tools.map((toolKey) => ({ toolKey })),
              ...(input.unattendedAsk !== undefined && { unattendedAsk: input.unattendedAsk }),
            },
          ),
        { zone: p.zone },
      );
      const when = scheduleWords(task.trigger);
      const where = targetWords(p.target, ctx.conversationId);
      const next = nextRunWords(task.trigger, rt.now());
      return {
        content: [
          {
            type: "text",
            text:
              `Created automation "${task.name}" (id ${task.id}): runs ${when.en} in ` +
              `${where.en}${next === null ? "" : `; next run ${next}`}. Approved tools: ` +
              `${toolsWords(p.tools).en}.`,
          },
        ],
        display: display(
          `已创建自动化「${task.name}」 · ${when.zh}`,
          `Created automation "${task.name}" · ${when.en}`,
        ),
      };
    },
  };
}

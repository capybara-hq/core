import type { ToolSpec } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { BUILTIN } from "../../builtin-names.js";

export const NAME_MAX = 200;
export const PROMPT_MAX = 20_000;
export const TOOLS_MAX = 50;
/** How much of a new prompt an update's card shows. */
export const PROMPT_SHOWN = 300;

const TOOL_KEYS_SCHEMA = {
  type: "array",
  maxItems: TOOLS_MAX,
  items: { type: "string", minLength: 1, maxLength: 200 },
  description:
    "Tool keys the task may use without asking when it runs unattended, e.g. " +
    '["WebSearch", "mcp__docs__search"]. Only tools this agent has now; tools that always ask a ' +
    "person (AutomationCreate, AutomationUpdate, ...) cannot be listed. A run that needs a tool not listed " +
    "fails that call. The person sees and approves this list.",
} as const;

const CRON_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 100,
  description:
    "A repeating schedule: a 5-field cron expression (minute hour day-of-month month " +
    'day-of-week) in the user\'s time zone, e.g. "0 9 * * 1-5" for 09:00 on weekdays or ' +
    '"30 8 * * *" for 08:30 every day. The organization sets a minimum interval (usually one ' +
    "hour). Pass cron or runAt, not both.",
} as const;

const RUN_AT_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 40,
  description:
    "A single run: a local date-time YYYY-MM-DDTHH:mm in the user's time zone, without an " +
    'offset, e.g. "2026-12-01T15:00". Call CurrentTime first to know the date and time now. ' +
    "Pass cron or runAt, not both.",
} as const;

const CREATE_MODE_SCHEMA = {
  type: "string",
  enum: ["new", "here", "chat", "subject"],
  description:
    '"new": every run starts a new conversation with this agent. "here": every run posts the ' +
    "prompt into this conversation (in an IM direct chat: the chat's current conversation), " +
    'e.g. for "check this again at 3 pm". "chat": every run posts into the IM chat named by ' +
    'chat. "subject": one conversation per event subject, reused for later events of the same ' +
    'subject; only with an event trigger, which cannot use "chat".',
} as const;

const EVENT_TRIGGER_SCHEMA = {
  type: "object",
  description:
    "Run when events happen instead of on a schedule. Pass trigger, or cron, or runAt: exactly one.",
  properties: {
    kind: { type: "string", enum: ["event"] },
    source: {
      type: "string",
      minLength: 1,
      maxLength: 214,
      description:
        "The extension that emits the events, as the Platform operation automations.event-sources lists it.",
    },
    types: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      items: { type: "string", minLength: 1, maxLength: 100 },
      description: 'Event types of that source, e.g. ["item.created"].',
    },
    filter: {
      type: "array",
      maxItems: 20,
      description:
        "Optional: keep only events whose facts match every clause. Filter only on filterable facts.",
      items: {
        type: "object",
        properties: {
          fact: { type: "string", minLength: 1, maxLength: 100 },
          op: {
            type: "string",
            enum: ["eq", "in", "contains"],
            description:
              "eq: the fact equals a scalar; in: a string fact is one of a list of strings; contains: a string[] fact contains a string.",
          },
          value: {
            description: "A string, number or boolean, or a list of strings for in.",
          },
        },
        required: ["fact", "op", "value"],
        additionalProperties: false,
      },
    },
  },
  required: ["kind", "source", "types"],
  additionalProperties: false,
} as const;

const MODE_SCHEMA = {
  type: "string",
  enum: ["new", "here", "chat"],
  description:
    '"new": every run starts a new conversation with this agent. "here": every run posts the ' +
    "prompt into this conversation (in an IM direct chat: the chat's current conversation), " +
    'e.g. for "check this again at 3 pm". "chat": every run posts into the IM chat named by ' +
    "chat.",
} as const;

const CHAT_SCHEMA = {
  type: "object",
  properties: {
    connectionId: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description: "The id of the active channel connection that delivers to the chat.",
    },
    chatId: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description: "The chat's id within that connection, e.g. a DM's user id or a group's id.",
    },
    chatType: {
      type: "string",
      enum: ["dm", "group"],
      description:
        'The kind of chat: "dm" (the default) or "group". A group needs a channel with threads.',
    },
    agentId: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description:
        "The agent the chat belongs to; defaults to this run's agent. A chat target must use " +
        "the connection's agent.",
    },
  },
  required: ["connectionId", "chatId"],
  additionalProperties: false,
} as const;

export const CREATE_SPEC: ToolSpec = {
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

export const UPDATE_SPEC: ToolSpec = {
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

export const LIST_SPEC: ToolSpec = {
  name: BUILTIN.AutomationList,
  description:
    "List the user's automations in this organization: id, name, schedule with its time " +
    "zone, status, next run and where runs go. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

export const TARGETS_SPEC: ToolSpec = {
  name: BUILTIN.AutomationTargets,
  description:
    "List the IM chats automation runs can be delivered to for the user in this " +
    "organization: each chat's connection id, chat id, chat type and the connection's agent id, " +
    "with a label naming the connection. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

export const DELETE_SPEC: ToolSpec = {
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

const ToolKeys = z.array(z.string().min(1).max(200)).max(TOOLS_MAX);
const Mode = z.enum(["new", "here", "chat"]);
const Chat = z
  .object({
    connectionId: z.string().min(1).max(100),
    chatId: z.string().min(1).max(500),
    chatType: z.enum(["dm", "group"]).optional(),
    agentId: z.string().min(1).max(100).optional(),
  })
  .strict();
export type ChatInput = z.infer<typeof Chat>;

const EventTrigger = z
  .object({
    kind: z.literal("event"),
    source: z.string().min(1).max(214),
    types: z.array(z.string().min(1).max(100)).min(1).max(64),
    filter: z
      .array(
        z
          .object({
            fact: z.string().min(1).max(100),
            op: z.enum(["eq", "in", "contains"]),
            value: z.union([
              z.string().max(500),
              z.number(),
              z.boolean(),
              z.array(z.string().max(500)).max(100),
            ]),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  })
  .strict();
export type EventTriggerInput = z.infer<typeof EventTrigger>;

export const CreateInput = z
  .object({
    name: z.string().min(1).max(NAME_MAX),
    prompt: z.string().min(1).max(PROMPT_MAX),
    cron: z.string().min(1).max(100).optional(),
    runAt: z.string().min(1).max(40).optional(),
    trigger: EventTrigger.optional(),
    mode: z.enum(["new", "here", "chat", "subject"]),
    chat: Chat.optional(),
    approvedTools: ToolKeys.optional(),
    unattendedAsk: z.enum(["fail", "wait"]).optional(),
  })
  .strict();
export type CreateInput = z.infer<typeof CreateInput>;

export const UpdateInput = z
  .object({
    id: z.string().min(1).max(100),
    name: z.string().min(1).max(NAME_MAX).optional(),
    prompt: z.string().min(1).max(PROMPT_MAX).optional(),
    cron: z.string().min(1).max(100).optional(),
    runAt: z.string().min(1).max(40).optional(),
    mode: Mode.optional(),
    chat: Chat.optional(),
    approvedTools: ToolKeys.optional(),
  })
  .strict();
export type UpdateInput = z.infer<typeof UpdateInput>;

export const IdInput = z.object({ id: z.string().min(1).max(100) }).strict();

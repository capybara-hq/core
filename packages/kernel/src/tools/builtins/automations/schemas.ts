import { z } from "zod";

export const NAME_MAX = 200;
export const PROMPT_MAX = 20_000;
export const TOOLS_MAX = 50;
/** How much of a new prompt an update's card shows. */
export const PROMPT_SHOWN = 300;

export const TOOL_KEYS_SCHEMA = {
  type: "array",
  maxItems: TOOLS_MAX,
  items: { type: "string", minLength: 1, maxLength: 200 },
  description:
    "Tool keys the task may use without asking when it runs unattended, e.g. " +
    '["WebSearch", "mcp__docs__search"]. Only tools this agent has now; tools that always ask a ' +
    "person (AutomationCreate, AutomationUpdate, ...) cannot be listed. A run that needs a tool not listed " +
    "fails that call. The person sees and approves this list.",
} as const;

export const CRON_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 100,
  description:
    "A repeating schedule: a 5-field cron expression (minute hour day-of-month month " +
    'day-of-week) in the user\'s time zone, e.g. "0 9 * * 1-5" for 09:00 on weekdays or ' +
    '"30 8 * * *" for 08:30 every day. The organization sets a minimum interval (usually one ' +
    "hour). Pass cron or runAt, not both.",
} as const;

export const RUN_AT_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 40,
  description:
    "A single run: a local date-time YYYY-MM-DDTHH:mm in the user's time zone, without an " +
    'offset, e.g. "2026-12-01T15:00". Call CurrentTime first to know the date and time now. ' +
    "Pass cron or runAt, not both.",
} as const;

export const CREATE_MODE_SCHEMA = {
  type: "string",
  enum: ["new", "here", "chat", "subject"],
  description:
    '"new": every run starts a new conversation with this agent. "here": every run posts the ' +
    "prompt into this conversation (in an IM direct chat: the chat's current conversation), " +
    'e.g. for "check this again at 3 pm". "chat": every run posts into the IM chat named by ' +
    'chat. "subject": one conversation per event subject, reused for later events of the same ' +
    'subject; only with an event trigger, which cannot use "chat".',
} as const;

export const EVENT_TRIGGER_SCHEMA = {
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

export const MODE_SCHEMA = {
  type: "string",
  enum: ["new", "here", "chat"],
  description:
    '"new": every run starts a new conversation with this agent. "here": every run posts the ' +
    "prompt into this conversation (in an IM direct chat: the chat's current conversation), " +
    'e.g. for "check this again at 3 pm". "chat": every run posts into the IM chat named by ' +
    "chat.",
} as const;

export const CHAT_SCHEMA = {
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

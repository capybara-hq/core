import {
  type ConversationsCtx,
  type ConversationTarget,
  defineExtension,
} from "@capybara-hq/plugin-sdk";

/**
 * Test fake of a `conversation-target@1` provider (local agents spec, part 2). It offers one
 * target, `echo`, with no per-device options. `start` and `send` set the conversation `running`,
 * append an `external_message` (assistant, `"echo: <text>"`, message id `<messageId>-echo`) and an
 * `external_turn` `ended`, then set it `idle`; `answer` appends an `external_message`
 * `"answered <optionId>"` (message id `<requestId>-answer`); `stop` and `deleted` only record.
 * Every call is recorded on the probe ({@link fakeTargetCalls}; in-process kernels only).
 */

/** One recorded call: the method and its arguments minus `signal`, `config` and `person`. */
export interface FakeTargetCall {
  method: "targets" | "start" | "send" | "answer" | "stop" | "deleted";
  args: Record<string, unknown>;
}

interface FakeTargetProbe {
  calls: FakeTargetCall[];
}

function probe(): FakeTargetProbe {
  const g = globalThis as { __fakeConversationTarget?: FakeTargetProbe };
  g.__fakeConversationTarget ??= { calls: [] };
  return g.__fakeConversationTarget;
}

/** Every call the target received, in order. */
export function fakeTargetCalls(): FakeTargetCall[] {
  return probe().calls;
}

function record(method: FakeTargetCall["method"], a: object): void {
  const { signal: _s, config: _c, person: _p, ...args } = a as Record<string, unknown>;
  probe().calls.push({ method, args });
}

function target(conversations: ConversationsCtx): ConversationTarget {
  const echo = async (a: {
    orgId: string;
    conversationId: string;
    text: string;
    messageId: string;
  }) => {
    const { orgId, conversationId } = a;
    await conversations.setExternalState({ orgId, conversationId, state: "running" });
    await conversations.appendExternal({
      orgId,
      conversationId,
      events: [
        {
          type: "external_message",
          payload: { messageId: `${a.messageId}-echo`, role: "assistant", text: `echo: ${a.text}` },
        },
        { type: "external_turn", payload: { state: "ended" } },
      ],
    });
    await conversations.setExternalState({ orgId, conversationId, state: "idle" });
  };
  return {
    async targets(a) {
      record("targets", a);
      return [
        {
          key: "echo",
          label: { zh: "回声", en: "Echo" },
          devices: [],
        },
      ];
    },
    async start(a) {
      record("start", a);
      await echo(a);
    },
    async send(a) {
      record("send", a);
      await echo(a);
    },
    async answer(a) {
      record("answer", a);
      await conversations.appendExternal({
        orgId: a.orgId,
        conversationId: a.conversationId,
        events: [
          {
            type: "external_message",
            payload: {
              messageId: `${a.requestId}-answer`,
              role: "assistant",
              text: `answered ${a.optionId}`,
            },
          },
        ],
      });
    },
    async stop(a) {
      record("stop", a);
    },
    async deleted(a) {
      record("deleted", a);
    },
  };
}

export default defineExtension({
  name: "fake-conversation-target",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: ["conversation-target@1"],
  permissions: {},
  setup(ctx) {
    ctx.provide("conversation-target@1", target(ctx.conversations));
  },
});

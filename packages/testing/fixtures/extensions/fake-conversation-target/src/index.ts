import {
  type ConversationsCtx,
  type ConversationTarget,
  defineExtension,
  type TargetDeviceOptions,
} from "@capybara-hq/plugin-sdk";

/**
 * Test fake of a `conversation-target@1` provider (local agents spec, part 2). It offers one
 * target, `echo`, on the devices a test sets ({@link setFakeTargetDevices}; none by default). `start` and `send` set the conversation `running`,
 * append an `external_message` (assistant, `"echo: <text>"`, message id `<messageId>-echo`) and an
 * `external_turn` `ended`, then set it `idle`; `answer` appends an `external_message`
 * `"answered <optionId>"` (message id `<requestId>-answer`); `stop` and `deleted` only record.
 * Every call is recorded on the probe ({@link fakeTargetCalls}; in-process kernels only);
 * {@link setFakeTargetOnCall} sees each call's full arguments, {@link setFakeTargetFail} makes
 * methods throw, {@link fakeTargetConversations} hands out its `ctx.conversations`.
 */

/** One recorded call: the method and its arguments minus `signal`, `config` and `person`. */
export interface FakeTargetCall {
  method: "targets" | "start" | "send" | "answer" | "stop" | "deleted";
  args: Record<string, unknown>;
}

interface FakeTargetProbe {
  calls: FakeTargetCall[];
  /** Called at the start of every call with its full arguments (`person` included). */
  onCall?: ((method: FakeTargetCall["method"], args: Record<string, unknown>) => void) | undefined;
  /** When set, the named methods throw this message instead of answering. */
  fail?: Partial<Record<FakeTargetCall["method"], string>> | undefined;
  /** When set, the named methods wait for this promise (after recording the call). */
  hold?: Partial<Record<FakeTargetCall["method"], Promise<void>>> | undefined;
  /** The devices `targets()` lists for `echo` (default none). */
  devices?: TargetDeviceOptions[] | undefined;
  /** The extension's `ctx.conversations` (set at setup), for tests that mirror by hand. */
  conversations?: ConversationsCtx;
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

/**
 * Sets the hook called at the start of every call with its full arguments (the kernel's person
 * handle included), or clears it.
 */
export function setFakeTargetOnCall(fn: FakeTargetProbe["onCall"]): void {
  probe().onCall = fn;
}

/** Makes `method` wait for `until` after recording its call (`undefined`: answer at once). */
export function setFakeTargetHold(
  method: FakeTargetCall["method"],
  until: Promise<void> | undefined,
): void {
  const p = probe();
  p.hold = { ...p.hold, [method]: until };
}

/** Sets the devices `targets()` lists for `echo` (`undefined`: none). */
export function setFakeTargetDevices(devices: TargetDeviceOptions[] | undefined): void {
  probe().devices = devices;
}

/** Makes the named methods throw `message` (after recording the call), or clears that. */
export function setFakeTargetFail(fail: FakeTargetProbe["fail"]): void {
  probe().fail = fail;
}

/** The extension's own `ctx.conversations` (after its setup), to append or stream by hand. */
export function fakeTargetConversations(): ConversationsCtx {
  const c = probe().conversations;
  if (!c) throw new Error("fake-conversation-target is not set up");
  return c;
}

function record(method: FakeTargetCall["method"], a: object): void {
  const p = probe();
  p.onCall?.(method, a as Record<string, unknown>);
  const { signal: _s, config: _c, person: _p, ...args } = a as Record<string, unknown>;
  p.calls.push({ method, args });
  const failure = p.fail?.[method];
  if (failure !== undefined) throw new Error(failure);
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
          devices: probe().devices ?? [],
        },
      ];
    },
    async start(a) {
      record("start", a);
      await probe().hold?.start;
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
  provides: [
    {
      value: "conversation-target@1",
      purpose: {
        en: "Simulate an external conversation target and its device-bound callbacks.",
        zh: "模拟外部会话目标及其绑定到设备的回调。",
      },
    },
  ],
  permissions: {},
  setup(ctx) {
    probe().conversations = ctx.conversations;
    ctx.provide("conversation-target@1", target(ctx.conversations));
  },
});

import { EXTERNAL_EVENT_LIMITS } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import {
  type ConversationEvent,
  type ConversationEventBody,
  ConversationEventSchema,
  type EventPayload,
} from "../../src/conversations/events.js";
import { selectLocalTitleInput } from "../../src/conversations/external/title-input.js";

const binding = { treeId: "tree", turnId: "first-input" };
const success = { ...binding, messageIds: ["reply"] };
const start = (
  fields: Partial<EventPayload<"external_user_message">> = {},
): ConversationEventBody => ({
  type: "external_user_message",
  payload: {
    clientMessageId: "private-client-id",
    messageId: binding.turnId,
    text: "prompt",
    interrupt: false,
    deliverySeq: 1,
    localAuthority: { modeId: "private-mode" },
    ...fields,
  },
});
const reply = (messageId = "reply", text = "response"): ConversationEventBody => ({
  type: "external_message",
  payload: { role: "assistant", messageId, text },
});
const end = (fields: Partial<EventPayload<"external_turn">> = {}): ConversationEventBody => ({
  type: "external_turn",
  payload: { ...binding, state: "ended", ...fields },
});
const activity: ConversationEventBody = {
  type: "external_activity",
  payload: {
    activityId: "tool",
    title: "private-command",
    detail: "private-output",
    status: "done",
  },
};
const request: ConversationEventBody = {
  type: "external_request",
  payload: {
    ...binding,
    requestId: "permission",
    title: "private-permission",
    detail: "private-directory",
    options: [
      {
        id: "private-option",
        answer: { decision: "allow" },
        label: { zh: "private-zh", en: "private-en" },
      },
    ],
  },
};
const answer: ConversationEventBody = {
  type: "external_request_answered",
  payload: { requestId: "permission", optionId: "private-option", byAccountId: "private-person" },
};
const history = (...events: ConversationEventBody[]): ConversationEvent[] =>
  events.map((body, index) => ({
    ...ConversationEventSchema.parse(body),
    conversationId: "conversation",
    seq: index + 1,
    runId: null,
    createdAt: new Date(0),
  }));

it("only extracts the first exchange from committed events including a same-batch reply and terminal", () => {
  const log = history(
    start(),
    {
      type: "external_notice",
      payload: { noticeId: "private-version", code: "version_unverified" },
    },
    request,
    answer,
    activity,
    reply(),
    reply("reply-1", "private-later-reply"),
    end({ contextWindow: { used: 123, total: 456 } }),
  );
  expect(selectLocalTitleInput(log, success)).toStrictEqual({
    prompt: "prompt",
    reply: "response",
  });
  expect(selectLocalTitleInput(log, { ...binding, messageIds: ["reply-1"] })).toBeUndefined();
});

it("requires independent success evidence even with usage and an ended event", () => {
  const log = history(start(), reply(), end({ contextWindow: { used: 123, total: 456 } }));
  expect(selectLocalTitleInput(log)).toBeUndefined();
  expect(
    selectLocalTitleInput(log, { ...success, turnId: "same-tree-other-input" }),
  ).toBeUndefined();
  expect(selectLocalTitleInput(log, { ...success, treeId: "another-tree" })).toBeUndefined();
  expect(selectLocalTitleInput(history(start(), reply()), success)).toBeUndefined();
});

it("uses explicit fragment order, preserves leading whitespace and never infers a suffix", () => {
  const proof = { ...binding, messageIds: ["reply", "beta-9", "final"] };
  const log = history(
    start(),
    reply("reply", " "),
    reply("beta-9", "Hello"),
    reply("final", "!"),
    end(),
  );
  expect(selectLocalTitleInput(log, proof)).toStrictEqual({ prompt: "prompt", reply: " Hello!" });
  for (const messageIds of [
    ["beta-9", "final"],
    ["reply", "final", "beta-9"],
    ["reply", "missing"],
    ["reply", "reply"],
    [],
  ]) {
    expect(selectLocalTitleInput(log, { ...binding, messageIds })).toBeUndefined();
  }
  expect(
    selectLocalTitleInput(
      history(start(), reply(), activity, reply("beta-9"), reply("final"), end()),
      proof,
    ),
  ).toBeUndefined();
});

it("checks every fragment even past the excerpt and rejects duplicate or missing rows", () => {
  const first = reply("reply", "x".repeat(300));
  const proof = { ...binding, messageIds: ["reply", "tail"] };
  expect(selectLocalTitleInput(history(start(), first, end()), proof)).toBeUndefined();
  expect(
    selectLocalTitleInput(history(start(), first, reply("tail"), reply(), end()), proof),
  ).toBeUndefined();
  expect(selectLocalTitleInput(history(start(), first, reply("tail"), end()), proof)?.reply).toBe(
    "x".repeat(256),
  );
});

it("accepts at most a batch of distinct legal fragment ids", () => {
  for (const count of [EXTERNAL_EVENT_LIMITS.events, EXTERNAL_EVENT_LIMITS.events + 1]) {
    const messageIds = Array.from({ length: count }, (_, i) => `part-${i}`);
    const log = history(start(), ...messageIds.map((id) => reply(id, "a")), end());
    expect(selectLocalTitleInput(log, { ...binding, messageIds })?.reply).toBe(
      count === EXTERNAL_EVENT_LIMITS.events ? "a".repeat(count) : undefined,
    );
  }
  for (const messageId of ["", "bad.id", "x".repeat(129)]) {
    const log = history(start(), reply(), end());
    if (!log[1]) throw new Error("Missing reply fixture");
    log[1] = { ...log[1], ...reply(messageId) };
    expect(selectLocalTitleInput(log, { ...binding, messageIds: [messageId] })).toBeUndefined();
  }
});

it("bounds each visible excerpt at 256 code points including astral characters across fragments", () => {
  const prompt = "💬".repeat(256);
  const part = "x".repeat(255);
  const log = history(
    start({ text: `${prompt}private-prompt-tail` }),
    reply("reply", part),
    reply("tail", "🚀private-response-tail"),
    end(),
  );
  expect(selectLocalTitleInput(log, { ...binding, messageIds: ["reply", "tail"] })).toStrictEqual({
    prompt,
    reply: `${part}🚀`,
  });
});

it("never searches beyond a blank prefix or borrows a later reply", () => {
  for (const text of ["", " \n", `${" ".repeat(256)}private-tail`]) {
    expect(
      selectLocalTitleInput(history(start({ text }), reply(), end()), success),
    ).toBeUndefined();
    expect(
      selectLocalTitleInput(history(start(), reply("reply", text), reply("later"), end()), success),
    ).toBeUndefined();
  }
});

it("refuses gaps, reordering, duplicates, run events and cross-conversation rows", () => {
  const log = history(start(), reply(), end());
  const [first, middle, last] = log;
  if (!first || !middle || !last) throw new Error("Incomplete log fixture");
  for (const patch of [
    { seq: 0 },
    { seq: 1 },
    { seq: 3 },
    { conversationId: "another" },
    { runId: "private-run" },
  ]) {
    expect(selectLocalTitleInput([first, { ...middle, ...patch }, last], success)).toBeUndefined();
  }
  expect(
    selectLocalTitleInput(
      log.map((e) => ({ ...e, seq: e.seq + 1 })),
      success,
    ),
  ).toBeUndefined();
  expect(selectLocalTitleInput([first, last, middle], success)).toBeUndefined();
  expect(selectLocalTitleInput(log.slice(1), success)).toBeUndefined();
});

it("binds the original local input by id and delivery order regardless of equal text", () => {
  for (const first of [
    start({ messageId: "different-input" }),
    start({ deliverySeq: 2 }),
    start({ interrupt: true }),
    start({ localAuthority: undefined }),
    start({ localAuthority: { bindingId: "resumed", revision: 2 } }),
  ])
    expect(selectLocalTitleInput(history(first, reply(), end()), success)).toBeUndefined();
});

it("rejects repeated starts, steers, queued input, interruption and recovery on either side of a reply", () => {
  for (const extra of [
    start(),
    start({ deliverySeq: 2, messageId: "steer" }),
    start({ deliverySeq: 2, messageId: "stop", interrupt: true }),
    end(),
    end({ state: "failed", code: "resume_failed", diagnostic: "private-resume" }),
    { type: "external_notice", payload: { noticeId: "loss", code: "output_limit" } },
    {
      type: "external_activity",
      payload: { activityId: "mirror-paused-123", title: "private-limit", status: "failed" },
    },
  ] satisfies ConversationEventBody[]) {
    expect(selectLocalTitleInput(history(start(), extra, reply(), end()), success)).toBeUndefined();
    expect(selectLocalTitleInput(history(start(), reply(), extra, end()), success)).toBeUndefined();
  }
});

it("rejects unbound, conflicting, failed or stopped terminals", () => {
  for (const terminal of [
    end({ turnId: undefined }),
    end({ treeId: undefined }),
    end({ turnId: "wrong" }),
    end({ treeId: "wrong" }),
    end({ state: "failed", code: "start_failed", diagnostic: "private-failure" }),
    end({ state: "failed", code: "stopped" }),
    end({ error: "private-error" }),
  ])
    expect(selectLocalTitleInput(history(start(), reply(), terminal), success)).toBeUndefined();
});

it("rejects requests from another turn, cancellation and unresolved decisions", () => {
  for (const events of [
    [
      {
        ...request,
        payload: {
          ...request.payload,
          options: [
            {
              id: "private-option",
              answer: { decision: "cancel" },
              label: { en: "cancel", zh: "cancel" },
            },
          ],
        },
      },
      answer,
    ],
    [{ ...request, payload: { ...request.payload, turnId: "another" } }, answer],
    [request, answer, request, answer],
    [request],
    [answer],
    [
      request,
      {
        type: "external_request_closed",
        payload: { requestId: "permission", reason: "cancelled" },
      },
    ],
    [
      request,
      {
        type: "external_request_closed",
        payload: { requestId: "permission", reason: "restarted" },
      },
    ],
  ] satisfies ConversationEventBody[][]) {
    expect(
      selectLocalTitleInput(history(start(), ...events, reply(), end()), success),
    ).toBeUndefined();
  }
});

it.each(["mode_changed", "settings_not_applied"] as const)(
  "rejects conflicting completion evidence after the ACP failure notice %s",
  (code) => {
    const notice: ConversationEventBody = {
      type: "external_notice",
      payload: { noticeId: "private-failure", code },
    };
    expect(
      selectLocalTitleInput(history(start(), notice, reply(), end()), success),
    ).toBeUndefined();
    expect(
      selectLocalTitleInput(history(start(), reply(), notice, end()), success),
    ).toBeUndefined();
  },
);

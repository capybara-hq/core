import { describe, expect, it } from "vitest";
import {
  CONVERSATION_TARGET_EXTENSION_POINT,
  EXTERNAL_EVENT_LIMITS,
  type ExternalEvent,
  parseExternalEvents,
} from "../src/index.js";

const message: ExternalEvent = {
  type: "external_message",
  payload: { messageId: "m1", role: "assistant", text: "hi" },
};
const activity: ExternalEvent = {
  type: "external_activity",
  payload: { activityId: "a1", title: "Edit file", detail: "x.ts", status: "running" },
};
const request: ExternalEvent = {
  type: "external_request",
  payload: {
    requestId: "r1",
    title: "Allow?",
    options: [{ id: "yes", label: { zh: "是", en: "Yes" } }],
  },
};
const turn: ExternalEvent = { type: "external_turn", payload: { state: "ended" } };

describe("parseExternalEvents", () => {
  it("accepts each kind", () => {
    expect(parseExternalEvents([message, activity, request, turn])).toEqual([
      message,
      activity,
      request,
      turn,
    ]);
    expect(
      parseExternalEvents([{ type: "external_turn", payload: { state: "failed", error: "x" } }]),
    ).toHaveLength(1);
  });

  it("names the field it refuses", () => {
    expect(() => parseExternalEvents("x")).toThrow(/events/);
    expect(() => parseExternalEvents([{ type: "nope", payload: {} }])).toThrow(/events\[0\]\.type/);
    expect(() =>
      parseExternalEvents([
        { type: "external_message", payload: { messageId: "m", role: "user", text: "" } },
      ]),
    ).toThrow(/role/);
    expect(() =>
      parseExternalEvents([
        { type: "external_activity", payload: { ...activity.payload, status: "weird" } },
      ]),
    ).toThrow(/status/);
  });

  it("refuses an option label that is not a { zh, en } localized name", () => {
    const request = (label: unknown) => [
      {
        type: "external_request",
        payload: { requestId: "r", title: "Allow?", options: [{ id: "yes", label }] },
      },
    ];
    expect(() => parseExternalEvents(request({ en: "Yes" }))).toThrow(/options\[0\]\.label/);
    expect(() => parseExternalEvents(request("Yes"))).toThrow(/options\[0\]\.label/);
    expect(parseExternalEvents(request({ zh: "是", en: "Yes" }))).toHaveLength(1);
  });

  it("refuses an over-long title", () => {
    const long = "x".repeat(EXTERNAL_EVENT_LIMITS.titleChars + 1);
    expect(() =>
      parseExternalEvents([{ ...activity, payload: { ...activity.payload, title: long } }]),
    ).toThrow(/title/);
  });

  it("refuses an over-long text or detail", () => {
    const big = "x".repeat(EXTERNAL_EVENT_LIMITS.textBytes + 1);
    expect(() =>
      parseExternalEvents([{ ...message, payload: { ...message.payload, text: big } }]),
    ).toThrow(/text/);
    expect(() =>
      parseExternalEvents([{ ...activity, payload: { ...activity.payload, detail: big } }]),
    ).toThrow(/detail/);
  });

  it("refuses more than 50 events", () => {
    expect(parseExternalEvents(Array.from({ length: 50 }, () => turn))).toHaveLength(50);
    expect(() => parseExternalEvents(Array.from({ length: 51 }, () => turn))).toThrow(/events/);
  });
});

describe("conversation-target@1", () => {
  it("has a ref constant", () => {
    expect(CONVERSATION_TARGET_EXTENSION_POINT).toBe("conversation-target@1");
  });
});

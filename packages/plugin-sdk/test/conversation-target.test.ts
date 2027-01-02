import { createHash } from "node:crypto";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  assertLocalAgentSpecs,
  CONVERSATION_TARGET_EXTENSION_POINT,
  type ConversationTarget,
  type ConversationTargetCall,
  type ConversationTargetResult,
  canonicalLocalAgentMode,
  EXTERNAL_EVENT_LIMITS,
  EXTERNAL_REVIEW_KNOWN_MISSING,
  type ExternalEvent,
  type ExternalReviewFailure,
  externalReviewDigest,
  externalReviewTextBytes,
  type LocalCommandCatalogObservation,
  type LocalGoalObservation,
  type LocalTargetReadCall,
  localAgentModeDigest,
  localAgentModePolicy,
  localAgentSpecs,
  parseConversationTargetResult,
  parseExternalEvents,
  parseExternalReview,
  parsePendingAnswer,
  parseTargetLaunch,
} from "../src/index.js";
import { selectLocalAgentMode } from "../src/local-agent-mode.js";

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
    treeId: "tree",
    turnId: "message",
    requestId: "r1",
    title: "Allow?",
    options: [{ id: "yes", label: { zh: "是", en: "Yes" } }],
  },
};
const turn: ExternalEvent = { type: "external_turn", payload: { state: "ended" } };

describe("external turn context window", () => {
  const ids = { treeId: "tree", turnId: "turn" };
  const ended = { state: "ended", ...ids } as const;
  const pair = { used: 310, total: 9500 };
  const parse = (payload: unknown) =>
    parseExternalEvents([{ type: "external_turn", payload }])[0]?.payload;

  it("restricts the typed reading to successful turns with both IDs", () => {
    type Payload = Extract<ExternalEvent, { type: "external_turn" }>["payload"];
    type Reading = { contextWindow: typeof pair };
    expectTypeOf<typeof ended & Reading>().toExtend<Payload>();
    expectTypeOf<{ state: "ended"; treeId: string } & Reading>().not.toExtend<Payload>();
    expectTypeOf<{ state: "ended"; turnId: string } & Reading>().not.toExtend<Payload>();
    expectTypeOf<
      typeof ids & { state: "failed"; code: "stopped" } & Reading
    >().not.toExtend<Payload>();
  });

  it("keeps only the two token counts, including zero and overage", () => {
    for (const used of [0, 310, 9501, Number.MAX_SAFE_INTEGER]) {
      const contextWindow = { ...pair, used };
      const event: ExternalEvent = { type: "external_turn", payload: { ...ended, contextWindow } };
      expect(
        parse({ ...ended, contextWindow: { ...contextWindow, extra: { unknown: true } } }),
      ).toStrictEqual(event.payload);
    }
  });

  it("drops malformed metadata without losing the terminal", () => {
    const invalid = [
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      NaN,
      Infinity,
      "1",
      true,
      null,
      { value: 1 },
    ];
    for (const contextWindow of [
      undefined,
      null,
      [],
      Object.assign([], pair),
      1,
      "1",
      { used: 1 },
      { total: 1 },
      { ...pair, total: 0 },
      Object.create(pair),
      {
        ...pair,
        get used() {
          throw new Error("getter");
        },
      },
      ...invalid.flatMap((value) => [
        { ...pair, used: value },
        { ...pair, total: value },
      ]),
    ]) {
      expect(parse({ ...ended, contextWindow })).toStrictEqual(ended);
    }
    expect(
      parse({
        ...ended,
        get contextWindow() {
          throw new Error("getter");
        },
      }),
    ).toStrictEqual(ended);
    expect(parse(ended)).toStrictEqual(ended);
  });

  it("requires a successful bound turn and preserves existing validation", () => {
    for (const payload of [
      turn.payload,
      { state: "ended", treeId: "tree" },
      { state: "ended", turnId: "turn" },
      { ...ids, state: "failed", code: "stopped" },
    ]) {
      expect(parse({ ...payload, contextWindow: pair })).toStrictEqual(payload);
    }
    for (const extra of [{ treeId: "" }, { turnId: "" }, { admission: {} }, { code: "stopped" }]) {
      expect(() => parse({ ...ended, ...extra, contextWindow: pair })).toThrow(TypeError);
    }
  });
});

describe("parseExternalEvents", () => {
  it("accepts closed notice and failure codes and rejects mixed turn formats", () => {
    const notices = [
      "version_unverified",
      "version_unknown",
      "version_newer",
      "no_usable_options",
      "approval_in_full_access",
      "mode_changed",
      "settings_not_applied",
      "output_limit",
      "binary_changed",
    ].map((code, i) => ({ type: "external_notice", payload: { code, noticeId: `n${i}` } }));
    const turns = [
      "mode_rejected",
      "invalid_config",
      "not_logged_in",
      "subscription_required",
      "network",
      "quota",
      "rate_limit",
      "policy",
      "host_consent_missing",
      "resume_failed",
      "invalid_cwd",
      "other",
      "not_installed",
      "outdated",
      "identity_mismatch",
      "process_exited",
      "stopped",
      "target_unavailable",
      "start_failed",
    ].map((code) => ({
      type: "external_turn",
      payload: { state: "failed", code, diagnostic: "vendor detail" },
    }));
    expect(parseExternalEvents([...notices, ...turns])).toEqual([...notices, ...turns]);
    for (const data of [
      { code: "unexpected" },
      { code: 42 },
      { code: "network", error: "old" },
      { code: "network", diagnostic: 7 },
      { diagnostic: "no code" },
      { state: "ended", code: "other" },
      { state: "ended", error: "legacy" },
      { state: "ended", diagnostic: "orphan" },
    ]) {
      expect(() =>
        parseExternalEvents([{ type: "external_turn", payload: { state: "failed", ...data } }]),
      ).toThrow();
    }
  });
  it("redacts diagnostics and drops only oversized detail, never the failure", () => {
    const payload = { state: "failed", code: "network", treeId: "t1", turnId: "m1" };
    const parse = (diagnostic: string) =>
      parseExternalEvents([{ type: "external_turn", payload: { ...payload, diagnostic } }])[0]
        ?.payload;
    const exact = `${"界".repeat(341)}!`;
    expect(parse(exact)).toEqual({ ...payload, diagnostic: exact });
    expect(parse(`${exact}a`)).toEqual(payload);
    expect(parse(`${"x".repeat(1018)} sk-a`)).toEqual(payload);
    for (const sample of [
      "Bearer opaque-example",
      "sk-live-example",
      "ghp_test-example",
      "https://person:example@vendor.invalid",
      "?access_token=example",
      "api_key: example",
      '"password":"example"',
      "Authorization: Basic example",
      "Authorization: Digest username=example",
      "Cookie: first=opaque; second=example",
      String.raw`"password":"a\"example"`,
    ]) {
      const result = parse(`Vendor error: ${sample}\u202e`);
      expect(result).toMatchObject({
        code: "network",
        diagnostic: expect.stringContaining("[REDACTED]"),
      });
      expect(JSON.stringify(result)).not.toContain("example");
      expect(JSON.stringify(result)).not.toContain("\u202e");
    }
  });
  it("accepts approval_unavailable without parameters and rejects an unknown notice in a batch", () => {
    const payload = { noticeId: "unavailable", code: "approval_unavailable" };
    const notice = { type: "external_notice", payload };
    expect(parseExternalEvents([message, notice, turn])).toStrictEqual([message, notice, turn]);
    for (const extra of [
      { code: "future_notice" },
      { tool: "bash" },
      { params: {} },
      { text: "private" },
    ])
      expect(() =>
        parseExternalEvents([message, { ...notice, payload: { ...payload, ...extra } }, turn]),
      ).toThrow(TypeError);
  });
  it("rejects the unused agent_stopped notice", () => {
    expect(() =>
      parseExternalEvents([
        { type: "external_notice", payload: { noticeId: "n", code: "agent_stopped" } },
      ]),
    ).toThrow();
  });
  it("accepts only known external notices without text or parameters", () => {
    const payload = { noticeId: "n1", code: "mode_change_required" };
    const event = { type: "external_notice", payload };
    expect(parseExternalEvents([event])).toEqual([event]);
    for (const fields of [{ noticeId: "" }, { code: "other" }, { text: "hello" }, { params: {} }]) {
      expect(() =>
        parseExternalEvents([{ ...event, payload: { ...payload, ...fields } }]),
      ).toThrow();
    }
  });
  it("preserves bounded terminal tree and admitted message IDs, including queued failures", () => {
    const events = ["ended", "failed"].map((state, i) => ({
      type: "external_turn",
      payload: {
        state,
        treeId: "tree",
        turnId: `message-${i}`,
        ...(state === "failed" && { code: "stopped" }),
      },
    }));
    expect(parseExternalEvents(events)).toEqual(events);
    for (const key of ["treeId", "turnId"])
      expect(() =>
        parseExternalEvents([{ type: "external_turn", payload: { state: "ended", [key]: "" } }]),
      ).toThrow();
  });
  it("accepts each kind", () => {
    expect(parseExternalEvents([message, activity, request, turn])).toEqual([
      message,
      activity,
      request,
      turn,
    ]);
  });
  it("refuses failed writes without a code, including legacy error-only events", () => {
    for (const payload of [{ state: "failed" }, { state: "failed", error: "legacy" }]) {
      expect(() => parseExternalEvents([{ type: "external_turn", payload }])).toThrow(TypeError);
    }
  });

  it("accepts a closed request with a known reason and drops unknown keys", () => {
    const closed: ExternalEvent = {
      type: "external_request_closed",
      payload: { requestId: "r1", reason: "cancelled" },
    };
    expect(parseExternalEvents([{ ...closed, payload: { ...closed.payload, note: "x" } }])).toEqual(
      [closed],
    );
    for (const reason of ["expired", "superseded", "restarted", "stopped", "turn_ended"])
      expect(
        parseExternalEvents([
          { type: "external_request_closed", payload: { requestId: "r", reason } },
        ]),
      ).toHaveLength(1);
    expect(() =>
      parseExternalEvents([
        { type: "external_request_closed", payload: { requestId: "r", reason: "answered" } },
      ]),
    ).toThrow(/reason/);
    expect(() =>
      parseExternalEvents([
        { type: "external_request_closed", payload: { requestId: "a:b", reason: "expired" } },
      ]),
    ).toThrow(/requestId/);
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

  it("leaves requests without a purpose unclassified even when the title suggests approval", () => {
    expect(parseExternalEvents([request])).toStrictEqual([request]);
  });

  it.each(["question", "approval"] as const)("preserves %s and the offered answers", (purpose) => {
    const event: ExternalEvent = {
      ...request,
      payload: {
        ...request.payload,
        purpose,
        options: [
          { id: "yes", label: { zh: "是", en: "Yes" }, answer: { decision: "choice" } },
          { id: "no", label: { zh: "否", en: "No" }, answer: { decision: "deny" } },
        ],
      },
    };
    expect(parseExternalEvents([event])).toStrictEqual([event]);
    expect(() =>
      parseExternalEvents([{ ...event, payload: { ...event.payload, approval: true } }]),
    ).toThrow(/cannot supply approval/);
  });

  it.each(["unknown", "", "Approval", null, undefined, 1, true, {}])(
    "rejects a supplied invalid request purpose %j",
    (purpose) => {
      const event = { ...request, payload: { ...request.payload, purpose } };
      expect(() => parseExternalEvents([event])).toThrow(/events\[0\]\.payload\.purpose/);
    },
  );

  it("refuses an option label that is not a { zh, en } localized name", () => {
    const request = (label: unknown) => [
      {
        type: "external_request",
        payload: {
          treeId: "tree",
          turnId: "message",
          requestId: "r",
          title: "Allow?",
          options: [{ id: "yes", label }],
        },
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

  it("drops unknown keys and returns new objects", () => {
    const raw = [
      {
        type: "external_message",
        extra: 1,
        payload: { ...message.payload, blob: "x".repeat(1000) },
      },
      {
        type: "external_request",
        payload: {
          ...request.payload,
          options: [{ id: "yes", label: { zh: "是", en: "Yes", fr: "Oui" }, icon: "x" }],
          more: true,
        },
      },
    ];
    const out = parseExternalEvents(raw);
    expect(out).toEqual([message, request]);
    expect(out[0]).not.toBe(raw[0]);
  });

  it("bounds ids at 128 characters and option ids at 64, both [A-Za-z0-9_-]", () => {
    const msg = (messageId: string) => [{ ...message, payload: { ...message.payload, messageId } }];
    expect(parseExternalEvents(msg("m".repeat(EXTERNAL_EVENT_LIMITS.idChars)))).toHaveLength(1);
    expect(() => parseExternalEvents(msg("m".repeat(EXTERNAL_EVENT_LIMITS.idChars + 1)))).toThrow(
      /events\[0\]\.payload\.messageId must be 1 to 128/,
    );
    expect(() => parseExternalEvents(msg("a:b"))).toThrow(/messageId/);
    const act = (activityId: string) => [
      { ...activity, payload: { ...activity.payload, activityId } },
    ];
    expect(parseExternalEvents(act("a".repeat(128)))).toHaveLength(1);
    expect(() => parseExternalEvents(act("a".repeat(129)))).toThrow(/activityId/);
    const req = (requestId: string, optionId = "yes") => [
      {
        ...request,
        payload: {
          ...request.payload,
          requestId,
          options: [{ id: optionId, label: { zh: "是", en: "Yes" } }],
        },
      },
    ];
    expect(parseExternalEvents(req("r".repeat(128)))).toHaveLength(1);
    expect(() => parseExternalEvents(req("r".repeat(129)))).toThrow(/requestId/);
    expect(
      parseExternalEvents(req("r", "o".repeat(EXTERNAL_EVENT_LIMITS.optionIdChars))),
    ).toHaveLength(1);
    expect(() => parseExternalEvents(req("r", "o".repeat(65)))).toThrow(
      /options\[0\]\.id must be 1 to 64/,
    );
  });

  it.each([0, 1])("rejects cloned arrays with a hole after %i entries", (length) => {
    const events = [message].slice(0, length);
    const options = request.payload.options.slice(0, length);
    events.length++;
    options.length++;
    expect(() => parseExternalEvents(structuredClone(events))).toThrow(/events\[/);
    const batch = [{ ...request, payload: { ...request.payload, options } }];
    expect(() => parseExternalEvents(structuredClone(batch))).toThrow(/options\[/);
  });

  it("refuses indexed accessors without invoking them", () => {
    const getter = () => {
      throw new Error("getter ran");
    };
    const values = Object.defineProperty([], 0, { get: getter });
    expect(() => parseExternalEvents(values)).toThrow(TypeError);
    const batch = [{ ...request, payload: { ...request.payload, options: values } }];
    expect(() => parseExternalEvents(batch)).toThrow(TypeError);
  });

  it("does not delegate event or option validation to an input map method", () => {
    const map = () => [];
    const options = Object.assign([...request.payload.options], { map });
    const events = Object.assign([message], { map });
    expect(parseExternalEvents(events)).toEqual([message]);
    expect(parseExternalEvents([{ ...request, payload: { ...request.payload, options } }])).toEqual(
      [request],
    );
  });

  it("bounds a request at 8 options", () => {
    const req = (n: number) => [
      {
        ...request,
        payload: {
          ...request.payload,
          options: Array.from({ length: n }, (_, i) => ({
            id: `o${i}`,
            label: { zh: "x", en: "x" },
          })),
        },
      },
    ];
    expect(parseExternalEvents(req(EXTERNAL_EVENT_LIMITS.options))).toHaveLength(1);
    expect(() => parseExternalEvents(req(EXTERNAL_EVENT_LIMITS.options + 1))).toThrow(
      /options has more than 8 items/,
    );
  });

  /** A message whose JSON is exactly `size` bytes (`text` of `fill`, each worth `per` bytes). */
  const sized = (size: number, i = 0, fill = "x", per = 1): ExternalEvent => {
    const base = {
      type: "external_message" as const,
      payload: { messageId: `m${i}`, role: "assistant" as const, text: "" },
    };
    const room = size - new TextEncoder().encode(JSON.stringify(base)).length;
    const text = fill.repeat(Math.floor(room / per)) + "x".repeat(room % per);
    return { ...base, payload: { ...base.payload, text } };
  };

  it("bounds one event at 128 KiB of JSON", () => {
    // quotes cost two JSON bytes each, so a text within its byte limit can still be too big
    const max = EXTERNAL_EVENT_LIMITS.eventBytes;
    expect(parseExternalEvents([sized(max, 0, '"', 2)])).toHaveLength(1);
    expect(() => parseExternalEvents([sized(max + 1, 0, '"', 2)])).toThrow(
      /events\[0\] is 131073 bytes as JSON, over 131072/,
    );
  });

  it("bounds one call at 1 MiB of JSON", () => {
    // `[` + events joined by `,` + `]`: 17 events, the last one sized to land on the limit
    const max = EXTERNAL_EVENT_LIMITS.callBytes;
    const events = (last: number) => [
      ...Array.from({ length: 16 }, (_, i) => sized(65_000, i)),
      sized(last, 16),
    ];
    const lastAtLimit = max - 2 - 16 - 16 * 65_000;
    expect(JSON.stringify(events(lastAtLimit)).length).toBe(max);
    expect(parseExternalEvents(events(lastAtLimit))).toHaveLength(17);
    expect(() => parseExternalEvents(events(lastAtLimit + 1))).toThrow(/over 1048576 per call/);
  });

  it("refuses more than 50 events", () => {
    expect(parseExternalEvents(Array.from({ length: 50 }, () => turn))).toHaveLength(50);
    expect(() => parseExternalEvents(Array.from({ length: 51 }, () => turn))).toThrow(/events/);
  });
});

describe("terminal tree handoff", () => {
  const tree = { service: "local-agents.agents", placementId: "placement_1", treeId: "tree-2" };
  const ended: ExternalEvent = { type: "tree_ended", payload: { ...tree, reason: "exited" } };

  it("keeps terminal notices distinct from ordinary turn endings", () => {
    for (const reason of ["exited", "expired", "interrupted", "failed"]) {
      const event = { type: "tree_ended", payload: { ...tree, reason } };
      expect(parseExternalEvents([turn, event, event])).toEqual([turn, event, event]);
    }
  });

  it("keeps each resume hint on its own terminal receipt in mixed and repeated batches", () => {
    for (const resume of ["attempt", "new_conversation", "unknown"] as const) {
      const event: ExternalEvent = { ...ended, payload: { ...ended.payload, resume } };
      const batch = [turn, event, event, ended];
      expect(parseExternalEvents(batch)).toStrictEqual(batch);
    }
  });

  it("drops malformed hints without losing the receipt or coercing the value", () => {
    const receipt = { ...ended, payload: { ...ended.payload, error: "driver exited" } };
    for (const resume of [
      undefined,
      null,
      false,
      1,
      "",
      "Attempt",
      "attempt ",
      "resume",
      ["attempt"],
      { toString: () => "attempt" },
    ]) {
      const event = { ...receipt, payload: { ...receipt.payload, resume } };
      expect(parseExternalEvents([turn, event])).toStrictEqual([turn, receipt]);
    }
    expect(() =>
      parseExternalEvents([{ ...ended, payload: { ...ended.payload, resume: null, tag: "tag" } }]),
    ).toThrow(/tag/);
  });

  it("refuses partial, malformed or over-specified terminal identities", () => {
    for (const bad of [
      { service: "agents" },
      { placementId: undefined },
      { placementId: "a".repeat(129) },
      { treeId: "" },
      { treeId: "x:y" },
      { treeId: "x".repeat(129) },
      { reason: undefined },
      { reason: "idle" },
      { reason: "ended" },
      { reason: "running" },
      { error: 42 },
      { accountId: "a" },
      { deviceId: "d" },
      { stopped: true },
      { sessionId: "s" },
      { tag: "tag" },
      { initiator: "person" },
    ])
      expect(() =>
        parseExternalEvents([{ ...ended, payload: { ...ended.payload, ...bad } }]),
      ).toThrow(TypeError);
    expect(() => parseExternalEvents([{ ...ended, authority: true }])).toThrow(TypeError);
  });

  it("bounds the raw error by UTF-8 bytes and removes unsafe display characters", () => {
    const parse = (error: string) =>
      parseExternalEvents([{ ...ended, payload: { ...ended.payload, error } }]);
    const boundary = "é".repeat(EXTERNAL_EVENT_LIMITS.treeErrorBytes / 2);
    expect(parse(boundary)[0]?.payload).toEqual({ ...ended.payload, error: boundary });
    expect(() => parse(`${boundary}x`)).toThrow(/error/);
    expect(() => parse("\n".repeat(EXTERNAL_EVENT_LIMITS.treeErrorBytes + 1))).toThrow(/error/);
    expect(parse("  driver\u0000\n\u202erejected\u2028input  ")[0]?.payload).toEqual({
      ...ended.payload,
      error: "driver rejected input",
    });
    expect(parse("\u0000\u2066\r\n")).toEqual([ended]);
  });

  it("accepts only void success or the exact pre-acceptance rejection", () => {
    expectTypeOf<
      ConversationTarget["send"]
    >().returns.resolves.toEqualTypeOf<ConversationTargetResult>();
    expectTypeOf<
      ConversationTarget["answer"]
    >().returns.resolves.toEqualTypeOf<ConversationTargetResult>();
    expectTypeOf<ConversationTarget["start"]>().returns.resolves.toEqualTypeOf<void>();
    expect(parseConversationTargetResult(undefined)).toBeUndefined();
    const raw = { code: "tree_gone" };
    const parsed = parseConversationTargetResult(raw);
    expect(parsed).toEqual(raw);
    expect(parsed).not.toBe(raw);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(parseConversationTargetResult(Object.assign(Object.create(null), raw))).toEqual(raw);
  });

  it("never infers rejection from messages, errors, accessors, inherited or extra fields", () => {
    let touched = false;
    for (const bad of [
      "tree_gone",
      new Error("tree_gone"),
      null,
      false,
      [],
      {},
      { code: "unknown" },
      { code: "tree_gone", accepted: false },
      { code: "tree_gone", error: undefined },
      { code: "tree_gone", [Symbol("more")]: 1 },
      Object.create({ code: "tree_gone" }),
      {
        get code() {
          touched = true;
          return "tree_gone";
        },
      },
    ])
      expect(() => parseConversationTargetResult(bad)).toThrow(TypeError);
    expect(touched).toBe(false);
  });
});

describe("local agent admission policy", () => {
  const modes = [
    [
      "claude",
      "manual",
      "bypassPermissions",
      {
        manual: "ask",
        plan: "read-only",
        acceptEdits: "edits",
        auto: "auto",
        bypassPermissions: "full",
      },
    ],
    [
      "codex",
      "read-only",
      "full-access",
      { "read-only": "read-only", untrusted: "ask", default: "edits", "full-access": "full" },
    ],
    [
      "agy",
      "default",
      "yolo",
      { default: "ask", plan: "read-only", "accept-edits": "edits", auto: "auto", yolo: "full" },
    ],
    ["copilot", "default", "allow-all", { default: "ask", plan: "read-only", "allow-all": "full" }],
    [
      "qwen",
      "default",
      "yolo",
      { default: "ask", plan: "read-only", "auto-edit": "edits", auto: "auto", yolo: "full" },
    ],
    ["kimi", "default", "auto", { default: "ask", plan: "read-only", yolo: "auto", auto: "full" }],
  ] as const;

  it("uses the reviewed tier, defaults and exact mode for both initiators", () => {
    const specs = localAgentSpecs();
    expect(specs).toHaveLength(modes.length);
    assertLocalAgentSpecs(specs);
    for (const [agent, person, full, tiers] of modes) {
      const spec = specs.find((s) => s.kind === agent);
      expect(spec?.modes).toHaveLength(Object.keys(tiers).length);
      expect(localAgentModePolicy(agent, "person").mode).toBe(person);
      expect(localAgentModePolicy(agent, "agent").mode).toBe(full);
      for (const [mode, tier] of Object.entries(tiers)) {
        expect(parseTargetLaunch({ agent, mode })).toEqual({ agent, mode });
        for (const initiator of ["agent", "person"] as const)
          expect(localAgentModePolicy(agent, initiator, mode)).toEqual({
            agent,
            mode,
            tier,
            elevated: tier === "full",
            mayAsk: tier !== "full",
            requiresGrant: initiator === "agent",
            requiresOwnerReview: initiator === "person" && tier === "full",
          });
      }
    }
  });

  it("never substitutes a stronger or cross-tool mode", () => {
    for (const mode of ["yolo", "auto", "autopilot", ""]) {
      for (const who of ["person", "agent"] as const)
        expect(() => localAgentModePolicy("copilot", who, mode)).toThrow(TypeError);
      expect(() => parseTargetLaunch({ agent: "copilot", mode })).toThrow(TypeError);
      expect(() => localAgentModeDigest("copilot", mode)).toThrow(TypeError);
    }
  });

  const ask = {
    id: "default",
    tier: "ask",
    native: { launchArgs: [], sessionMode: "default" },
  } as const;
  const full = {
    id: "auto",
    tier: "full",
    native: { launchArgs: [], sessionMode: "auto" },
  } as const;
  const fixture = {
    kind: "kimi",
    personDefault: "default",
    modes: [ask, { ...full, tier: "auto" }],
  } as const;

  it("requires an explicit agent choice without a full mode", () => {
    expect(assertLocalAgentSpecs([fixture])).toBeUndefined();
    expect(() => selectLocalAgentMode(fixture, "agent")).toThrow(
      "Choose a mode for agent work on this local agent",
    );
    for (const { id } of fixture.modes)
      expect(selectLocalAgentMode(fixture, "agent", id).id).toBe(id);
  });

  it("rejects duplicate native mappings even with different key orders and tiers", () => {
    const native = { sessionMode: "default", launchArgs: [] };
    expect(() =>
      assertLocalAgentSpecs([
        { ...fixture, agentDefault: "auto", modes: [ask, { ...full, native }] },
      ]),
    ).toThrow(/Duplicate native/);
  });

  it("requires explicit Claude, Qwen and Antigravity modes", () => {
    for (const [kind, flag] of [
      ["claude", "--permission-mode"],
      ["qwen", "--approval-mode"],
    ] as const)
      for (const launchArgs of [[flag], [flag, "--other"]])
        expect(() =>
          assertLocalAgentSpecs([
            { ...fixture, kind, modes: [{ ...ask, native: { launchArgs } }] },
          ]),
        ).toThrow(/explicit native/);
    expect(() =>
      assertLocalAgentSpecs([
        { ...fixture, kind: "agy", modes: [{ ...ask, native: { launchArgs: [] } }] },
      ]),
    ).toThrow(/explicit native/);
  });

  it("rejects violations of each mode table invariant", () => {
    for (const broken of [
      { modes: [ask, ask] },
      { modes: [ask, { ...full, id: "bad id" as "auto", tier: "auto" }] },
      { personDefault: "missing" },
      { personDefault: "auto" },
      { modes: [ask, full] },
      { agentDefault: "auto" },
      { modes: [ask, full], agentDefault: "default" },
      { modes: [] },
      ...[
        { launchArgs: [] },
        { launchArgs: ["acp"] },
        { launchArgs: [], settings: {} },
        { launchArgs: [], sessionMode: "" },
      ].map((native) => ({ modes: [{ ...ask, native }] })),
    ] as const)
      expect(() => assertLocalAgentSpecs([{ ...fixture, ...broken }])).toThrow(TypeError);
  });

  it("requires both Codex authority settings even when other settings are present", () => {
    for (const settings of [
      { model: "example" },
      { approvalPolicy: "on-request" },
      { sandbox: "workspace-write" },
      { approvalPolicy: "never", sandbox: " " },
    ]) {
      const modes = [{ ...ask, native: { launchArgs: [], settings } }];
      expect(() => assertLocalAgentSpecs([{ ...fixture, kind: "codex", modes }])).toThrow(
        /explicit native mode/,
      );
    }
  });

  it("separates digests by kind, mode and tier even for identical mappings", () => {
    expect(localAgentModeDigest("agy", "plan")).not.toBe(localAgentModeDigest("kimi", "plan"));
    const native = {
      launchArgs: [],
      settings: { approvalPolicy: "on-request", sandbox: "workspace-write" },
    };
    const digest = (mode: string, tier: "auto" | "edits") =>
      createHash("sha256")
        .update(canonicalLocalAgentMode("codex", mode, tier, native))
        .digest("hex");
    expect(digest("default", "edits")).not.toBe(digest("default", "auto"));
    expect(digest("default", "edits")).not.toBe(digest("untrusted", "edits"));
  });

  it("freezes the reviewed table and hashes the canonical versioned mode", () => {
    function frozen(value: unknown) {
      if (value && typeof value === "object") {
        expect(Object.isFrozen(value)).toBe(true);
        for (const child of Object.values(value)) frozen(child);
      }
    }
    frozen(localAgentSpecs());
    for (const spec of localAgentSpecs())
      for (const { id, tier, native } of spec.modes)
        expect(localAgentModeDigest(spec.kind, id)).toBe(
          createHash("sha256")
            .update(canonicalLocalAgentMode(spec.kind, id, tier, native))
            .digest("hex"),
        );
    const settings = { sandbox: "workspace-write", approvalPolicy: "on-request" };
    const json = canonicalLocalAgentMode("codex", "default", "edits", { settings, launchArgs: [] });
    expect(json).toBe(
      '{"kind":"codex","mode":"default","native":{"launchArgs":[],"settings":{"approvalPolicy":"on-request","sandbox":"workspace-write"}},"tier":"edits","v":1}',
    );
    expect(localAgentModeDigest("codex", "default")).toBe(
      createHash("sha256").update(json).digest("hex"),
    );
    expect(
      canonicalLocalAgentMode("codex", "default", "edits", {
        launchArgs: [],
        settings: { approvalPolicy: "on-request", sandbox: "workspace-write" },
      }),
    ).toBe(json);
    const native = { launchArgs: ["a", "b"], sessionMode: "default", settings };
    const digest = (value: typeof native) =>
      createHash("sha256")
        .update(canonicalLocalAgentMode("codex", "default", "edits", value))
        .digest("hex");
    for (const change of [
      { launchArgs: ["b", "a"] },
      { launchArgs: ["c", "b"] },
      { launchArgs: ["a", "c"] },
      { sessionMode: "plan" },
      { settings: { ...settings, sandbox: "read-only" } },
    ])
      expect(digest({ ...native, ...change })).not.toBe(digest(native));
  });

  it("rejects unknown pairs and caller-supplied authority", () => {
    for (const [agent, mode] of [
      ["claude", "yolo"],
      ["codex", "auto"],
      ["agy", "acceptEdits"],
      ["constructor", "auto"],
      ["codex", ""],
    ] as const)
      expect(() => localAgentModePolicy(agent, "person", mode)).toThrow(TypeError);
    expect(() => localAgentModePolicy("codex", "peer" as "agent")).toThrow(TypeError);
    expect(() =>
      parseTargetLaunch({ agent: "claude", mode: "manual", initiator: "person" }),
    ).toThrow(TypeError);
    expect(() => parsePendingAnswer({ decision: "allow", initiator: "person" })).toThrow(TypeError);
  });

  it("retains exact pending choices and requires immutable tree and turn identifiers", () => {
    const option = { id: "opt", label: { zh: "x", en: "x" }, answer: { decision: "deny" } };
    const payload = { ...request.payload, options: [option] };
    const event = { ...request, payload };
    expect(parseExternalEvents([event])).toEqual([event]);
    for (const bad of [
      { treeId: undefined },
      { turnId: undefined },
      { turnId: "" },
      { treeId: "a/b" },
      { initiator: "person" },
      { admission: {} },
      { options: [option, option] },
      { options: [{ ...option, answer: { decision: "unknown" } }] },
      { options: [{ ...option, signing: { text: "approve", scope: {} } }] },
      { options: [{ ...option, initiator: "person" }] },
      { options: [{ ...option, launch: { agent: "agy", mode: "yolo" } }] },
    ])
      expect(() => parseExternalEvents([{ ...event, payload: { ...payload, ...bad } }])).toThrow(
        TypeError,
      );
  });
});

describe("conversation-target@1", () => {
  it("keeps local reads optional and bound to a person, conversation and device", () => {
    type Legacy = Pick<
      ConversationTarget,
      "targets" | "start" | "send" | "answer" | "stop" | "deleted"
    >;
    expectTypeOf<Legacy>().toExtend<ConversationTarget>();
    expectTypeOf<LocalTargetReadCall>().toExtend<ConversationTargetCall>();
    expectTypeOf<LocalTargetReadCall["deviceId"]>().toEqualTypeOf<string>();
    expectTypeOf<LocalTargetReadCall["conversationId"]>().toEqualTypeOf<string>();
    expectTypeOf<Parameters<ConversationTarget["stop"]>[0]>().not.toExtend<LocalTargetReadCall>();
    expectTypeOf<ConversationTarget["readLocalCommands"]>().toEqualTypeOf<
      | ((a: LocalTargetReadCall<"readLocalCommands">) => Promise<LocalCommandCatalogObservation>)
      | undefined
    >();
    expectTypeOf<ConversationTarget["readLocalGoal"]>().toEqualTypeOf<
      ((a: LocalTargetReadCall<"readLocalGoal">) => Promise<LocalGoalObservation>) | undefined
    >();
  });

  it("pairs each read with required evidence even when the method is not yet narrowed", () => {
    type Commands = LocalTargetReadCall<"readLocalCommands">;
    type Goal = LocalTargetReadCall<"readLocalGoal">;
    expectTypeOf<Omit<Commands, "observation">>().not.toExtend<LocalTargetReadCall>();
    expectTypeOf<Omit<Goal, "observation">>().not.toExtend<LocalTargetReadCall>();
    expectTypeOf<
      Omit<Commands, "observation"> & { observation: { state: "absent" } }
    >().not.toExtend<LocalTargetReadCall>();
    expectTypeOf<
      Omit<Goal, "observation"> & {
        observation: { state: "reported"; source: "codex"; controls: ["goal.read"] };
      }
    >().not.toExtend<LocalTargetReadCall>();
    expectTypeOf<Commands>().not.toExtend<Goal>();
    expectTypeOf<Goal>().not.toExtend<Commands>();
  });

  it("allows independent registration and returning the original evidence unchanged", () => {
    const provider = {
      localReadInputV1: { readLocalCommands: true },
      async readLocalCommands(call) {
        return call.observation;
      },
      async readLocalGoal(call) {
        return call.observation;
      },
    } satisfies Partial<ConversationTarget>;
    expect(provider.localReadInputV1).toEqual({ readLocalCommands: true });
    expectTypeOf<{ readLocalGoal: true }>().toExtend<ConversationTarget["localReadInputV1"]>();
    expectTypeOf<{ readLocalGoal: 1 }>().not.toExtend<ConversationTarget["localReadInputV1"]>();
  });

  it("narrows and protects the full observation including command entries", () => {
    function check(call: LocalTargetReadCall) {
      // @ts-expect-error The callback cannot replace evidence.
      call.observation = { state: "unknown" };
      if (call.method === "readLocalGoal") {
        expectTypeOf(call.observation).toExtend<LocalGoalObservation>();
        if (call.observation.state === "present") {
          // @ts-expect-error Goal content is immutable.
          call.observation.objective = "changed";
        }
        return;
      }
      expectTypeOf(call.observation).toExtend<LocalCommandCatalogObservation>();
      const evidence = call.observation;
      if (evidence.state !== "reported" || evidence.source === "codex") return;
      // @ts-expect-error The catalog cannot be replaced.
      evidence.commands = [];
      // @ts-expect-error The catalog cannot be extended.
      evidence.commands.push({ name: "changed" });
      for (const command of evidence.commands) {
        // @ts-expect-error Individual entries are immutable too.
        command.name = "changed";
      }
    }
    expectTypeOf(check).toBeFunction();
  });

  it("has a ref constant", () => {
    expect(CONVERSATION_TARGET_EXTENSION_POINT).toBe("conversation-target@1");
  });
});

describe("external approval review", () => {
  const label = { zh: "选", en: "Pick" };
  const options = [
    { id: "yes", label, answer: { decision: "allow" } },
    { id: "grant-turn", label, answer: { decision: "allow" } },
    { id: "always", label, answer: { decision: "allow-session" } },
    { id: "no", label, answer: { decision: "deny" } },
  ] as const;
  const review = (text = '  运行😀\r\n"\\\t') => ({
    text,
    complete: true as const,
    reason: null,
    digest: createHash("sha256").update(text).digest("hex"),
    missing: ["cwd"],
    scopes: { yes: "once", "grant-turn": "turn", always: "session" } as const,
  });
  const event = (text?: string, detail = "") => ({
    ...request,
    payload: { ...request.payload, options: [...options], review: review(text), detail },
  });
  const parse = (value: unknown) =>
    parseExternalEvents([{ ...request, payload: { ...event().payload, review: value } }]);
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

  it("bounds distinct omission keys while accepting future fields", () => {
    const missing = ["future_2", "x".repeat(32)];
    expect(parseExternalReview({ ...review(), missing }, options).missing).toEqual(missing);
    for (const keys of [
      ["x".repeat(33)],
      ["x".repeat(60000)],
      ["_id"],
      ["1a"],
      ["X"],
      ["a-b"],
      ["a "],
      ["cwd", "cwd"],
      Array.from({ length: 8 }, (_, i) => `k${i}`),
    ]) {
      expect(() => parse({ ...review(), missing: keys })).toThrow(TypeError);
    }
    expect(EXTERNAL_REVIEW_KNOWN_MISSING).toEqual(["command", "cwd", "target", "diff", "scope"]);
  });

  it("keeps maximal review metadata within one KiB without text", () => {
    const offered = Array.from({ length: 8 }, (_, i) => ({
      ...options[2],
      id: String(i).repeat(64),
    }));
    const scopes = Object.fromEntries(offered.map(({ id }) => [id, "session"]));
    const missing = Array.from({ length: 7 }, (_, i) => `k${String(i).repeat(31)}`);
    const { text, ...metadata } = parseExternalReview({ ...review(), scopes, missing }, offered);
    expect(text).toBe(review().text);
    expect(size(metadata)).toBe(991);
    expect(size({ review: metadata })).toBeLessThanOrEqual(1024);
    expect(() =>
      parseExternalReview({ ...review(), scopes, missing: [...missing, "z".repeat(32)] }, offered),
    ).toThrow(TypeError);
  });

  it("requires visible content and preserves surrounding characters", () => {
    for (const text of [
      " \t\n\u00a0",
      "\u0000\u007f\u009f",
      "\u200b\u200d\u202e",
      "\u034f\ufe0f\u3164",
      " \r\n\u0001\u2060\u{e0100}",
    ])
      expect(() => parse(review(text))).toThrow(TypeError);
    const exact = review(" \t\u200b命令\u0001\u007f\r\n ");
    expect(parseExternalReview(exact, options)).toStrictEqual(exact);
  });

  it.each([
    ["digest", externalReviewDigest],
    ["encoded size", externalReviewTextBytes],
    ["review parser", (text: string) => parseExternalReview(review(text), options)],
  ] as const)("rejects embedded NUL in the %s", (_, check) => {
    expect(() => check("before\u0000after")).toThrow(TypeError);
  });

  it("rejects duplicate option IDs even when the positive scope keys still match", () => {
    expect(() => parseExternalReview(review(), [...options, options[3]])).toThrow(TypeError);
  });

  it("rejects a scope getter without reading it", () => {
    const value = review();
    let read = false;
    Object.defineProperty(value.scopes, "yes", {
      get() {
        read = true;
        return "once";
      },
    });
    expect(() => parseExternalReview(value, options)).toThrow(TypeError);
    expect(read).toBe(false);
  });

  it("rejects a custom scopes prototype even with all expected own keys", () => {
    const value = review();
    const scopes = Object.assign(Object.create({}), value.scopes);
    expect(() => parseExternalReview({ ...value, scopes }, options)).toThrow(TypeError);
  });

  it("rejects inherited review without invoking getters", () => {
    const payload = Object.assign(Object.create({ review: review() }), request.payload);
    expect(() => parseExternalEvents([{ ...request, payload }])).toThrow(TypeError);
    const getter = Object.defineProperty({ ...request.payload }, "review", {
      get() {
        throw new Error("getter ran");
      },
    });
    expect(() => parseExternalEvents([{ ...request, payload: getter }])).toThrow(TypeError);
  });

  it("requires only real negative options and empty scopes after capture failure", () => {
    const failed = {
      complete: false,
      text: null,
      digest: null,
      reason: "capture_failed",
      missing: [],
      scopes: {},
    };
    expect(() => parse({ ...failed, scopes: review().scopes })).toThrow(TypeError);
    for (const option of [
      options[0],
      options[2],
      { id: "unknown", label },
      { id: "other", label, answer: { decision: "choice" as const } },
    ])
      expect(() => parseExternalReview(failed, [option])).toThrow(TypeError);
    expect(() => parseExternalReview(failed, [])).toThrow(TypeError);
    expect(() =>
      parseExternalEvents([
        { ...request, payload: { ...request.payload, options: [], review: failed } },
      ]),
    ).toThrow(TypeError);
    expect(() => parseExternalReview({ ...failed, scopes: { no: "once" } }, [options[3]])).toThrow(
      TypeError,
    );
    expect(
      parseExternalReview(failed, [{ ...options[3], answer: { decision: "cancel" } }]),
    ).toEqual(failed);
  });

  it("hashes exact UTF-8 only after validating Unicode", () => {
    expectTypeOf<ExternalReviewFailure>().toEqualTypeOf<
      "capture_failed" | "truncated" | "too_large"
    >();
    expect(externalReviewDigest(review().text)).toBe(review().digest);
    for (const text of ["\ud800", "end\udfff"])
      expect(() => externalReviewDigest(text)).toThrow(TypeError);
  });

  it("keeps legacy requests and answer calls valid without inferring evidence", () => {
    const legacy = { ...request, payload: { ...request.payload, options: [...options] } };
    expect(parseExternalEvents([legacy])).toStrictEqual([legacy]);
    type Call = Parameters<ConversationTarget["answer"]>[0];
    expectTypeOf<Pick<Call, "digest" | "expiresAt">>().toEqualTypeOf<{
      digest?: string;
      expiresAt?: number;
    }>();
    expectTypeOf<Omit<Call, "digest" | "expiresAt">>().toExtend<Call>();
    expectTypeOf(event()).toExtend<ExternalEvent>();
  });

  it("preserves exact text, omissions and actual effects independently of purpose", () => {
    const value = review();
    const parsed = parse(value);
    value.missing.length = 0;
    expect(parsed).toStrictEqual([event()]);
    expect(parseExternalReview(review(), options)).toStrictEqual(review());
  });

  it.each(["too_large", "truncated", "capture_failed"])("keeps %s without evidence", (reason) => {
    const failed = { text: null, digest: null, complete: false, reason, missing: [], scopes: {} };
    const negative = {
      ...request,
      payload: { ...request.payload, options: [options[3]], review: failed },
    };
    expect(parseExternalEvents([negative])).toStrictEqual([negative]);
    for (const patch of [
      { reason: null },
      { reason: "other" },
      { text: "prefix" },
      { digest: review().digest },
    ])
      expect(() => parseExternalReview({ ...failed, ...patch }, [options[3]])).toThrow(TypeError);
  });

  it("rejects absent, malformed or inconsistent fields and changed bytes", () => {
    const valid = review();
    for (const key of Object.keys(valid)) {
      const partial: Record<string, unknown> = { ...valid };
      delete partial[key];
      expect(() => parse(partial)).toThrow(TypeError);
    }
    for (const bad of [
      null,
      [],
      Object.create(valid),
      review(""),
      review("\ud800"),
      review("\udfff"),
      ...[
        { other: true },
        { complete: 1 },
        { complete: false },
        { reason: "truncated" },
        { text: `${valid.text}!` },
        { digest: valid.digest.toUpperCase() },
        { missing: null },
        { missing: [""] },
        { missing: [2] },
        { missing: Array(1) },
        { scopes: {} },
        { scopes: { ...valid.scopes, no: "once" } },
        { scopes: { ...valid.scopes, yes: "always" } },
        { scopes: { ...valid.scopes, always: "once" } },
        { scopes: { ...valid.scopes, yes: "session" } },
      ].map((patch) => ({ ...valid, ...patch })),
    ])
      expect(() => parse(bad)).toThrow(TypeError);
  });

  it.each(["a", "é", "😀", "\n", "\\", '"', "\u0001"])(
    "bounds encoded %j without counting the enclosing quotes",
    (unit) => {
      const text = unit.repeat(Math.floor(65536 / (size(unit) - 2)));
      const full = text + "x".repeat(65536 - (size(text) - 2));
      expect(externalReviewTextBytes(full)).toBe(65536);
      const visible = `ok${unit.repeat(Math.floor(65534 / (size(unit) - 2)))}`;
      const body = visible + "x".repeat(65536 - (size(visible) - 2));
      expect(externalReviewTextBytes(body)).toBe(65536);
      expect(parseExternalEvents([event(body)])).toStrictEqual([event(body)]);
      expect(() => parseExternalEvents([event(`${body}x`)])).toThrow(/65536/);
    },
  );

  it("preserves own scope keys even when an ID names an object property", () => {
    const scopes = { ["__proto__"]: "turn" };
    const value = { ...review(), scopes, missing: [] };
    const offered = [{ ...options[1], id: "__proto__" }];
    expect(parseExternalReview(value, offered)).toStrictEqual(value);
    expect(() => parseExternalReview({ ...value, scopes: Object.create(scopes) }, offered)).toThrow(
      TypeError,
    );
  });

  it("fits eight session options with maximal escaped labels and a full body", () => {
    const title = "\u0001".repeat(200);
    const offered = Array.from({ length: 8 }, (_, i) => ({
      ...options[2],
      id: String(i).repeat(64),
      label: { zh: title, en: title },
    }));
    const scopes = Object.fromEntries(offered.map(({ id }) => [id, "session"]));
    const payload = {
      ...request.payload,
      title,
      options: offered,
      review: { ...review("x".repeat(65536)), scopes, missing: [] },
    };
    const full = { ...request, payload };
    expect(parseExternalEvents([full])).toStrictEqual([full]);
  });

  it("checks overhead separately and includes JSON delimiters at event and batch limits", () => {
    const detail = "x".repeat(65536 - size(event("")));
    const full = event(`ok${"\n".repeat(32767)}`, detail);
    expect(size(full)).toBe(131072);
    expect(parseExternalEvents([full])).toStrictEqual([full]);
    expect(() => parseExternalEvents([event("x", `${detail}x`)])).toThrow(/65536/);
    expect(() => parseExternalEvents([event(full.payload.review.text, `${detail}x`)])).toThrow(
      /131072/,
    );
    const batch = [...Array(7).fill(full), event(full.payload.review.text, detail.slice(9))];
    expect(size(batch)).toBe(1048576);
    expect(parseExternalEvents(batch)).toStrictEqual(batch);
    batch[7] = event(full.payload.review.text, detail.slice(8));
    expect(() => parseExternalEvents(batch)).toThrow(/1048576/);
  });
});

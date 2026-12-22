import { describe, expect, it } from "vitest";
import {
  assertDeviceServiceFrame,
  assertDeviceServiceUploadAck,
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  DEVICE_SERVICE_FILES_DIGEST_VECTOR,
  DEVICE_SERVICE_FILES_MAX_BYTES,
  DEVICE_SERVICE_MAX_MESSAGE,
  DEVICE_SERVICE_PLACEMENT_ENV,
  DEVICE_SERVICE_RESTORE_MAX_AGE_MS,
  DEVICE_SERVICE_ROLL_CHECK,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  deviceServiceFilesDigest,
  encodeConversationDeleted,
  encodeServiceControlEnvelope,
  encodeServiceEventFrame,
  encodeServiceMessage,
  encodeServiceRequestEnvelope,
  encodeViewerContext,
  isRollCheck,
  LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
  parseConversationDeleted,
  parseRollCheck,
  parseServiceAdmission,
  parseServiceControlEnvelope,
  parseServiceFrameFromService,
  parseServicePlacement,
  parseServiceRequestEnvelope,
  parseViewerContext,
  planDeviceServiceUpload,
  SERVICE_CONNECTION_KINDS,
  ServiceMessageDecoder,
} from "../src/index.js";

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

describe("service.ensure placement", () => {
  const placement = { placementId: "placement_1-a", generation: 1 };
  const host = { host: true } as const;

  it("requires the kernel placement on every host start and copies it", () => {
    const parsed = parseServicePlacement(placement, host);
    expect(parsed).toEqual(placement);
    expect(parsed).not.toBe(placement);
    expect(Object.isFrozen(parsed)).toBe(true);
    const largest = { placementId: "x".repeat(128), generation: Number.MAX_SAFE_INTEGER };
    expect(parseServicePlacement(largest, { host: true, ifRunning: false })).toEqual(largest);
    expect(() => parseServicePlacement(undefined, host)).toThrow(TypeError);
  });

  it("forbids placement on sandbox starts and every status-only check", () => {
    for (const flags of [
      {},
      { ifRunning: false },
      { ifRunning: true },
      { host: true, ifRunning: true },
    ] as const) {
      expect(parseServicePlacement(undefined, flags)).toBeUndefined();
      expect(() => parseServicePlacement(placement, flags)).toThrow(TypeError);
      expect(() => parseServicePlacement(null, flags)).toThrow(TypeError);
    }
  });

  it("rejects malformed placement and flags before dispatch", () => {
    for (const generation of [undefined, 0, -1, 1.1, Infinity, NaN, 2 ** 53, "1", true])
      expect(() => parseServicePlacement({ ...placement, generation }, host)).toThrow(TypeError);
    for (const placementId of [undefined, 1, "", "a.b", "a/b", "x".repeat(129)])
      expect(() => parseServicePlacement({ ...placement, placementId }, host)).toThrow(TypeError);
    for (const bad of [
      null,
      [],
      { ...placement, service: "agents" },
      { ...placement, ifRunning: undefined },
      Object.create(placement),
      {
        ...placement,
        get generation() {
          return 1;
        },
      },
    ])
      expect(() => parseServicePlacement(bad, host)).toThrow(TypeError);
    for (const flags of [
      { host: false },
      { host: 1 },
      { ifRunning: 1 },
      { host: true, ifRunning: "false" },
    ])
      expect(() => parseServicePlacement(undefined, flags as never)).toThrow(TypeError);
  });
});

describe("device service framing", () => {
  it("exposes the protocol constants", () => {
    expect(DEVICE_SERVICE_SOCKET_ENV).toBe("CAPYBARA_SERVICE_SOCKET");
    expect(DEVICE_SERVICE_STATE_ENV).toBe("CAPYBARA_SERVICE_STATE");
    expect(DEVICE_SERVICE_PLACEMENT_ENV).toBe("CAPYBARA_SERVICE_PLACEMENT");
    expect(LOCAL_AGENT_PLACEMENT_TREE_LIMIT).toBe(4096);
    expect(DEVICE_SERVICE_FILES_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(DEVICE_SERVICE_MAX_MESSAGE).toBe(8 * 1024 * 1024);
    expect(SERVICE_CONNECTION_KINDS).toEqual(["request", "stream", "stopTree", "network"]);
  });

  it("accepts an ordinary request and refuses obsolete proof fields", () => {
    const plain = { kind: "request" } as const;
    expect(parseServiceRequestEnvelope(encodeServiceRequestEnvelope(plain))).toEqual(plain);
    expect(parseServiceRequestEnvelope(bytes("{"))).toBeNull();
    for (const envelope of [
      { kind: "stream" },
      { ...plain, extra: 1 },
      { ...plain, placementId: "chosen-by-client" },
      { ...plain, approvals: [] },
      { ...plain, approvals: [{}] },
    ])
      expect(parseServiceRequestEnvelope(bytes(JSON.stringify(envelope)))).toBeNull();
    const obsolete = { ...plain, approvals: [] };
    expect(() => encodeServiceRequestEnvelope(obsolete)).toThrow(TypeError);
  });

  it("encodes a 4-byte big-endian length before the body", () => {
    const m = encodeServiceMessage(bytes("hi"));
    expect([...m]).toEqual([0, 0, 0, 2, 104, 105]);
  });

  it("encode then decode round-trips three messages split across arbitrary chunk boundaries", () => {
    const messages = ['{"kind":"request"}', "", "x".repeat(1000)];
    const wire = concat(messages.map((m) => encodeServiceMessage(bytes(m))));
    for (const sizes of [[1], [3], [5, 2, 7], [wire.byteLength], [4, 1000, 1]]) {
      const dec = new ServiceMessageDecoder();
      const got: string[] = [];
      let at = 0;
      let i = 0;
      while (at < wire.byteLength) {
        const n = sizes[i++ % sizes.length] ?? 1;
        for (const m of dec.push(wire.subarray(at, at + n))) got.push(text(m));
        at += n;
      }
      expect(got).toEqual(messages);
    }
  });

  it("decodes one message of exactly DEVICE_SERVICE_MAX_MESSAGE fed in 64 KiB chunks", () => {
    const body = new Uint8Array(DEVICE_SERVICE_MAX_MESSAGE);
    for (let i = 0; i < body.byteLength; i += 4093) body[i] = i % 251;
    const wire = encodeServiceMessage(body);
    const dec = new ServiceMessageDecoder();
    const got: Uint8Array[] = [];
    for (let at = 0; at < wire.byteLength; at += 64 * 1024)
      got.push(...dec.push(wire.subarray(at, at + 64 * 1024)));
    expect(got.length).toBe(1);
    expect(got[0]?.byteLength).toBe(DEVICE_SERVICE_MAX_MESSAGE);
    expect(Buffer.compare(got[0] as Uint8Array, body)).toBe(0);
  });

  it("decoder throws on a declared length above DEVICE_SERVICE_MAX_MESSAGE", () => {
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, DEVICE_SERVICE_MAX_MESSAGE + 1);
    expect(() => new ServiceMessageDecoder().push(header)).toThrow(/exceeds/);
  });

  it("encoder refuses a body above DEVICE_SERVICE_MAX_MESSAGE", () => {
    expect(() => encodeServiceMessage(new Uint8Array(DEVICE_SERVICE_MAX_MESSAGE + 1))).toThrow(
      RangeError,
    );
  });
});

describe("trusted service controls", () => {
  const tree = {
    service: "local-agents.agents",
    placementId: "placement",
    treeId: "tree",
  } as const;
  const deadline = { lineageId: "lineage", revision: 2, expiresAt: 50000, remainingMs: 1000 };
  const admission = {
    ...tree,
    initiator: "person",
    agent: "claude",
    mode: "auto",
    modeDigest: "a".repeat(64),
    orgId: "org",
    accountId: "owner",
    deviceId: "device",
    conversationId: "conversation",
    root: "~/project",
    cwd: "~/project/work",
    action: { kind: "launch", messageId: "m" },
  } as const;
  const json = (value: unknown) => bytes(JSON.stringify(value));

  it("rejects pre-digest admissions and malformed mode digests", () => {
    const { modeDigest, ...legacy } = admission;
    expect(() => parseServiceAdmission(legacy)).toThrow(/modeDigest/);
    for (const bad of [modeDigest.slice(1), modeDigest + "a", "x".repeat(64), [modeDigest], null])
      expect(() => parseServiceAdmission({ ...admission, modeDigest: bad })).toThrow(/modeDigest/);
    expect(parseServiceAdmission(admission)).toEqual(admission);
  });

  it("admits only the kernel envelope and keeps plugin bodies separate", () => {
    const dispatchGeneration = "1944abb7-a943-4f84-acdd-e79218124b9d";
    const envelope = { kind: "request", admission, dispatchGeneration } as const;
    for (const bad of [undefined, "invalid", 123, null])
      expect(
        parseServiceRequestEnvelope(json({ ...envelope, dispatchGeneration: bad })),
      ).toBeNull();
    expect(parseServiceRequestEnvelope(json({ kind: "request", dispatchGeneration }))).toBeNull();
    const route = {
      conversationId: "conversation",
      scopeId: "44ff9411-743e-4e40-b648-493cad44a26b",
    };
    expect(parseServiceRequestEnvelope(json({ ...envelope, route }))).toBeNull();
    expect(parseServiceRequestEnvelope(encodeServiceRequestEnvelope(envelope))).toEqual(envelope);
    expect(parseServiceRequestEnvelope(json({ ...envelope, initiator: "person" }))).toBeNull();
    expect(parseServiceRequestEnvelope(json({ ...envelope, body: {} }))).toBeNull();
    for (const bad of [
      { service: "other.agents" },
      { placementId: "" },
      { treeId: "../id" },
      { initiator: "peer" },
      { accountId: "" },
      { agent: "codex" },
      { mode: "unknown" },
      { deviceId: "d".repeat(129) },
      { root: "relative" },
      { cwd: "/x/../y" },
      { deadline: { ...deadline, revision: 0 } },
      { action: { kind: "launch", messageId: "m", initiator: "person" } },
      { action: { kind: "turn", messageId: "m", decision: "allow" } },
      { approval: {} },
      { taskId: "task" },
      { initiator: "agent", deadline },
      { deadline },
      { action: { kind: "set-mode", messageId: "m" } },
      { initiator: "agent", action: { kind: "set-mode", messageId: "m" } },
    ])
      expect(
        parseServiceRequestEnvelope(json({ ...envelope, admission: { ...admission, ...bad } })),
      ).toBeNull();
  });

  it("allows delegated agent launches and turns and preserves the binding on person turns", () => {
    const turn = { kind: "turn", messageId: "m" };
    for (const extra of [
      { initiator: "agent", taskId: "task" },
      { initiator: "agent", action: turn },
      { action: turn },
    ]) {
      const context = { ...admission, ...extra };
      expect(parseServiceAdmission(context)).toEqual(context);
    }
  });

  it("limits IM to owner denial and refuses agent answers, even on a delegated tree", () => {
    const answer = {
      kind: "answer",
      requestId: "r",
      optionId: "o",
      turnId: "m",
      route: "web",
      decision: "deny",
    };
    const parse = (action: unknown) => parseServiceAdmission({ ...admission, action });
    for (const decision of ["allow", "allow-session", "deny", "cancel", "choice"]) {
      const action = { ...answer, decision };
      expect(parse(action).action).toEqual(action);
      const im = { ...action, route: "im" };
      if (decision === "deny") expect(parse(im).action).toEqual(im);
      else expect(() => parse(im)).toThrow(TypeError);
      expect(() => parseServiceAdmission({ ...admission, action, initiator: "agent" })).toThrow(
        TypeError,
      );
    }
    for (const bad of [
      { requestId: "" },
      { turnId: undefined },
      { optionId: "x".repeat(65) },
      { decision: "accept" },
      { sessionId: "old" },
      { route: "plugin" },
    ])
      expect(() => parse({ ...answer, ...bad })).toThrow(TypeError);
  });

  it("round-trips only whole tree controls in a separate first message", () => {
    const refresh = { kind: "refreshDeadline", work: tree, deadline } as const;
    const stop = { kind: "stopTree", ...tree } as const;
    const encoded = encodeServiceControlEnvelope(stop);
    expect(parseServiceControlEnvelope(encoded)).toEqual(stop);
    expect(parseServiceRequestEnvelope(encoded)).toBeNull();
    expect(parseServiceControlEnvelope(bytes("{"))).toBeNull();
    for (const bad of [
      { kind: "request", admission },
      refresh,
      { ...refresh, work: { tag: "019abcde-3456-7c2e-9f00-1234567890ab" } },
      { ...refresh, deadline: { ...deadline, remainingMs: 0 } },
      { ...stop, deadline },
      { ...stop, body: {} },
      { ...stop, placementId: "" },
    ])
      expect(parseServiceControlEnvelope(json(bad))).toBeNull();
  });
});

describe("viewer context", () => {
  const ctx = { kind: "viewer", conversationId: "c-child", rootConversationId: "c-root" } as const;

  it("round trips through one stream message body", () => {
    const body = encodeViewerContext(ctx);
    expect(JSON.parse(text(body))).toEqual(ctx);
    expect(parseViewerContext(body)).toEqual(ctx);
    expect(parseViewerContext(text(body))).toEqual(ctx);
  });

  it("distinguishes unrelated services, shared Browser and exact private Browser viewers", () => {
    expect(
      Object.hasOwn(parseViewerContext(encodeViewerContext(ctx)) ?? {}, "browserScopeId"),
    ).toBe(false);
    for (const browserScopeId of [
      null,
      "44ff9411-743e-4e40-b648-493cad44a26b",
      "44ff9411-743e-7e40-b648-493cad44a26b",
    ]) {
      const bound = { ...ctx, browserScopeId };
      const body = encodeViewerContext(bound);
      expect(parseViewerContext(body)).toStrictEqual(bound);
      expect(parseViewerContext(text(body))).toStrictEqual(bound);
    }
  });

  it("rejects malformed or ambiguous Browser viewer bindings", () => {
    for (const browserScopeId of [
      undefined,
      "",
      0,
      false,
      {},
      "shared",
      "44ff9411-743e-1e40-b648-493cad44a26b",
    ]) {
      const bad = { ...ctx, browserScopeId };
      expect(() => encodeViewerContext(bad as typeof ctx)).toThrow(TypeError);
      if (browserScopeId !== undefined) expect(parseViewerContext(JSON.stringify(bad))).toBeNull();
    }
    const duplicate = `${JSON.stringify(ctx).slice(0, -1)},"browserScopeId":"bad","browserScope\\u0049d":null}`;
    expect(parseViewerContext(duplicate)).toBeNull();
    const accessor = Object.defineProperty({ ...ctx }, "browserScopeId", {
      get() {
        throw Error("called");
      },
    });
    expect(() => encodeViewerContext(accessor)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ browserScopeId: null }), ctx);
    expect(parseViewerContext(encodeViewerContext(inherited))).toStrictEqual(ctx);
  });

  it("ignores unrelated viewer metadata", () => {
    const extra = JSON.stringify({ ...ctx, tabId: "t1", owner: "me" });
    expect(parseViewerContext(extra)).toEqual(ctx);
  });

  it("refuses anything that is not a viewer context", () => {
    const bad: unknown[] = [
      "",
      "not json",
      "null",
      "[]",
      '"viewer"',
      JSON.stringify({ ...ctx, kind: "stream" }),
      JSON.stringify({ kind: "viewer", conversationId: "c" }),
      JSON.stringify({ kind: "viewer", rootConversationId: "r" }),
      JSON.stringify({ ...ctx, conversationId: "" }),
      JSON.stringify({ ...ctx, rootConversationId: "" }),
      JSON.stringify({ ...ctx, conversationId: 7 }),
      JSON.stringify({ ...ctx, rootConversationId: null }),
    ];
    for (const b of bad) expect(parseViewerContext(b as string), String(b)).toBeNull();
    // bytes that are not UTF-8
    expect(parseViewerContext(new Uint8Array([0xff, 0xfe, 0x7b]))).toBeNull();
    expect(parseViewerContext(new Uint8Array())).toBeNull();
  });
});

describe("service files digest", () => {
  const enc = (files: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(files).map(([k, v]) => [k, new TextEncoder().encode(v)]));

  it("matches the pinned vector", () => {
    expect(deviceServiceFilesDigest(enc(DEVICE_SERVICE_FILES_DIGEST_VECTOR.files))).toBe(
      DEVICE_SERVICE_FILES_DIGEST_VECTOR.digest,
    );
  });

  it("is the same for the same files object without hashing again, and follows the content", () => {
    const files = enc({ "a.js": "a" });
    const first = deviceServiceFilesDigest(files);
    expect(deviceServiceFilesDigest(files)).toBe(first);
    expect(deviceServiceFilesDigest(enc({ "a.js": "a" }))).toBe(first);
    expect(deviceServiceFilesDigest(enc({ "a.js": "b" }))).not.toBe(first);
  });
});

describe("roll check", () => {
  it("recognises the kernel's request and reads only an explicit busy answer as busy", () => {
    expect(isRollCheck(DEVICE_SERVICE_ROLL_CHECK)).toBe(true);
    expect(isRollCheck(new TextEncoder().encode(DEVICE_SERVICE_ROLL_CHECK))).toBe(true);
    expect(isRollCheck('{"op":"snapshot"}')).toBe(false);
    expect(isRollCheck("not json")).toBe(false);
    expect(parseRollCheck('{"busy":true,"reason":"takeover"}')).toEqual({
      busy: true,
      reason: "takeover",
    });
    for (const other of ['{"busy":false}', '{"busy":"yes"}', '{"ok":false}', "Unknown", "null"])
      expect(parseRollCheck(other)).toEqual({ busy: false });
  });
});

describe("conversation-deleted notice", () => {
  it("round-trips the kernel's body", () => {
    const body = encodeConversationDeleted("c-1");
    expect(text(body)).toBe('{"capybara":"conversation-deleted","conversationId":"c-1"}');
    expect(parseConversationDeleted(body)).toEqual({
      capybara: "conversation-deleted",
      conversationId: "c-1",
    });
    expect(parseConversationDeleted(text(body))).toEqual(parseConversationDeleted(body));
  });

  it("reads anything else as null and never throws", () => {
    for (const other of [
      DEVICE_SERVICE_ROLL_CHECK,
      "not json",
      "[]",
      "null",
      '{"capybara":"conversation-deleted"}',
      '{"capybara":"conversation-deleted","conversationId":""}',
      '{"capybara":"conversation-deleted","conversationId":7}',
      '{"kind":"conversation-deleted","conversationId":"c"}',
    ])
      expect(parseConversationDeleted(other)).toBeNull();
    expect(parseConversationDeleted(new Uint8Array([0xff, 0xfe]))).toBeNull();
    expect(isRollCheck(encodeConversationDeleted("c"))).toBe(false);
  });

  it("refuses an empty id when encoding", () => {
    expect(() => encodeConversationDeleted("")).toThrow(TypeError);
  });

  it("names a ten-minute restore window", () => {
    expect(DEVICE_SERVICE_RESTORE_MAX_AGE_MS).toBe(600_000);
  });
});

describe("service event frames", () => {
  const encodeRaw = (v: unknown) =>
    encodeServiceMessage(new TextEncoder().encode(JSON.stringify(v)));

  it("names the event socket variable", () => {
    expect(DEVICE_SERVICE_EVENT_SOCKET_ENV).toBe("CAPYBARA_SERVICE_EVENT_SOCKET");
  });
  it("round-trips a service event frame", () => {
    const f = encodeServiceEventFrame({ seq: 7, body: new Uint8Array([1, 2]) });
    expect(parseServiceFrameFromService(f)).toEqual({ seq: 7, body: new Uint8Array([1, 2]) });
  });
  it("rejects verification and mixed event frames", () => {
    for (const frame of [
      { op: "verify", id: "a", approval: {} },
      { op: "verified", id: "a", result: { valid: false, reason: "bad_signature" } },
      { seq: 1, body: "", op: "verify" },
    ])
      expect(parseServiceFrameFromService(encodeRaw(frame))).toBeNull();
  });
  it("refuses a frame with a negative seq", () => {
    expect(parseServiceFrameFromService(encodeRaw({ seq: -1, body: "" }))).toBeNull();
  });
  it("refuses a non-integer seq, a bad body and a wrong length", () => {
    expect(parseServiceFrameFromService(encodeRaw({ seq: 1.5, body: "" }))).toBeNull();
    expect(parseServiceFrameFromService(encodeRaw({ seq: 1, body: "!!" }))).toBeNull();
    expect(parseServiceFrameFromService(new Uint8Array([0, 0, 0, 9, 1]))).toBeNull();
  });
});

describe("device service upload planning", () => {
  const id = "78ffb4d2-bf2a-49ca-93c4-d6e9004ce713";
  const deadline = 30000;
  const files = {
    "lib/é": new Uint8Array(1801).fill(255),
    empty: new Uint8Array(),
    "a.js": new Uint8Array(1011).fill(47),
  };
  const body = {
    op: "service.ensure",
    filesDigest: deviceServiceFilesDigest(files),
    spec: { name: "test.cold", entry: "a.js", args: ['"\\'], env: { NOTE: "a🚀" } },
    rules: { writeRoots: [] },
  };
  const size = (body: unknown) =>
    Buffer.byteLength(JSON.stringify({ type: "req", id, deadlineMs: deadline, body }));

  it("keeps all inline files at the exact wire limit and chunks one byte below it", () => {
    const inline = Object.fromEntries(
      Object.entries(files).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
    );
    const limit = size({ ...body, spec: { ...body.spec, files: inline } });
    const plan = planDeviceServiceUpload(body, files, id, limit, deadline);
    expect(plan.inline).toEqual(inline);
    expect(plan.upload).toBeUndefined();
    expect([...plan.chunks]).toEqual([]);
    expect(planDeviceServiceUpload(body, files, id, limit - 1, deadline).upload?.id).toBe(id);
  });

  it("packs sorted bytes across file boundaries with bounded frames and exact acknowledgements", () => {
    const cap = 1024;
    const { upload, inline, chunks } = planDeviceServiceUpload(body, files, id, cap, deadline);
    expect(inline).toBeUndefined();
    expect(upload).toEqual({
      id,
      files: [
        ["a.js", 1011],
        ["empty", 0],
        ["lib/é", 1801],
      ],
    });
    expect(size({ ...body, upload })).toBeLessThanOrEqual(cap);
    const parts: Buffer[] = [];
    let next = 0;
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({
        op: "service.upload",
        id,
        name: body.spec.name,
        filesDigest: body.filesDigest,
        total: 2812,
        offset: next,
      });
      expect(size(chunk)).toBeLessThanOrEqual(cap);
      const bytes = Buffer.from(chunk.data, "base64");
      expect(bytes.toString("base64")).toBe(chunk.data);
      parts.push(bytes);
      next += bytes.length;
      assertDeviceServiceUploadAck(chunk, { id, next });
      for (const bad of [
        null,
        { id, next: next - 1 },
        { id: "other", next },
        { id, next, extra: true },
      ]) {
        expect(() => assertDeviceServiceUploadAck(chunk, bad)).toThrow();
      }
    }
    expect(parts.length).toBeGreaterThan(1);
    expect(Buffer.concat(parts)).toEqual(Buffer.concat([files["a.js"], files["lib/é"]]));
  });

  it("preflights control and manifest metadata without exposing values", () => {
    const cap = size(body);
    assertDeviceServiceFrame(body, cap, deadline);
    expect(() => assertDeviceServiceFrame(body, cap - 1, deadline)).toThrow(/reduce/i);
    const secret = "private-value".repeat(100);
    const oversized = { ...body, spec: { ...body.spec, args: [secret] } };
    for (const attempt of [
      () => planDeviceServiceUpload(oversized, files, id, 1024, deadline),
      () =>
        planDeviceServiceUpload(
          body,
          { ...files, [secret]: new Uint8Array(1) },
          id,
          1024,
          deadline,
        ),
    ]) {
      expect(attempt).toThrow(/1024/);
      expect(attempt).not.toThrow(/private-value/);
    }
  });
});

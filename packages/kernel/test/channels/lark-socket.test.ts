import { createCipheriv, createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { decode, encode, Fragments } from "../../src/channels/lark-codec.js";
import { discover, serve } from "../../src/channels/lark-socket.js";

const root = "https://open.larksuite.com";
const host = "msg3-frontier.larksuite.com";
const url = `wss://${host}/ws/link?service_id=1&ticket=CANARY&device_id=PRIVATE`;
const ClientConfig = {
  PingInterval: 120,
  ReconnectCount: -1,
  ReconnectInterval: 120,
  ReconnectNonce: 30,
};
const response = { code: 0, msg: "ok", data: { URL: url, ClientConfig } };
it.each([
  ["host", url.replace(host, "foreign.example"), "socket_host_unrecognized"],
  ["region", url.replace("larksuite.com", "feishu.cn"), "socket_host_unrecognized"],
  ["scheme", url.replace("wss:", "ws:")],
  ["port", url.replace(host, host + ":444")],
  ["path", url.replace("/ws/", "/other/")],
  ["userinfo", url.replace(host, "abc@" + host)],
  ["fragment", url + "#"],
  ["ip", url.replace(host, "127.0.0.1")],
  ["missing service", url.replace("service_id", "other")],
  ["overflow", url.replace("id=1", "id=2147483648")],
  ["fraction", url.replace("id=1", "id=1.2")],
])("refuses %s with a fixed code", (...[_, URL, reason]) => {
  expect(() => discover(root, { ...response, data: { URL, ClientConfig } })).toThrow(
    new RegExp("^" + (reason ?? "socket_destination_invalid") + "$"),
  );
});
it.each([
  { ...response, other: true },
  { ...response, data: { ...response.data, other: true } },
  ...[-1, 301, 0.0001].map((PingInterval) => ({
    ...response,
    data: { URL: url, ClientConfig: { ...ClientConfig, PingInterval } },
  })),
])("refuses invalid discovery", (value) => {
  expect(() => discover(root, value)).toThrow(/^socket_response_invalid$/);
});
it.each([
  [403, "4xx"],
  [502, "5xx"],
  [12345678, "other"],
] as const)("classifies vendor error %i without the message", (code, kind) => {
  expect(() => discover(root, { code, msg: url })).toThrow(
    new RegExp("^socket_vendor_error_" + kind + "$"),
  );
});
it("accepts only matching regional hosts", () => {
  expect(discover(root, response).service).toBe(1);
  expect(
    discover("https://open.feishu.cn", {
      ...response,
      data: { ...response.data, URL: url.replace(host, "msg-frontier.feishu.cn:443") },
    }).service,
  ).toBe(1);
});
const frame = (payload: Buffer, sum = 1, seq = 0) =>
  encode({
    SeqID: 1,
    LogID: 2,
    service: 1,
    method: 1,
    headers: Object.entries({
      type: "event",
      message_id: "id",
      sum: String(sum),
      seq: String(seq),
    }).map(([key, value]) => ({ key, value })),
    payload,
  });
const body = Buffer.from(
  JSON.stringify({ header: { token: "TOKEN" }, event: { text: "hello", encrypt_key: "KEY" } }),
);
function socket(parts: Buffer[]) {
  return {
    send: vi.fn(),
    close: vi.fn(),
    async *[Symbol.asyncIterator]() {
      yield* parts;
    },
  };
}
it.each(["plain", "fragmented", "encrypted"])(
  "sanitizes %s events before dispatch and waits for acceptance",
  async (mode) => {
    const key = "encrypt-secret",
      iv = Buffer.alloc(16),
      cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), iv);
    const encrypted = Buffer.from(
      JSON.stringify({
        encrypt: Buffer.concat([iv, cipher.update(body), cipher.final()]).toString("base64"),
      }),
    );
    const ws = socket(
      mode === "fragmented"
        ? [frame(body.subarray(8), 2, 1), frame(body.subarray(0, 8), 2, 0)]
        : [frame(mode === "encrypted" ? encrypted : body)],
    );
    const deliver = vi.fn(async (data: Uint8Array) => {
      expect(JSON.parse(Buffer.from(data).toString())).toEqual({
        header: {},
        event: { text: "hello" },
      });
      expect(ws.send).toHaveBeenCalledTimes(1);
    });
    await serve(
      ws as never,
      discover(root, response),
      mode === "encrypted" ? { encryptKey: key } : {},
      deliver,
      new AbortController().signal,
    );
    expect(deliver).toHaveBeenCalledOnce();
    expect(
      JSON.parse(Buffer.from(decode(ws.send.mock.calls[1]?.[0]).payload).toString()).code,
    ).toBe(200);
    expect(ws.close).toHaveBeenCalledOnce();
  },
);
it.each(["oversize", "count", "duplicate", "incomplete"])(
  "closes on %s fragments",
  async (mode) => {
    const part = frame(body, mode === "count" ? 10000 : 2);
    const ws = socket(
      mode === "oversize" ? [Buffer.alloc(2 ** 21)] : mode === "duplicate" ? [part, part] : [part],
    );
    await expect(
      serve(
        ws as never,
        discover(root, response),
        {},
        async () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow("socket_frame_invalid");
    expect(ws.close).toHaveBeenCalledOnce();
  },
);
it("rejects malformed protobuf or returns a bounded frame", () => {
  let n = 149;
  for (let i = 0; i < 2000; i++) {
    const bytes = Buffer.from(
      Array.from({ length: i % 256 }, () => {
        n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
        return n >>> 24;
      }),
    );
    try {
      expect(decode(bytes).headers.length).toBeLessThanOrEqual(64);
    } catch (e) {
      expect((e as Error).message).toBe("socket_frame_invalid");
    }
  }
});

it("does not acknowledge a pending event and reports rejected delivery as 500", async () => {
  const ws = socket([frame(body)]);
  let start!: () => void;
  let reject!: (error: Error) => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const acceptance = new Promise<void>((_, fail) => {
    reject = fail;
  });
  const serving = serve(
    ws as never,
    discover(root, response),
    {},
    async () => {
      start();
      await acceptance;
    },
    new AbortController().signal,
  );
  await started;
  expect(ws.send).toHaveBeenCalledTimes(1);
  reject(new Error("not accepted"));
  await serving;
  expect(JSON.parse(Buffer.from(decode(ws.send.mock.calls[1]?.[0]).payload).toString())).toEqual({
    code: 500,
  });
});
it("refuses a complete message at the fragment deadline", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const ws = {
    ...socket([]),
    async *[Symbol.asyncIterator]() {
      yield frame(body.subarray(0, 8), 2, 0);
      clock.mockReturnValue(now + 30000);
      yield frame(body.subarray(8), 2, 1);
    },
  };
  const deliver = vi.fn();
  try {
    await expect(
      serve(ws as never, discover(root, response), {}, deliver, new AbortController().signal),
    ).rejects.toThrow("socket_frame_invalid");
    expect(deliver).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});
it.each([
  ["secret_echo", JSON.stringify({ header: {}, event: { text: "  ＡppSecret  " } })],
  ["secret_echo", JSON.stringify({ header: {}, event: { text: "a VerifyToken!" } })],
  ["secret_echo", JSON.stringify({ header: {}, event: { text: "encrypt-key" } })],
  ["secret_echo", JSON.stringify({ header: {}, event: { text: "CANARY" } })],
  ["secret_echo", JSON.stringify({ header: {}, event: { text: "PRIVATE" } })],
  ["decrypt", '{"encrypt":"broken"}'],
  ["shape", "broken"],
  ["shape", '{"header":{},"event":42}'],
])(
  "consumes only the offending event (%s) before accepting the next plaintext event",
  async (kind, bad) => {
    const good = {
      header: { token: "VerifyToken" },
      event: { text: "sk-random-a1234567890 appsecret", encrypt_key: "gone" },
    };
    const ws = socket([frame(Buffer.from(bad)), frame(Buffer.from(JSON.stringify(good)))]);
    const deliver = vi.fn(async (_: Uint8Array) => {
      expect(ws.close).not.toHaveBeenCalled();
    });
    const refused = vi.fn(async () => {});
    await serve(
      ws as never,
      discover(root, response),
      { appSecret: "AppSecret", verificationToken: " VerifyToken ", encryptKey: "encrypt-key" },
      deliver,
      new AbortController().signal,
      refused,
    );
    expect(refused.mock.calls).toEqual([[{ messageId: "id", reason: "event_refused_" + kind }]]);
    expect(deliver).toHaveBeenCalledOnce();
    expect(JSON.parse(Buffer.from(deliver.mock.calls[0]?.[0] ?? []).toString())).toEqual({
      header: {},
      event: { text: good.event.text },
    });
    expect(
      ws.send.mock.calls
        .slice(1)
        .map(([b]) => JSON.parse(Buffer.from(decode(b).payload).toString()).code),
    ).toEqual([200, 200]);
  },
);
const control = (type: string, payload = Buffer.alloc(0), method = 0) =>
  encode({
    SeqID: 0,
    LogID: 0,
    method,
    service: 1,
    headers: [{ key: "type", value: type }],
    payload,
  });
it.each([0, 1])(
  "ignores and counts 32 unknown frames per socket, closes on 33 (method %i)",
  async (method) => {
    const unknown = control("future", Buffer.from("x"), method);
    const ws = socket([...Array(32).fill(unknown), frame(body), unknown]);
    const report = vi.fn(),
      deliver = vi.fn();
    await expect(
      serve(
        ws as never,
        discover(root, response),
        {},
        deliver,
        new AbortController().signal,
        undefined,
        report,
      ),
    ).rejects.toThrow("socket_frame_invalid");
    expect(deliver).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledTimes(33);
    expect(ws.close).toHaveBeenCalledOnce();
  },
);
it("refuses ping intervals at or above the actual network idle guard", async () => {
  const ws = { ...socket([]), guardIdleMs: 120000 };
  await expect(
    serve(ws as never, discover(root, response), {}, vi.fn(), new AbortController().signal),
  ).rejects.toThrow("socket_response_invalid");
  expect(ws.close).toHaveBeenCalledOnce();
  expect(ws.send).not.toHaveBeenCalled();
});
it.each(["timeout", "slow delivery", "new interval", "invalid interval"])(
  "handles a heartbeat with %s",
  async (mode) => {
    vi.useFakeTimers();
    try {
      let resume!: () => void, finish!: () => void;
      const delayed = new Promise<void>((r) => {
        resume = r;
      });
      const closed = new Promise<void>((r) => {
        finish = r;
      });
      const ws = {
        send: vi.fn(),
        close: vi.fn(finish),
        guardIdleMs: 3000,
        async *[Symbol.asyncIterator]() {
          if (mode === "slow delivery") yield frame(body);
          if (mode !== "timeout")
            yield control(
              "pong",
              Buffer.from(
                JSON.stringify({
                  ...ClientConfig,
                  PingInterval: mode === "invalid interval" ? 3 : mode === "new interval" ? 2 : 1,
                }),
              ),
            );
          await closed;
        },
      };
      const session = discover(root, response);
      session.policy.PingInterval = 1;
      const stop = new AbortController();
      const serving = serve(ws as never, session, {}, () => delayed, stop.signal).then(
        () => "ok",
        (e: Error) => e.message,
      );
      await vi.advanceTimersByTimeAsync(1000);
      if (mode === "timeout" || mode === "invalid interval") {
        expect(ws.close).toHaveBeenCalledOnce();
        expect(await serving).toMatch(/^socket_(frame|response)_invalid$/);
      } else {
        expect(ws.close).not.toHaveBeenCalled();
        if (mode === "new interval") {
          expect(ws.send).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1000);
        }
        expect(ws.send).toHaveBeenCalledTimes(2);
        resume();
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "slow delivery") expect(ws.send).toHaveBeenCalledTimes(3);
        stop.abort();
        expect(await serving).toBe("ok");
      }
    } finally {
      vi.useRealTimers();
    }
  },
);
function fragment(id: string, seq: number, length: number, sum = 2) {
  const part = decode(frame(Buffer.alloc(length, seq + 1), sum, seq));
  const header = part.headers.find((h) => h.key === "message_id");
  if (!header) throw new Error("Missing frame ID");
  header.value = id;
  return part;
}
it("reassembles interleaved messages and rejects a fresh sequence after the deadline", () => {
  const pending = new Fragments();
  pending.add(fragment("a", 1, 2), 1);
  pending.add(fragment("b", 0, 1), 2);
  expect(pending.add(fragment("b", 1, 1), 3)).toEqual(Buffer.from([1, 2]));
  expect(pending.add(fragment("a", 0, 1), 4)).toEqual(Buffer.from([1, 2, 2]));
  pending.add(fragment("c", 0, 1), 5);
  expect(() => pending.add(fragment("c", 1, 1), 30006)).toThrow("socket_frame_invalid");
});
it("bounds pending fragments across message IDs at 256", () => {
  const pending = new Fragments();
  for (let i = 0; i < 256; i++) pending.add(fragment(String(i), 0, 1), i);
  expect(() => pending.add(fragment("overflow", 0, 1), 300)).toThrow("socket_frame_invalid");
});
it("bounds pending bytes across message IDs at 1 MiB", () => {
  const pending = new Fragments();
  pending.add(fragment("a", 0, 524288), 1);
  pending.add(fragment("b", 1, 524288), 2);
  expect(() => pending.add(fragment("c", 0, 1), 3)).toThrow("socket_frame_invalid");
});
it("mutates valid frames by bit flips, truncation and corrupting length fields", () => {
  const valid = frame(body);
  for (let i = 0; i < valid.length; i++) {
    const flip = Buffer.from(valid);
    flip[i] = (flip[i] ?? 0) ^ (1 << (i % 8));
    const length = Buffer.from(valid);
    length.fill(255, i, Math.min(i + 5, length.length));
    for (const bytes of [flip, length, valid.subarray(0, i)]) {
      try {
        const decoded = decode(bytes);
        expect(decoded.headers.length).toBeLessThanOrEqual(64);
        expect(decoded.payload.length).toBeLessThanOrEqual(bytes.length);
      } catch (e) {
        expect((e as Error).message).toBe("socket_frame_invalid");
      }
    }
  }
});

it("never acknowledges a refused event without a durable recorder", async () => {
  const ws = socket([frame(Buffer.from("bad"))]);
  const deliver = vi.fn();
  await expect(
    serve(ws as never, discover(root, response), {}, deliver, new AbortController().signal),
  ).rejects.toThrow("socket_frame_invalid");
  expect(deliver).not.toHaveBeenCalled();
  expect(ws.close).toHaveBeenCalledOnce();
  expect(ws.send).toHaveBeenCalledTimes(1);
});

it("matches short URL credentials only as whole values and still detects embedded long or configured secrets", async () => {
  const session = discover(root, response);
  session.target.searchParams.set("device_id", "1");
  session.target.searchParams.set("access_key", "key");
  session.target.searchParams.set("ticket", "1234567890abcdef");
  const payload = (text: string) =>
    frame(Buffer.from(JSON.stringify({ header: {}, event: { text } })));
  const ws = socket(["1 keyboard", "1", "key", "echo:1234567890abcdef", "echo:cfg"].map(payload));
  const deliver = vi.fn(async (_data: Uint8Array) => {});
  const refused = vi.fn();
  await serve(
    ws as never,
    session,
    { appSecret: "cfg" },
    deliver,
    new AbortController().signal,
    refused,
  );
  expect(deliver).toHaveBeenCalledOnce();
  expect(JSON.parse(Buffer.from(deliver.mock.calls[0]?.[0] ?? []).toString())).toMatchObject({
    event: { text: "1 keyboard" },
  });
  expect(refused).toHaveBeenCalledTimes(4);
  expect(refused.mock.calls.map(([event]) => event.reason)).toEqual(
    Array(4).fill("event_refused_secret_echo"),
  );
});

it("normalizes Unicode format characters before checking credential echoes", async () => {
  const ws = socket([
    frame(Buffer.from(JSON.stringify({ header: {}, event: { text: "App\u200bSe\u2060cret" } }))),
  ]);
  const deliver = vi.fn(),
    refused = vi.fn();
  await serve(
    ws as never,
    discover(root, response),
    { appSecret: "AppSecret" },
    deliver,
    new AbortController().signal,
    refused,
  );
  expect(deliver).not.toHaveBeenCalled();
  expect(refused).toHaveBeenCalledWith({ messageId: "id", reason: "event_refused_secret_echo" });
});

it("classifies decrypted invalid JSON and undecipherable data identically", async () => {
  const key = "encrypt-secret",
    iv = Buffer.alloc(16);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), iv);
  const encrypted = Buffer.concat([iv, cipher.update("invalid json"), cipher.final()]).toString(
    "base64",
  );
  const ws = socket(
    [encrypted, "broken"].map((encrypt) => frame(Buffer.from(JSON.stringify({ encrypt })))),
  );
  const deliver = vi.fn(),
    refused = vi.fn();
  await serve(
    ws as never,
    discover(root, response),
    { encryptKey: key },
    deliver,
    new AbortController().signal,
    refused,
  );
  expect(deliver).not.toHaveBeenCalled();
  expect(refused.mock.calls.map(([event]) => event.reason)).toEqual([
    "event_refused_decrypt",
    "event_refused_decrypt",
  ]);
});

it("uses a fixed marker for IDs containing credentials in durable receipts", async () => {
  const ws = socket(
    ["first-CANARY", "second-configvalue", "safe-id"].map((id) => {
      const part = decode(frame(Buffer.from("bad")));
      part.headers = part.headers.map((h) => (h.key === "message_id" ? { ...h, value: id } : h));
      return encode(part);
    }),
  );
  const refused = vi.fn();
  await serve(
    ws as never,
    discover(root, response),
    { appSecret: "configvalue" },
    vi.fn(),
    new AbortController().signal,
    refused,
  );
  expect(refused.mock.calls.map(([event]) => event.messageId)).toEqual([
    "redacted",
    "redacted",
    "safe-id",
  ]);
});

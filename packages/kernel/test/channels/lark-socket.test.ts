import { createCipheriv, createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { decode, encode } from "../../src/channels/lark-codec.js";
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
it("refuses a vendor error without the message", () =>
  expect(() => discover(root, { code: 1, msg: url })).toThrow(/^socket_vendor_error$/));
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
it.each(["oversize", "count", "duplicate", "stale"])("closes on %s fragments", async (mode) => {
  const part = frame(body, mode === "count" ? 10000 : 2);
  const ws = socket(
    mode === "oversize" ? [Buffer.alloc(2 ** 21)] : mode === "duplicate" ? [part, part] : [part],
  );
  await expect(
    serve(ws as never, discover(root, response), {}, async () => {}, new AbortController().signal),
  ).rejects.toThrow("socket_frame_invalid");
  expect(ws.close).toHaveBeenCalledOnce();
});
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
it.each(["CANARY", "PRIVATE"])(
  "rejects echoed ticket or device ID before dispatch",
  async (secret) => {
    const ws = socket([frame(Buffer.from(JSON.stringify({ event: { text: secret } })))]);
    const deliver = vi.fn();
    await expect(
      serve(ws as never, discover(root, response), {}, deliver, new AbortController().signal),
    ).rejects.toThrow(/^socket_frame_invalid$/);
    expect(deliver).not.toHaveBeenCalled();
  },
);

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

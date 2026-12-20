import { randomUUID } from "node:crypto";
import type { ModelInfo, ModelRequest } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { ModelInputs, readModelInput } from "../../src/extensions/isolated/codecs/model-input.js";
import { chatRequest, resultRequest } from "../../src/extensions/isolated/codecs/model-request.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc-frame.js";

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

const large = { input: ["🌐".repeat(80_000)] };
const size = Buffer.byteLength(JSON.stringify(large));
const live = new AbortController().signal;
const until = () => performance.now() + 60_000;
it("preserves sibling reservations when the first ticket allocation throws", async () => {
  const budget = new CodecSinkBudget(size + 1);
  expect(budget.reserve(1)).toBe(true);
  const inputs = new ModelInputs(budget);
  const send = vi.fn();
  const failure = new Error("ticket allocation failed");
  vi.mocked(randomUUID).mockImplementationOnce(() => {
    throw failure;
  });
  await expect(inputs.dispatch(large, live, until(), send)).rejects.toBe(failure);
  expect(send).not.toHaveBeenCalled();
  expect(budget.usedBytes).toBe(1);
  await inputs.dispatch(large, live, until(), (input) =>
    readModelInput(input, async (payload) => inputs.read(payload)),
  );
  expect(budget.usedBytes).toBe(1);
  budget.release(1);
  expect(budget.usedBytes).toBe(0);
});

it("limits input reads to the issuing peer, one credit and exact offset until EOF", async () => {
  const budget = new CodecSinkBudget(size);
  const inputs = new ModelInputs(budget);
  const other = new ModelInputs(budget);
  const seen: number[] = [];
  await inputs.dispatch(large, live, until(), async (input) => {
    expect(input).toMatchObject({ bytes: size });
    expect(budget.usedBytes).toBe(size);
    await expect(other.dispatch(large, live, until(), vi.fn())).rejects.toMatchObject({
      kind: "overloaded",
    });
    const decoded = await readModelInput(input, async (payload) => {
      expect(() => other.read(payload)).toThrow(expect.objectContaining({ code: "refused" }));
      expect(() => inputs.read({ ...(payload as object), offset: 1 })).toThrow();
      const part = inputs.read(payload);
      expect(() => inputs.read(payload)).toThrow(expect.objectContaining({ code: "refused" }));
      if (part instanceof RpcByteChunk) seen.push(part.bytes.byteLength);
      return part;
    });
    expect(decoded).toEqual(large);
  });
  expect(seen).toEqual([65536, 65536, 65536, 65536, size - 4 * 65536]);
  expect(budget.usedBytes).toBe(0);
});
it.each(["abort", "skip", "throw", "expire"])("disposes an input on %s", async (mode) => {
  const budget = new CodecSinkBudget(size);
  const inputs = new ModelInputs(budget);
  const parent = new AbortController();
  let stale: unknown;
  const deadline = until();
  const now = vi.spyOn(performance, "now");
  try {
    await expect(
      inputs.dispatch(large, parent.signal, deadline, async (input) => {
        if (!("ticket" in input)) throw new Error("Expected ticket");
        const first = inputs.read({ ticket: input.ticket, offset: 0 });
        if (!(first instanceof RpcByteChunk)) throw new Error("Expected bytes");
        stale = { ticket: first.metadata, offset: first.bytes.length };
        if (mode === "abort") parent.abort();
        if (mode === "expire") now.mockReturnValue(deadline);
        if (mode === "throw") throw new Error("lane lost");
        if (mode === "abort" || mode === "expire") expect(() => inputs.read(stale)).toThrow();
      }),
    ).rejects.toMatchObject(
      mode === "abort"
        ? { kind: "aborted" }
        : mode === "expire"
          ? { kind: "timeout" }
          : mode === "throw"
            ? { message: "lane lost" }
            : { code: "invalid" },
    );
  } finally {
    now.mockRestore();
  }
  expect(() => inputs.read(stale)).toThrow(expect.objectContaining({ code: "refused" }));
  expect(budget.usedBytes).toBe(0);
});
it("requires exact bytes, a fresh ticket and explicit EOF before parsing", async () => {
  const input = { ticket: randomUUID(), bytes: 2 };
  for (const part of [
    { done: true },
    new RpcByteChunk(input.ticket, Buffer.from("{}")),
    new RpcByteChunk(randomUUID(), Buffer.from("[1]")),
    new RpcByteChunk(randomUUID(), Buffer.from("{")),
  ]) {
    const read = vi.fn().mockResolvedValueOnce(part).mockResolvedValue({ done: true });
    await expect(readModelInput(input, read)).rejects.toMatchObject({ code: "invalid" });
  }
});
it("keeps small inputs inline and rejects oversized inputs before dispatch", async () => {
  const inputs = new ModelInputs(new CodecSinkBudget(1));
  const read = vi.fn();
  const send = vi.fn((v: unknown) => readModelInput(v, read));
  await expect(inputs.dispatch({ model: "small" }, live, until(), send)).resolves.toEqual({
    model: "small",
  });
  await expect(inputs.dispatch(Array(140).fill(large), live, until(), send)).rejects.toMatchObject({
    kind: "invalid_request",
  });
  expect(send).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

const info: ModelInfo = {
  id: "chat",
  displayName: "Chat",
  contextWindow: 8192,
  maxOutputTokens: 1024,
  parameters: [],
  capabilities: { vision: true, tools: false, reasoning: false, midConversationSystem: false },
};
function dispatch() {
  return {
    inputs: new ModelInputs(new CodecSinkBudget()),
    signal: live,
    deadline: until(),
    send: vi.fn(),
  };
}
it.each(["ref", "budget", "vision", "encoding"])(
  "rejects unservable media before invoking the child (%s)",
  async (problem) => {
    const target = dispatch();
    const request: ModelRequest = {
      model: info.id,
      system: [],
      tools: [],
      params: {},
      maxOutputTokens: 100,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              mediaType: "image/png",
              source:
                problem === "ref"
                  ? { kind: "ref", fileId: randomUUID() }
                  : { kind: "base64", data: problem === "encoding" ? "AB==" : "AAAA" },
            },
          ],
        },
      ],
    };
    const chat = chatRequest(
      request,
      { ...info, capabilities: { ...info.capabilities, vision: problem !== "vision" } },
      problem === "budget" ? 2 : 3,
      5000,
      target,
    );
    await expect(chat.next()).rejects.toMatchObject({ kind: "invalid_request" });
    expect(target.send).not.toHaveBeenCalled();
  },
);
it.each([11, Number.NaN, -1, 0.5])(
  "checks every input before dispatch even if aggregate usage would fit (%s)",
  async (tokens) => {
    const target = dispatch();
    const count = vi.fn((_model: string, text: string) => (text === "second" ? tokens : 1));
    await expect(
      resultRequest(
        {
          method: "embed",
          request: { model: "emb", input: ["first", "second"] },
          info: { maxBatch: 2, maxInputTokens: 10, dimensions: [2], defaultDimensions: 2 },
        },
        count,
        target,
      ),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    expect(count.mock.calls).toEqual([
      ["emb", "first"],
      ["emb", "second"],
    ]);
    expect(target.send).not.toHaveBeenCalled();
  },
);

it("logs a malformed listing once without its contents", async () => {
  const warn = vi.fn();
  const diagnostic = {
    log: { warn },
    plugin: "fixture",
    orgId: undefined,
    operation: "list",
  } as const;
  await expect(
    resultRequest({ method: "listModels" }, () => 0, {
      ...dispatch(),
      diagnostic,
      async send(_input, _signal, stream) {
        return stream?.decode({ type: "item", index: 0, value: { id: "sk-private" } });
      },
    }),
  ).rejects.toMatchObject({ kind: "server" });
  expect(warn.mock.calls).toStrictEqual([
    [
      "Isolated model call failed",
      {
        plugin: "fixture",
        orgId: null,
        operation: "list",
        stage: "decode",
        reason: "invalid_record",
        kind: "server",
      },
    ],
  ]);
});

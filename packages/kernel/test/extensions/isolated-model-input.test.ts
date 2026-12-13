import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { ModelInputs, readModelInput } from "../../src/extensions/isolated/codecs/model-input.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc-frame.js";

const large = { input: ["🌐".repeat(80_000)] };
const size = Buffer.byteLength(JSON.stringify(large));
const live = new AbortController().signal;
const until = () => performance.now() + 60_000;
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

import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import {
  type DeviceProvider,
  DeviceRequestNotSentError,
  deviceExecTag,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { createHeldOperations } from "../../src/sandbox/held-operations.js";
import { killTag } from "../../src/sandbox/operation-revoke.js";
import {
  guardProviderConnection,
  providerConnectionFailure,
  SandboxProviderUnreachableError,
} from "../../src/sandbox/unreachable.js";

const tag = deviceExecTag(Date.now(), randomUUID());
const h = { id: "original" };
const rules = { writeRoots: ["/work"], publicNetwork: "open" as const, privateHosts: [] };
const actor = { accountId: "owner", conversationId: "root" };
const start = { command: "true", cwd: "/work", timeoutMs: 1000, maxOutputBytes: 1000 };

it("dispatches only the kernel's actor, rules and UUIDv7 tag and releases abort listeners", async () => {
  const held = new AbortController(),
    run = new AbortController();
  const exec = vi.fn(async () => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    truncated: false,
  }));
  const startBackground = vi.fn(async () => ({ startedAt: new Date().toISOString() }));
  const provider = createHeldOperations(
    { exec, startBackground } as unknown as DeviceProvider,
    h,
    held.signal,
    async (_method, _input, invoke) => invoke({ rules, actor, tag }, held.signal),
  );
  await provider.exec(h, { ...start, signal: run.signal });
  await provider.backgroundStart?.(h, {
    ...start,
    signal: run.signal,
    taskId: "bt_aaaaaa",
    outputPath: "/work/.capybara/tasks/bt_aaaaaa.out",
    retainUntilMs: Date.now() + 10000,
  });
  expect(exec).toHaveBeenCalledWith(h, { ...start, rules, actor, tag }, expect.any(AbortSignal));
  expect(startBackground).toHaveBeenCalledWith(
    h,
    expect.objectContaining({
      rules,
      actor,
      tag,
      background: expect.objectContaining({ taskId: "bt_aaaaaa" }),
    }),
    expect.any(AbortSignal),
  );
  for (const sig of [held.signal, run.signal])
    expect(getEventListeners(sig, "abort")).toHaveLength(0);
  expect("kill" in provider).toBe(false);
});
it.each([
  { killed: [tag], stopped: [] },
  { killed: ["other"], stopped: [tag] },
  { killed: [], stopped: [tag, "other"] },
  { killed: [], stopped: Array(1001).fill(tag) },
])("rejects incomplete or foreign stop receipts", async (receipt) => {
  await expect(
    killTag({ kill: async () => receipt }, h, tag, new AbortController().signal),
  ).rejects.toThrow();
});
it("a retried unseen tombstone counts as a durable stop", async () => {
  await killTag(
    { kill: async () => ({ killed: [], stopped: [tag] }) },
    h,
    tag,
    new AbortController().signal,
  );
});
it("distinguishes transport loss from a definite pre-dispatch refusal", async () => {
  const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  for (const error of [
    new DeviceRequestNotSentError("not sent"),
    new SandboxScopeDeniedError("denied", { cause: refused }),
    new SandboxOperationOutcomeUnknownError("unknown", { cause: refused }),
  ]) {
    expect(providerConnectionFailure(error)).toBeUndefined();
  }
  const provider = guardProviderConnection({
    async kill() {
      throw refused;
    },
  });
  await expect(provider.kill()).rejects.toBeInstanceOf(SandboxProviderUnreachableError);
});

import { readerOf } from "../../src/background/managed.js";

const ref = { instanceId: h.id, tag, startedAt: null };
it("reads UTF-8 output by byte position, using one retained snapshot", async () => {
  const backgroundTail = vi
    .fn()
    .mockResolvedValueOnce({ stdout: "中", stderr: "", nextByte: 3, truncated: false })
    .mockResolvedValueOnce({ stdout: "", stderr: "🙂", nextByte: 7, truncated: false })
    .mockResolvedValueOnce({ stdout: "", stderr: "", nextByte: 7, truncated: false });
  const read = readerOf(
    { backgroundTail, backgroundStatus: vi.fn(), kill: vi.fn() },
    h,
    ref,
    new AbortController().signal,
  );
  expect(await read(3, 4)).toEqual({
    data: Buffer.from("🙂"),
    offset: 3,
    nextOffset: 7,
    totalBytes: 7,
    truncated: false,
  });
  expect(await read(0, 3)).toMatchObject({ data: Buffer.from("中") });
  expect(backgroundTail.mock.calls.map(([, r]) => r.fromByte)).toEqual([0, 3, 7]);
});
it("does not advance a cursor on an inconsistent byte count or expired output", async () => {
  const backgroundTail = vi
    .fn()
    .mockResolvedValueOnce({ stdout: "中", stderr: "", nextByte: 1, truncated: false })
    .mockResolvedValueOnce({ stdout: "", stderr: "", nextByte: 0, truncated: false });
  const read = readerOf(
    { backgroundTail, backgroundStatus: async () => ({ state: "too_old" }), kill: vi.fn() },
    h,
    ref,
    new AbortController().signal,
  );
  await expect(read(0, 4)).rejects.toThrow();
  await expect(read(0, 4)).rejects.toMatchObject({ reason: "expired" });
});

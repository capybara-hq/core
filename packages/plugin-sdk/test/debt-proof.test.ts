import { expect, it, vi } from "vitest";
import {
  type DebtWork,
  debtProofBytes,
  parseDialInKernelFrame,
  parseDialInMachineFrame,
} from "../src/index.js";

const attempt = "00000000-0000-4000-8000-000000000001";
const machineId = "00000000-0000-4000-8000-000000000002";
const newMachineId = "00000000-0000-4000-8000-000000000003";
const bootId = "abcdef00-0000-4000-8000-000000000004";
const currentBootId = bootId.toUpperCase();
const tag = { tag: "00000000-0000-7000-8000-000000000005" };
const host = { service: "ext.agent", placementId: "p" };
const tree = { ...host, treeId: "t" };
const challenge = {
  type: "debt.settle" as const,
  attempt,
  machineId,
  newMachineId,
  bootId,
  currentBootId,
  work: [tag, tree, host],
};
const exact = {
  type: "debt.settled" as const,
  ok: true as const,
  attempt,
  machineId,
  mode: "exact" as const,
  bootId: currentBootId,
  work: [tag, host],
};
const receipt = { ...exact, proof: "ab".repeat(64) };
const cap = 1 << 20;
const hello = (debtOrigins: string[]) => ({
  type: "hello",
  protocol: "capybara-device/10",
  programRunId: "run",
  program: { version: "1", os: "linux", arch: "arm", debtOrigins },
  transport: { maxFrameBytes: 4096 },
  body: {},
});
it("fixes UTF-8 proof bytes for a noncontiguous subset and a changed boot", () => {
  const bytes = debtProofBytes(challenge, exact);
  expect(bytes).toEqual(
    new TextEncoder().encode(
      '["capybara-device/10/debt.settled","00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002","00000000-0000-4000-8000-000000000003","abcdef00-0000-4000-8000-000000000004","ABCDEF00-0000-4000-8000-000000000004",["[\\"00000000-0000-7000-8000-000000000005\\"]","[\\"ext.agent\\",\\"p\\",\\"t\\"]","[\\"ext.agent\\",\\"p\\",null]"],"exact","ABCDEF00-0000-4000-8000-000000000004",["[\\"00000000-0000-7000-8000-000000000005\\"]","[\\"ext.agent\\",\\"p\\",null]"]]',
    ),
  );
  expect(
    debtProofBytes({ ...challenge, work: [tag, { ...tree, treeId: "other" }, host] }, exact),
  ).not.toEqual(bytes);
  const reboot = debtProofBytes(
    { ...challenge, currentBootId: attempt, work: [] },
    { ...exact, mode: "reboot", bootId: attempt, work: [] },
  );
  expect(reboot).toEqual(
    new TextEncoder().encode(
      '["capybara-device/10/debt.settled","00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002","00000000-0000-4000-8000-000000000003","abcdef00-0000-4000-8000-000000000004","00000000-0000-4000-8000-000000000001",[],"reboot","00000000-0000-4000-8000-000000000001",[]]',
    ),
  );
});
it("checks negotiated byte limits in both directions", () => {
  for (const [frame, read] of [
    [challenge, parseDialInKernelFrame],
    [receipt, parseDialInMachineFrame],
  ] as const) {
    const raw = JSON.stringify(frame);
    expect(read(raw, Buffer.byteLength(raw))).toEqual(frame);
    expect(() => read(raw, Buffer.byteLength(raw) - 1)).toThrow();
  }
});
it("accepts exactly 16 origin hints and 4096 distinct work items", () => {
  const origins = Array.from({ length: 16 }, (_, i) => machineId.slice(0, -1) + i.toString(16));
  const work = Array.from({ length: 4096 }, (_, i) => ({ ...host, placementId: String(i) }));
  expect(parseDialInMachineFrame(JSON.stringify(hello(origins)), cap)).toEqual(hello(origins));
  expect(parseDialInKernelFrame(JSON.stringify({ ...challenge, work }), cap)).toEqual({
    ...challenge,
    work,
  });
  expect(parseDialInMachineFrame(JSON.stringify({ ...receipt, work }), cap)).toEqual({
    ...receipt,
    work,
  });
});
it("refuses oversized lists before reading even their first member", () => {
  const read = vi.fn(() => {
    throw new Error("unexpected member read");
  });
  const oversized = <T>(n: number): T[] => Object.defineProperty(new Array<T>(n), 0, { get: read });
  const work = oversized<DebtWork>(4097);
  expect(() => debtProofBytes({ ...challenge, work }, exact)).toThrow();
  expect(() => debtProofBytes(challenge, { ...exact, work })).toThrow();
  for (const [frame, parse] of [
    [hello(oversized<string>(17)), parseDialInMachineFrame],
    [{ ...receipt, work }, parseDialInMachineFrame],
    [{ ...challenge, work }, parseDialInKernelFrame],
  ] as const) {
    const json = vi.spyOn(JSON, "parse").mockReturnValueOnce(frame);
    try {
      expect(() => parse("{}", cap)).toThrow();
    } finally {
      json.mockRestore();
    }
  }
  expect(read).not.toHaveBeenCalled();
});

it("rejects ambiguous exits and replay across enrollments or challenges", () => {
  for (const work of [[], [host, tag], [tag, tag], [{ ...host, placementId: "foreign" }]]) {
    expect(() => debtProofBytes(challenge, { ...exact, work })).toThrow();
  }
  for (const mismatch of [{ attempt: machineId }, { machineId: newMachineId }, { bootId: attempt }])
    expect(() => debtProofBytes(challenge, { ...exact, ...mismatch })).toThrow();
  for (const mismatch of [{ currentBootId: attempt }, { newMachineId: machineId }])
    expect(() => debtProofBytes({ ...challenge, ...mismatch }, exact)).toThrow();
  for (const invalid of [
    { proof: undefined },
    { proof: "ab" },
    { ok: false },
    { mode: "reboot" },
    { work: [tag, tag] },
    { work: [] },
  ])
    expect(() =>
      parseDialInMachineFrame(JSON.stringify({ ...receipt, ...invalid }), cap),
    ).toThrow();
  const denied = { type: "debt.settled", attempt, machineId, ok: false };
  expect(parseDialInMachineFrame(JSON.stringify(denied), cap)).toEqual(denied);
  const duplicate = JSON.stringify(receipt).replace('"tag":', '"tag":"unknown","tag":');
  expect(() => parseDialInMachineFrame(duplicate, cap)).toThrow();
});

import { describe, expect, it } from "vitest";
import { DialInProtocolError as EnvelopeError } from "../src/dial-in.js";
import {
  DialInProtocolError,
  decodeDialInStreamData,
  encodeDialInStreamData,
  encodeLocalObservationKernelFrame as kernel,
  type LocalObservationKernelFrame,
  type LocalObservationMachineFrame,
  localObservationMaxRows,
  encodeLocalObservationMachineFrame as machine,
  decodeLocalObservationKernelFrame as readKernel,
  decodeLocalObservationMachineFrame as readMachine,
} from "../src/index.js";

const cap = 8192;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const common = { generation: 0x01020304, incarnation: id(1) };
const retire = { ...common, type: "retire" } as const;
const register = {
  ...common,
  type: "register",
  placementId: id(2),
  digest: `sha256:${"ab".repeat(32)}`,
} as const;
const sample = { ...common, challenge: id(3) };
const report = (n: number) => ({
  ...sample,
  type: "report" as const,
  seq: 0xffffffff,
  rows: Array.from({ length: n }, (_, i) => ({
    treeId: id(i),
    state: (["running", "idle", "withdrawn"] as const)[i % 3] ?? "idle",
  })),
});
const challenge = (n: number) => ({
  ...sample,
  type: "challenge" as const,
  index: 7,
  total: 8,
  treeIds: Array.from({ length: n }, (_, i) => id(i)),
});
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const uuid = (n: number) => id(n).replaceAll("-", "");
describe("local observation v1", () => {
  it("shares the public dial-in error constructor across both observation decoders", () => {
    expect(DialInProtocolError).toBe(EnvelopeError);
    for (const decode of [readKernel, readMachine]) {
      expect(() => decode(new Uint8Array(), cap)).toThrow(EnvelopeError);
    }
  });
  it("fixes big endian field order, UUID and state codes", () => {
    const base = `01020304${uuid(1)}`;
    expect(hex(machine(register, cap))).toBe(`020101${base}${uuid(2)}${"ab".repeat(32)}`);
    expect(hex(machine(retire, cap))).toBe(`020102${base}`);
    expect(hex(machine({ ...report(3), seq: 0x10203040 }, cap))).toBe(
      `020103${base}${uuid(3)}1020304003${uuid(0)}01${uuid(1)}02${uuid(2)}03`,
    );
    expect(hex(kernel(challenge(1), cap))).toBe(`020104${base}${uuid(3)}070801${uuid(0)}`);
  });
  it("round trips only in the intended direction, including offset views", () => {
    for (const frame of [register, retire, report(1), report(64)]) {
      const bytes = machine(frame, cap);
      expect(readMachine(Buffer.concat([Buffer.alloc(5), bytes]).subarray(5), cap)).toEqual(frame);
      expect(() => readKernel(bytes, cap)).toThrow(DialInProtocolError);
      expect(() => decodeDialInStreamData(bytes)).toThrow(DialInProtocolError);
    }
    for (const n of [1, 64]) {
      const frame = challenge(n);
      const bytes = kernel(frame, cap);
      expect(readKernel(bytes, cap)).toEqual(frame);
      expect(() => readMachine(bytes, cap)).toThrow(DialInProtocolError);
    }
    const stream = encodeDialInStreamData("abc", new Uint8Array(80));
    expect(() => readMachine(stream, cap)).toThrow(DialInProtocolError);
    expect(() => readKernel(stream, cap)).toThrow(DialInProtocolError);
  });
  it("sizes both directions to fit the negotiated frame budget including headers", () => {
    for (const [limit, n] of [
      [60, 0],
      [61, 1],
      [1024, 57],
      [1030, 58],
      [1132, 64],
      [16384, 64],
    ] as const) {
      expect(localObservationMaxRows(limit)).toBe(n);
      if (n > 0) {
        expect(machine(report(n), limit)).toHaveLength(44 + 17 * n);
        expect(kernel(challenge(n), limit)).toHaveLength(42 + 16 * n);
      }
      expect(() => machine(report(n + 1), limit)).toThrow(DialInProtocolError);
      expect(() => kernel(challenge(n + 1), limit)).toThrow(DialInProtocolError);
    }
    expect(() => readMachine(machine(report(58), cap), 1024)).toThrow(DialInProtocolError);
    expect(() => readKernel(kernel(challenge(58), cap), 1024)).toThrow(DialInProtocolError);
    for (const limit of [70, NaN, Infinity, -1, 71.5]) {
      expect(() => machine(register, limit)).toThrow(DialInProtocolError);
      expect(() => readMachine(machine(register, cap), limit)).toThrow(DialInProtocolError);
    }
  });
  it("rejects invalid or extra fields before serialization", () => {
    for (const frame of [
      challenge(1),
      { ...retire, type: "unknown" },
      { ...report(1), clock: 123 },
      ...[0, -1, 0x100000000, 1.2, NaN].flatMap((n) => [
        { ...retire, generation: n },
        { ...report(1), seq: n },
      ]),
      { ...register, digest: `sha256:${"AB".repeat(32)}` },
      { ...register, digest: "sha256:ff" },
      { ...register, placementId: id(3).replace("-4", "-1") },
      { ...retire, incarnation: id(2).replace("-8", "-c") },
      { ...report(1), challenge: id(2).replace("-8", "-A") },
      report(0),
      { ...report(1), rows: [{ treeId: id(1), state: "ended" }] },
      { ...report(1), rows: [...report(1).rows, ...report(1).rows] },
      { ...report(1), rows: new Array(1000000) },
    ]) {
      expect(() => machine(frame as LocalObservationMachineFrame, cap)).toThrow(
        DialInProtocolError,
      );
    }
    for (const frame of [
      retire,
      challenge(0),
      { ...challenge(1), treeIds: [id(0), id(0)] },
      { ...challenge(1), index: 8 },
      { ...challenge(1), index: -1 },
      { ...challenge(1), index: 1.5 },
      { ...challenge(1), total: 9 },
    ]) {
      expect(() => kernel(frame as LocalObservationKernelFrame, cap)).toThrow(DialInProtocolError);
    }
  });
  it("rejects malformed frames as a whole", () => {
    for (const [bytes, read] of [
      [machine(retire, cap), readMachine],
      [machine(register, cap), readMachine],
      [machine(report(2), cap), readMachine],
      [kernel(challenge(2), cap), readKernel],
    ] as const) {
      for (let i = 0; i < bytes.length; i++)
        expect(() => read(bytes.subarray(0, i), cap)).toThrow(DialInProtocolError);
      for (const trailing of [1, 8192])
        expect(() => read(Buffer.concat([bytes, Buffer.alloc(trailing)]), 16384)).toThrow(
          DialInProtocolError,
        );
      for (const i of [0, 1, 2, 13, 15]) {
        const bad = Buffer.from(bytes);
        bad[i] = 255;
        expect(() => read(bad, cap)).toThrow(DialInProtocolError);
      }
      const zero = Buffer.from(bytes).fill(0, 3, 7);
      expect(() => read(zero, cap)).toThrow(DialInProtocolError);
    }
    for (const [start, end] of [
      [39, 43],
      [43, 44],
      [60, 61],
      [76, 77],
      [29, 30],
    ] as const)
      expect(() =>
        readMachine(Buffer.from(machine(report(2), cap)).fill(0, start, end), cap),
      ).toThrow(DialInProtocolError);
    for (const [offset, value] of [
      [39, 8],
      [40, 0],
      [40, 9],
      [41, 65],
      [73, 0],
    ] as const)
      expect(() =>
        readKernel(Buffer.from(kernel(challenge(2), cap)).fill(value, offset, offset + 1), cap),
      ).toThrow(DialInProtocolError);
  });
});

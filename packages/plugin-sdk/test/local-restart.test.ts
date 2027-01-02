import { describe, expect, it } from "vitest";
import { parseDeviceFrame } from "../src/device-protocol.js";
import { parseDialInKernelFrame, parseDialInMachineFrame } from "../src/dial-in.js";
import {
  LOCAL_RESTART_MAX_FRAME_BYTES as cap,
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
  type LocalRestartEvidence,
  offersLocalRestartV1,
  localRestartProofBytes as proofBytes,
  decodeLocalRestartKernelFrame as readK,
  decodeLocalRestartMachineFrame as readM,
  encodeLocalRestartKernelFrame as writeK,
  encodeLocalRestartMachineFrame as writeM,
} from "../src/local-restart.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const pin = "b".repeat(64);
const proof = "a".repeat(128);
const now = 1_800_000_000_000;
const scope = {
  sequence: 1,
  snapshotId: uuid(1),
  orgId: "org",
  deviceId: "device",
  ownerId: "owner",
  epoch: "epoch",
  scopeDigest: "d".repeat(64),
  expiresAt: now + 86400000,
};
const work = {
  service: "local-agents.agents",
  placementId: "placement",
  generation: 1,
  digest: `sha256:${"2".repeat(64)}`,
  entry: "目录/start.js",
  treeIds: ["a", "b", "c"],
} as const;
const identity = {
  scope,
  machineId: uuid(2),
  bootId: uuid(3),
  connectionId: uuid(4),
  attempt: uuid(5),
  nonce: uuid(6),
};
const base = {
  ...identity,
  type: "restart.challenge",
  issuedAt: now,
  deadline: now + 15000,
} as const;
const prepare = { ...base, phase: "prepare", work } as const;
const observe = { ...base, phase: "observe", observedBootId: uuid(7) } as const;
const confirm = { ...observe, phase: "confirm", reviewId: uuid(8) } as const;
const deliver = { ...observe, phase: "deliver", decisionId: uuid(9), work } as const;
const finish = { ...deliver, phase: "finish" } as const;
const cancel = {
  type: "restart.cancel",
  scope,
  machineId: identity.machineId,
  connectionId: identity.connectionId,
} as const;
const prepared = { ...identity, type: "restart.proof", phase: "prepare" } as const;
const observed = { ...prepared, phase: "observe", observedBootId: observe.observedBootId } as const;
const confirmed = { ...observed, phase: "confirm", reviewId: confirm.reviewId } as const;
const progress = {
  ...observed,
  type: "restart.receipt",
  phase: "deliver",
  decisionId: deliver.decisionId,
  treeIds: ["a", "c"],
  status: "progress",
} as const;
const complete = { ...progress, treeIds: work.treeIds, status: "complete" } as const;
const finished = { ...complete, phase: "finish", status: "finished" } as const;
const refused = { type: "restart.refused", attempt: base.attempt, reason: "unavailable" } as const;
const pairs: [LocalRestartChallenge, LocalRestartEvidence][] = [
  [prepare, prepared],
  [observe, observed],
  [confirm, confirmed],
  [deliver, progress],
  [deliver, complete],
  [finish, finished],
];
const bytes = (x: unknown) => Buffer.from(JSON.stringify(x));

describe("local restart contract", () => {
  it("round trips only the declared direction and keeps generic paths closed", () => {
    for (const f of [prepare, observe, confirm, deliver, finish, cancel]) {
      const wire = writeK(f, cap);
      expect(readK(wire, cap)).toEqual(f);
      expect(() => readM(wire, cap)).toThrow();
      expect(() => parseDialInKernelFrame(JSON.stringify(f), cap)).toThrow();
      expect(() => parseDeviceFrame({ op: f.type, args: f }, "req")).toThrow();
    }
    for (const f of [refused, ...pairs.map(([, e]) => ({ ...e, proof }))]) {
      const wire = writeM(f, cap);
      expect(readM(wire, cap)).toEqual(f);
      expect(() => readK(wire, cap)).toThrow();
      expect(() => parseDialInMachineFrame(JSON.stringify(f), cap)).toThrow();
    }
  });
  it("rejects malformed, phase-inappropriate and private fields", () => {
    for (const f of [
      { ...base, type: "debt.settle" },
      { ...observe, work },
      { ...observe, reviewId: confirm.reviewId },
      { ...confirm, reviewId: null },
      { ...deliver, decisionId: "" },
      { ...prepare, observedBootId: uuid(10) },
      { ...finish, observedBootId: identity.bootId },
      { ...cancel, work },
      { ...prepare, bootId: uuid(10).toUpperCase() },
      { ...observe, observedBootId: uuid(10).replace("-4", "-7") },
      { ...prepare, scope: { ...scope, sequence: 0 } },
      { ...prepare, scope: { ...scope, scopeDigest: "d".repeat(63) } },
      { ...prepare, scope: { ...scope, ownerId: "/" } },
      { ...prepare, scope: { ...scope, snapshotId: "x" } },
      { ...prepare, machineId: "m" },
      ...[
        { service: "other" },
        { generation: 0 },
        { placementId: "../p" },
        { digest: pin },
        { fingerprint: pin },
        { token: "x" },
        ...[
          "../x",
          "/x",
          "x/",
          "x//y",
          "x\\y",
          "x/./y",
          "\u202eabc",
          "\ud800",
          "x".repeat(513),
        ].map((entry) => ({ entry })),
        ...[[], ["a", "a"], ["a", "c", "b"], [" "], ["a".repeat(129)]].map((treeIds) => ({
          treeIds,
        })),
      ].map((fields) => ({ ...prepare, work: { ...work, ...fields } })),
    ]) {
      expect(() => readK(bytes(f), cap)).toThrow();
      expect(() => writeK(f, cap)).toThrow();
    }
    for (const f of [
      { ...prepared, proof: "bad" },
      prepared,
      { ...progress, proof, treeIds: [] },
      { ...complete, proof, treeIds: ["b", "a"] },
      { ...progress, proof, status: "finished" },
      { ...finished, proof, status: "complete" },
      { ...refused, proof },
      { ...refused, reason: "private details" },
      { ...confirmed, proof, work },
      { ...observed, proof, observedBootId: observed.bootId },
    ]) {
      expect(() => readM(bytes(f), cap)).toThrow();
      expect(() => writeM(f, cap)).toThrow();
    }
  });
  it("refuses duplicates at every depth, invalid UTF-8, BOM and extra data", () => {
    for (const [value, decode] of [
      [prepare, readK],
      [{ ...complete, proof }, readM],
    ] as const) {
      const text = JSON.stringify(value);
      for (const data of [
        Buffer.from(text.replace('{"', '{"type":"x","')),
        Buffer.from(text.replace('"scope":{', '"scope":{"\\u0065poch":"x",')),
        Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(text)]),
        Buffer.concat([Buffer.from(text), Buffer.from([255])]),
        Buffer.from(`${text}{}`),
      ]) {
        expect(() => decode(data, cap)).toThrow();
      }
    }
    expect(() =>
      readK(
        Buffer.from(JSON.stringify(prepare).replace('"work":{', '"work":{"service":"other",')),
        cap,
      ),
    ).toThrow();
  });
  it("rejects number spellings that lose information before validation", () => {
    const packet = JSON.stringify(prepare);
    for (const n of ["1.0000000000000001", "100000000000000001e-17"]) {
      expect(() =>
        readK(Buffer.from(packet.replace('"sequence":1', `"sequence":${n}`)), cap),
      ).toThrow();
    }
  });

  it("pins the versioned proof transcript independently of object property order", () => {
    const prefix = "capybara-device/10/localRestartV1";
    const echo = [
      [
        `${prefix}/scope`,
        uuid(1),
        1,
        "org",
        "device",
        "owner",
        "epoch",
        scope.scopeDigest,
        scope.expiresAt,
      ],
      uuid(2),
      uuid(3),
      uuid(4),
      uuid(5),
      uuid(6),
    ];
    const expected = [
      `${prefix}/deliver`,
      pin,
      [
        "gateway-to-device",
        "restart.challenge",
        "deliver",
        ...echo,
        now,
        now + 15000,
        uuid(7),
        null,
        uuid(9),
        ["local-agents.agents", "placement", 1, work.digest, "目录/start.js", ["a", "b", "c"]],
      ],
      [
        "device-to-gateway",
        "restart.receipt",
        "deliver",
        ...echo,
        uuid(7),
        null,
        [uuid(9), "progress", ["a", "c"]],
      ],
    ];
    expect(Buffer.from(proofBytes(deliver, progress, pin))).toEqual(bytes(expected));
  });

  it("checks the entire UTF-8 envelope and the future finish before accepting a preparation", () => {
    expect(cap).toBe(512 * 1024);
    const wire = writeK(deliver, cap);
    expect(wire.length).toBeGreaterThan(JSON.stringify(deliver).length);
    expect(readK(wire, wire.length)).toEqual(deliver);
    for (const max of [wire.length - 1, 0, -1, Infinity, NaN, wire.length + 0.5]) {
      expect(() => writeK(deliver, max)).toThrow();
      expect(() => readK(wire, max)).toThrow();
    }
    const prep = writeK(prepare, cap);
    expect(() => writeK(prepare, prep.length)).toThrow();
    expect(() => readK(prep, prep.length)).toThrow();
    const response = writeM({ ...finished, proof }, cap);
    expect(() => writeM({ ...finished, proof }, response.length - 1)).toThrow();
    expect(() => readM(response, response.length - 1)).toThrow();
    const padded = Buffer.concat([bytes(refused), Buffer.alloc(cap, 32)]);
    expect(() => readM(padded, padded.length)).toThrow();
    const ids = (length: number, width: number) =>
      Array.from({ length }, (_, i) => String(i).padStart(width, "0"));
    for (const treeIds of [ids(4097, 4), ids(4096, 128)]) {
      expect(() => writeK({ ...prepare, work: { ...work, treeIds } }, cap * 2)).toThrow();
      expect(() => writeM({ ...complete, treeIds, proof }, cap * 2)).toThrow();
    }
    expect(() =>
      writeK({ ...prepare, work: { ...work, treeIds: ids(4096, 4) } }, cap),
    ).not.toThrow();
  });
  it("cannot collapse non-data members during encoding", () => {
    let invoked = false;
    const trees = Object.defineProperty(["a"], 0, {
      get() {
        invoked = true;
        return "a";
      },
    });
    for (const treeIds of [
      trees,
      Object.assign(Array(3), { 0: "a", 2: "b" }),
      Object.assign(["a"], { private: "x" }),
    ]) {
      expect(() => writeK({ ...prepare, work: { ...work, treeIds } }, cap)).toThrow();
    }
    expect(() => writeK({ ...prepare, extra: undefined }, cap)).toThrow();
    expect(() => writeK({ ...prepare, [Symbol()]: 1 }, cap)).toThrow();
    expect(invoked).toBe(false);
  });
  it("bounds both clocks and uses fresh challenges after commitment", () => {
    for (const [challenge] of pairs) {
      expect(isLocalRestartChallengeCurrent(challenge, now)).toBe(true);
      for (const at of [now - 1, base.deadline, Infinity, NaN, now + 0.5])
        expect(isLocalRestartChallengeCurrent(challenge, at)).toBe(false);
      for (const deadline of [now, now + 15001, now + 0.5])
        expect(() => writeK({ ...challenge, deadline }, cap)).toThrow();
    }
    const expired = { ...scope, expiresAt: now };
    for (const f of [prepare, observe, confirm])
      expect(() => writeK({ ...f, scope: expired }, cap)).toThrow();
    for (const f of [deliver, finish])
      expect(isLocalRestartChallengeCurrent({ ...f, scope: expired }, now)).toBe(true);
    expect(() =>
      writeK({ ...prepare, scope: { ...scope, expiresAt: scope.expiresAt + 1 } }, cap),
    ).toThrow();
    expect(() =>
      writeK({ ...confirm, scope: { ...scope, expiresAt: base.deadline - 1 } }, cap),
    ).toThrow();
  });
  it("binds stable ordered projections, deadline, review, pin, nonce and both directions", () => {
    const seen = new Set<string>();
    for (const [challenge, evidence] of pairs) {
      const raw = proofBytes(challenge, evidence, pin);
      const signed = readM(writeM({ ...evidence, proof }, cap), cap);
      if (signed.type === "restart.refused") throw Error();
      expect(proofBytes(readChallenge(challenge), signed, pin)).toEqual(raw);
      const reversed = Object.fromEntries(
        Object.entries(challenge).reverse(),
      ) as LocalRestartChallenge;
      expect(proofBytes(reversed, evidence, pin)).toEqual(raw);
      expect(proofBytes(challenge, evidence, "c".repeat(64))).not.toEqual(raw);
      expect(proofBytes({ ...challenge, deadline: now + 1 }, evidence, pin)).not.toEqual(raw);
      seen.add(Buffer.from(raw).toString());
    }
    expect(seen.size).toBe(pairs.length);
    const baseline = proofBytes(prepare, prepared, pin);
    expect(
      proofBytes({ ...prepare, work: { ...work, treeIds: ["a", "b", "d"] } }, prepared, pin),
    ).not.toEqual(baseline);
    expect(() => proofBytes(prepare, prepared, "bad")).toThrow();
    expect(() => proofBytes(prepare, observed, pin)).toThrow();
    expect(() => proofBytes(confirm, { ...confirmed, reviewId: uuid(22) }, pin)).toThrow();
    expect(() =>
      proofBytes(
        prepare,
        { ...prepared, type: "debt.settled" } as unknown as LocalRestartEvidence,
        pin,
      ),
    ).toThrow();
    for (const fields of [
      { attempt: uuid(21) },
      { connectionId: uuid(21) },
      { scope: { ...scope, sequence: 2 } },
      { machineId: uuid(21) },
      { nonce: uuid(21) },
      { bootId: uuid(21) },
      { observedBootId: uuid(21) },
      { decisionId: uuid(21) },
    ])
      expect(() => proofBytes(deliver, { ...complete, ...fields }, pin)).toThrow();
  });
  it("requires an exact ordered subset or the full set at completion", () => {
    expect(() => proofBytes(deliver, { ...progress, treeIds: ["a", "d"] }, pin)).toThrow();
    expect(() => proofBytes(deliver, { ...complete, treeIds: ["a", "c"] }, pin)).toThrow();
    expect(() => proofBytes(finish, { ...finished, treeIds: ["a", "b", "d"] }, pin)).toThrow();
    expect(() => proofBytes(finish, complete, pin)).toThrow();
    expect(() => proofBytes(deliver, finished, pin)).toThrow();
  });
});
function readChallenge(value: LocalRestartChallenge) {
  const parsed = readK(writeK(value, cap), cap);
  if (parsed.type !== "restart.challenge") throw Error();
  return parsed;
}

it("accepts only an opted-in local macOS hello", () => {
  const features = ["hostServices", "localRestartV1Placement"];
  const consent = { epoch: "epoch", revision: 1, outsideSandbox: false, hostServices: true };
  const body = {
    roots: { workspace: "/w", skills: "/s", tmp: "/t" },
    sessionIsolation: false,
    consent,
    features,
  };
  const hello = {
    type: "hello",
    protocol: "capybara-device/10",
    programRunId: "run",
    program: { version: "1", os: "darwin", arch: "arm64" },
    transport: { maxFrameBytes: 4096 },
    body,
  };
  const parse = (x: unknown) => parseDialInMachineFrame(JSON.stringify(x), 4096);
  expect(offersLocalRestartV1("device-local", parse(hello))).toBe(true);
  const tooMany = [...features, ...Array.from({ length: 4095 }, (_, i) => `test${i}`)];
  expect(
    offersLocalRestartV1(
      "device-local",
      parseDialInMachineFrame(
        JSON.stringify({ ...hello, body: { ...body, features: tooMany } }),
        cap,
      ),
    ),
  ).toBe(false);
  expect(parseDeviceFrame(body, "hello").features).toEqual(["hostServices"]);
  expect(offersLocalRestartV1("other", parse(hello))).toBe(false);
  expect(
    offersLocalRestartV1(
      "device-local",
      parse({ ...hello, program: { ...hello.program, os: "linux" } }),
    ),
  ).toBe(false);
  for (const list of [
    ["hostServices"],
    ["localRestartV1Placement"],
    ["hostServices", "localRestartV1"],
    [...features, "localRestartV1"],
    [...features, false],
    [...features, "hostServices"],
    [...features, ""],
  ]) {
    expect(
      offersLocalRestartV1("device-local", parse({ ...hello, body: { ...body, features: list } })),
    ).toBe(false);
  }
  expect(
    offersLocalRestartV1(
      "device-local",
      parse({ ...hello, body: { ...body, consent: { ...consent, hostServices: false } } }),
    ),
  ).toBe(false);
});

it("parses an explicit restart echo with machine and connection IDs, preserving old ready frames", () => {
  const ready = {
    type: "ready",
    machineId: identity.machineId,
    connectionId: identity.connectionId,
    maxFrameBytes: 4096,
  };
  const echoed = { ...ready, localRestartV1: true, localObservationV1: true };
  const parse = (value: unknown) => parseDialInKernelFrame(JSON.stringify(value), 4096);
  expect(parse(ready)).toEqual(ready);
  const legacy = { type: "ready", connectionId: "c1", maxFrameBytes: 1024 };
  expect(parse(legacy)).toEqual(legacy);
  expect(parse(echoed)).toEqual(echoed);
  for (const extra of [
    { machineId: undefined },
    { connectionId: "c1" },
    { connectionId: "00000000-0000-1000-8000-000000000001" },
    { localRestartV1: false },
    { localRestartV1: 1 },
    { localRestartV1: "true" },
    { localRestartV1: null },
    { unrelated: true },
  ]) {
    expect(() => parse({ ...echoed, ...extra })).toThrow();
  }
  const text = JSON.stringify(echoed);
  for (const prefix of [
    '"localRestartV1":false,',
    '"machineId":"other",',
    '"connectionId":"other",',
  ]) {
    expect(() => parseDialInKernelFrame(`{${prefix}${text.slice(1)}`, 4096)).toThrow();
  }
  expect(() => parseDialInKernelFrame(text, text.length - 1)).toThrow();
});

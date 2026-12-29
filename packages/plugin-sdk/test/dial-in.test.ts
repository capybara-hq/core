import { describe, expect, it } from "vitest";
import { parseDeviceFrame } from "../src/device-protocol.js";
import {
  DeviceOfflineError,
  DeviceRequestNotSentError,
  DIAL_IN_PROTOCOL_RE,
  DialInAnswerTimeoutError,
  DialInProtocolError,
  debtProofBytes,
  isDeviceOfflineError,
  isDeviceRequestNotSent,
  isDialInAnswerTimeoutError,
  isSandboxScopeDeniedError,
  offersLocalObservationV1,
  offersLocalSessionReadV1,
  parseDialInKernelFrame,
  parseDialInMachineFrame,
  SandboxScopeDeniedError,
} from "../src/index.js";

const hello = (over: Record<string, unknown> = {}) => ({
  type: "hello",
  protocol: "capybara-device/10",
  programRunId: "run-1",
  program: { version: "1.2.3", os: "darwin", arch: "arm64", bootId: "boot-1" },
  transport: { maxFrameBytes: 4096 },
  body: { any: [1] },
  ...over,
});

const parse = (frame: unknown, maxBytes = 1 << 20) =>
  parseDialInMachineFrame(JSON.stringify(frame), maxBytes);

describe("local observation negotiation", () => {
  const consent = { epoch: "e1", revision: 4, outsideSandbox: false, hostServices: true };
  const features = ["hostServices", "localObservationV1"];
  const body = {
    roots: { workspace: "/w", skills: "/s", tmp: "/t" },
    sessionIsolation: false,
    consent,
    features,
  };
  const offers = (value: unknown) =>
    offersLocalObservationV1("device-local", parse(hello({ body: value })));

  it("offers session reads independently on a valid authenticated host-services hello", () => {
    const readBody = { ...body, features: ["hostServices", "localSessionReadV1"] };
    const frame = parse(hello({ body: readBody }));
    expect(offersLocalSessionReadV1("device-local", frame)).toBe(true);
    expect(offersLocalObservationV1("device-local", frame)).toBe(false);
    expect(offersLocalSessionReadV1("another-provider", frame)).toBe(false);
    for (const invalid of [
      hello({ body }),
      hello({ body: readBody, protocol: "other/10" }),
      hello({ body: { ...readBody, consent: { ...consent, hostServices: false } } }),
      hello({ body: { ...readBody, features: ["localSessionReadV1"] } }),
      hello({ body: { ...readBody, features: [...readBody.features, false] } }),
      { type: "event", body: readBody },
    ])
      expect(offersLocalSessionReadV1("device-local", parse(invalid))).toBe(false);
    const both = parse(hello({ body: { ...body, features: [...features, "localSessionReadV1"] } }));
    expect(offersLocalObservationV1("device-local", both)).toBe(true);
    expect(offersLocalSessionReadV1("device-local", both)).toBe(true);
  });

  it("accepts session reads only as an optional true flag on ready", () => {
    const ready = { type: "ready", connectionId: "c", maxFrameBytes: 4096 };
    for (const flags of [{}, { localObservationV1: true, binaryStreamData: true }]) {
      const accepted = { ...ready, ...flags, localSessionReadV1: true };
      expect(parseDialInKernelFrame(JSON.stringify(accepted), 4096)).toStrictEqual(accepted);
    }
    for (const value of [false, 1, "true", {}, null])
      expect(() =>
        parseDialInKernelFrame(JSON.stringify({ ...ready, localSessionReadV1: value }), 4096),
      ).toThrow(DialInProtocolError);
    expect(() =>
      parse(hello({ transport: { maxFrameBytes: 4096, localSessionReadV1: true } })),
    ).toThrow(DialInProtocolError);
  });

  it("uses only the current local hello and leaves the provider's feature vocabulary unchanged", () => {
    const frame = parse(hello({ body }));
    expect(offersLocalObservationV1("device-local", frame)).toBe(true);
    expect(offersLocalObservationV1("another-provider", frame)).toBe(false);
    expect(
      offersLocalObservationV1("device-local", parse(hello({ protocol: "other/10", body }))),
    ).toBe(false);
    expect(offersLocalObservationV1("device-local", parse({ type: "event", body }))).toBe(false);
    if (frame.type !== "hello") throw new Error("expected hello");
    expect(frame.body).toEqual(body);
    const stored = parseDeviceFrame(frame.body, "hello");
    expect(stored.features).toEqual(["hostServices"]);
    expect(offers(stored)).toBe(false);
    expect(offers({ ...body, features: ["projects", "futureFeature", ...features] })).toBe(true);
  });

  it("declines missing or malformed offers and invalid host consent without breaking hello parsing", () => {
    for (const value of [
      null,
      [],
      "localObservationV1",
      {},
      { ...body, sessionIsolation: 1 },
      { ...body, roots: {} },
      { ...body, localObservationV1: true },
      ...[
        undefined,
        null,
        "hostServices,localObservationV1",
        [],
        ["hostServices"],
        ["localObservationV1"],
        ["hostServices", "localObservationV10"],
        [...features, false],
      ].map((features) => ({ ...body, features })),
      ...[
        undefined,
        null,
        {},
        { ...consent, extra: true },
        { ...consent, revision: -1 },
        { ...consent, outsideSandbox: undefined },
        { ...consent, hostServices: false },
        { ...consent, hostServices: "true" },
      ].map((consent) => ({ ...body, consent })),
    ])
      expect(offers(value), JSON.stringify(value)).toBe(false);
  });

  it("keeps the old strict hello transport and negotiates ready independently of stream data", () => {
    const ready = { type: "ready", connectionId: "c", maxFrameBytes: 4096 };
    const read = (frame: unknown) => parseDialInKernelFrame(JSON.stringify(frame), 4096);
    for (const binary of [{}, { binaryStreamData: true }]) {
      const transport = { maxFrameBytes: 4096, ...binary };
      const frame = parse(hello({ body, transport }));
      expect(offersLocalObservationV1("device-local", frame)).toBe(true);
      expect(() =>
        parse(hello({ body, transport: { ...transport, localObservationV1: true } })),
      ).toThrow(DialInProtocolError);
      const legacy = { ...ready, ...binary };
      expect(read(legacy)).toEqual(legacy);
      const accepted = { ...legacy, localObservationV1: true };
      expect(read(accepted)).toEqual(accepted);
      for (const value of [false, 1, "true", {}, null])
        expect(() => read({ ...legacy, localObservationV1: value })).toThrow(DialInProtocolError);
      expect(() => read({ ...accepted, localObservationV2: true })).toThrow(DialInProtocolError);
    }
  });
});

describe("parseDialInMachineFrame", () => {
  it("parses a hello envelope and keeps the body opaque", () => {
    const f = parse(hello());
    expect(f).toEqual(hello());
    if (f.type !== "hello") throw new Error("expected hello");
    expect(f.body).toEqual({ any: [1] });
    const noBoot = hello({ program: { version: "1.2.3", os: "linux", arch: "x64" } });
    expect(parse(noBoot)).toEqual(noBoot);
  });

  it("accepts only known optional containment labels in the program facts", () => {
    const program = { ...hello().program, os: "linux" };
    for (const containment of ["cgroup", "process-group"]) {
      const frame = hello({ program: { ...program, containment } });
      expect(parse(frame)).toEqual(frame);
    }
    for (const containment of ["systemd", "Cgroup", "", false, null, {}]) {
      expect(() => parse(hello({ program: { ...program, containment } }))).toThrow(
        DialInProtocolError,
      );
    }
    expect(() =>
      parse(hello({ program: { ...program, containment: "cgroup", extra: true } })),
    ).toThrow(DialInProtocolError);
  });

  it("parses res and event envelopes with any JSON body", () => {
    expect(parse({ type: "res", id: "r-1", body: null })).toEqual({
      type: "res",
      id: "r-1",
      body: null,
    });
    expect(parse({ type: "event", body: [1, "x", { y: true }] })).toEqual({
      type: "event",
      body: [1, "x", { y: true }],
    });
  });

  it("rejects a frame over maxBytes before JSON.parse", () => {
    const text = `"${"x".repeat(2046)}"`; // 2 KiB, valid JSON but not an envelope
    expect(() => parseDialInMachineFrame(text, 1024)).toThrow(/frame exceeds/);
    // counted in UTF-8 bytes, not UTF-16 code units
    const wide = JSON.stringify({ type: "event", body: "é".repeat(600) });
    expect(wide.length).toBeLessThan(1024);
    expect(() => parseDialInMachineFrame(wide, 1024)).toThrow(/frame exceeds/);
  });

  it("rejects unknown envelope types and extra top-level keys", () => {
    expect(() => parse({ type: "policy" })).toThrow(DialInProtocolError);
    expect(() => parse({ type: "req", id: "1", deadlineMs: 1, body: {} })).toThrow(
      DialInProtocolError,
    );
    expect(() => parse(hello({ owner: "a" }))).toThrow(DialInProtocolError);
    expect(() => parse({ type: "res", id: "1", body: {}, ok: true })).toThrow(DialInProtocolError);
    expect(() => parse({ type: "event", body: {}, id: "1" })).toThrow(DialInProtocolError);
    expect(() =>
      parse(hello({ program: { version: "1", os: "linux", arch: "x64", mode: "os" } })),
    ).toThrow(DialInProtocolError);
    expect(() => parse(hello({ transport: { maxFrameBytes: 4096, extra: 1 } }))).toThrow(
      DialInProtocolError,
    );
  });

  it("rejects missing bodies, malformed ids and non-object frames", () => {
    expect(() => parse({ type: "event" })).toThrow(DialInProtocolError);
    expect(() => parse({ type: "res", id: "1" })).toThrow(DialInProtocolError);
    const { body: _body, ...noBody } = hello();
    expect(() => parse(noBody)).toThrow(DialInProtocolError);
    expect(() => parse({ type: "res", id: "", body: {} })).toThrow(DialInProtocolError);
    expect(() => parse({ type: "res", id: "a b", body: {} })).toThrow(DialInProtocolError);
    expect(() => parse(hello({ programRunId: "x".repeat(129) }))).toThrow(DialInProtocolError);
    expect(() => parse(hello({ transport: { maxFrameBytes: 10 } }))).toThrow(DialInProtocolError);
    expect(() => parse(hello({ transport: { maxFrameBytes: 4096.5 } }))).toThrow(
      DialInProtocolError,
    );
    for (const raw of ["not json", "[]", "null", "1", '"hello"'])
      expect(() => parseDialInMachineFrame(raw, 1024), raw).toThrow(DialInProtocolError);
  });

  it("rejects malformed protocols and obsolete owner device versions", () => {
    for (const protocol of [
      "capybara-device/9",
      "5",
      "Capybara/5",
      "capybara-device/0",
      "capybara-device/",
      5,
    ])
      expect(() => parse(hello({ protocol })), String(protocol)).toThrow(DialInProtocolError);
    expect(parse(hello({ protocol: "capybara-device/10" })).type).toBe("hello");
    expect(DIAL_IN_PROTOCOL_RE.test("capybara-device/10")).toBe(true);
    expect(DIAL_IN_PROTOCOL_RE.test("a/9999")).toBe(true);
    expect(DIAL_IN_PROTOCOL_RE.test("a/10000")).toBe(false);
    expect(DIAL_IN_PROTOCOL_RE.test(`a${"b".repeat(41)}/1`)).toBe(false);
  });

  it("rejects a malformed maxBytes argument", () => {
    expect(() => parseDialInMachineFrame("{}", 0)).toThrow(RangeError);
    expect(() => parseDialInMachineFrame("{}", Number.NaN)).toThrow(RangeError);
  });
});

describe("protocol 10 pre-ready settlement", () => {
  const fence = "dfad74dd-e7ca-4063-a8bf-68680ae2d688";
  const challenge = "77656c3f-1455-4761-95ff-2c78d9c34ca8";
  const evidence = { bootId: fence, operationIds: ["op"] };
  const settle = { type: "settle", fence, challenge, evidence };
  const denied = { type: "settled", fence, challenge, ok: false };
  const settled = { ...denied, ok: true, proof: "reboot", bootId: challenge };
  // legacy work recorded no containment: only a reboot settles it, so no same-boot receipt exists
  const sameBoot = { ...denied, ok: true, proof: "sameBoot", operationIds: ["op"] };
  const kernel = (frame: unknown) => parseDialInKernelFrame(JSON.stringify(frame), 4096);

  it("requires bounded, unambiguous operation evidence", () => {
    for (const value of [
      undefined,
      {},
      { ...evidence, extra: 1 },
      { ...evidence, bootId: "" },
      ...[[""], ["one", "one"], Array.from({ length: 4097 }, (_, i) => String(i))].map(
        (operationIds) => ({ ...evidence, operationIds }),
      ),
    ])
      expect(() =>
        parseDialInKernelFrame(JSON.stringify({ ...settle, evidence: value }), 100000),
      ).toThrow(DialInProtocolError);
    expect(() =>
      parseDialInKernelFrame(
        JSON.stringify(settle).replace('"bootId":', '"bootId":"old","bootId":'),
        4096,
      ),
    ).toThrow(DialInProtocolError);
  });

  it("preserves the exact challenge and both settlement outcomes, only in the right direction", () => {
    expect(kernel(settle)).toEqual(settle);
    expect(kernel({ ...settle, evidence: { bootId: fence, operationIds: [] } })).toBeDefined();
    const reboot = { ...denied, ok: true, proof: "reboot", bootId: challenge.toUpperCase() };
    for (const value of [denied, settled, reboot]) expect(parse(value)).toEqual(value);
    for (const value of [
      { ...denied, ok: true },
      { ...settled, ok: false },
      sameBoot,
      { ...sameBoot, operationIds: [] },
      { ...reboot, bootId: "boot" },
      { ...reboot, operationIds: ["op"] },
    ])
      expect(() => parse(value)).toThrow(DialInProtocolError);
    expect(() => kernel(settled)).toThrow(DialInProtocolError);
    expect(() => parse(settle)).toThrow(DialInProtocolError);
  });

  it.each([
    '"ok":false,"ok":true',
    '"ok":true,"ok":false',
    '"ok":false,"\\u006fk":true',
    '"ok":{"nested":"\\":}, "},"ok":true',
  ])("rejects repeated receipt outcomes on the wire (%s)", (fields) => {
    const wire = JSON.stringify(settled).replace('"ok":true', fields);
    expect(() => parseDialInMachineFrame(wire, 4096)).toThrow(DialInProtocolError);
  });

  it.each([
    '"type":"event"',
    `"fence":"${challenge}"`,
    `"challenge":"${fence}"`,
    `"challe\\u006ege":"${challenge}"`,
  ])("rejects a repeated settlement member in both directions (%s)", (first) => {
    const wire = (frame: unknown) => `{${first},${JSON.stringify(frame).slice(1)}`;
    expect(() => parseDialInKernelFrame(wire(settle), 4096)).toThrow(DialInProtocolError);
    expect(() => parseDialInMachineFrame(wire(settled), 4096)).toThrow(DialInProtocolError);
  });

  it("allows unique escaped keys and leaves opaque provider bodies alone", () => {
    const wire = JSON.stringify(settled).replace('"ok"', '"\\u006fk"');
    expect(parseDialInMachineFrame(wire, 4096)).toEqual(settled);
    expect(parseDialInMachineFrame('{"type":"event","body":{"ok":false,"ok":true}}', 4096)).toEqual(
      { type: "event", body: { ok: true } },
    );
  });

  it("requires both canonical UUIDs on each side", () => {
    for (const key of ["fence", "challenge"]) {
      for (const value of [
        undefined,
        null,
        1,
        "machine",
        fence.toUpperCase(),
        fence.replaceAll("-", ""),
        "00000000-0000-0000-0000-000000000000",
        "dfad74dd-e7ca-9063-a8bf-68680ae2d688",
        "dfad74dd-e7ca-4063-48bf-68680ae2d688",
        " dfad74dd-e7ca-4063-a8bf-68680ae2d688",
      ]) {
        expect(() => kernel({ ...settle, [key]: value })).toThrow(DialInProtocolError);
        expect(() => parse({ ...settled, [key]: value })).toThrow(DialInProtocolError);
      }
    }
  });

  it("rejects extra identity, authority or diagnostic fields on proof receipts", () => {
    for (const ok of [undefined, null, "true", 1, {}])
      expect(() => parse({ ...settled, ok })).toThrow(DialInProtocolError);
    expect(() => kernel({ ...settle, ok: true })).toThrow(DialInProtocolError);
    for (const extra of [
      { orgId: "org" },
      { accountId: "person" },
      { deviceId: "device" },
      { machineId: "machine" },
      { connectionId: "connection" },
      { bootId: "boot" },
      { tags: [] },
      { consent: true },
      { body: {} },
      { error: "details" },
    ]) {
      expect(() => kernel({ ...settle, ...extra })).toThrow(DialInProtocolError);
      expect(() => parse({ ...settled, ...extra })).toThrow(DialInProtocolError);
    }
  });

  it("enforces the frame bound before parsing settlement", () => {
    for (const [read, frame] of [
      [parseDialInKernelFrame, settle],
      [parseDialInMachineFrame, settled],
    ] as const) {
      const text = JSON.stringify(frame);
      expect(read(text, text.length)).toEqual(frame);
      expect(() => read(text, text.length - 1)).toThrow(/frame exceeds/);
    }
  });
});

describe("parseDialInKernelFrame", () => {
  const parse = (frame: unknown, max = 4096) => parseDialInKernelFrame(JSON.stringify(frame), max);

  it("accepts the kernel transport bound independently of RPC timeout", () => {
    const req = { type: "req", id: "r", deadlineMs: 5000, transportBoundMs: 10, body: {} };
    expect(parse(req)).toEqual(req);
    for (const transportBoundMs of [0, -1, 1.5, 2 ** 53, null, "10"])
      expect(() => parse({ ...req, transportBoundMs })).toThrow(DialInProtocolError);
    expect(() => parse({ type: "cancel", id: "r", transportBoundMs: 10 })).toThrow(
      DialInProtocolError,
    );
  });
  it("parses ready, req, cancel and stop and keeps a request body opaque", () => {
    expect(parse({ type: "ready", connectionId: "c-1", maxFrameBytes: 4096 })).toEqual({
      type: "ready",
      connectionId: "c-1",
      maxFrameBytes: 4096,
    });
    const req = { type: "req", id: "r-1", deadlineMs: 5000, body: { op: "x", args: [1] } };
    expect(parse(req)).toEqual(req);
    expect(parse({ type: "cancel", id: "r-1" })).toEqual({ type: "cancel", id: "r-1" });
    for (const reason of ["drain", "stop"])
      expect(parse({ type: "stop", reason })).toEqual({ type: "stop", reason });
  });
  it("rejects machine frames, extra keys, bad ids, deadlines and stop reasons", () => {
    for (const bad of [
      { type: "hello", protocol: "capybara-device/10" },
      { type: "res", id: "r", body: null },
      { type: "ready", connectionId: "c" },
      { type: "ready", connectionId: "c", maxFrameBytes: 1023 },
      { type: "ready", connectionId: "c", maxFrameBytes: 4096.5 },
      { type: "ready", connectionId: "c", maxFrameBytes: 4096, extra: 1 },
      { type: "req", id: "r", deadlineMs: 0, body: {} },
      { type: "req", id: "r", deadlineMs: 1.5, body: {} },
      { type: "req", id: "r", deadlineMs: 10 },
      { type: "req", id: "bad id", deadlineMs: 10, body: {} },
      { type: "cancel", id: "" },
      { type: "stop", reason: "revoked" },
      [],
      null,
    ])
      expect(() => parse(bad), JSON.stringify(bad)).toThrow(DialInProtocolError);
  });
  it("rejects a frame over maxBytes before JSON.parse", () => {
    const text = JSON.stringify({ type: "cancel", id: "r" });
    expect(() => parseDialInKernelFrame(`${text}${" ".repeat(2000)}`, 1024)).toThrow(
      "exceeds 1024 bytes",
    );
    expect(() => parseDialInKernelFrame("{", 1024)).toThrow("not valid JSON");
    expect(() => parseDialInKernelFrame(text, 0)).toThrow(RangeError);
  });
});

describe("dial-in errors", () => {
  it("DeviceOfflineError and DeviceRequestNotSentError are recognizable across realms", () => {
    const offline = new DeviceOfflineError("dev-1");
    expect(offline.code).toBe("device.offline");
    expect(offline.name).toBe("DeviceOfflineError");
    expect(offline.message).toMatch(/dev-1/);
    expect(isDeviceOfflineError(offline)).toBe(true);
    // another SDK copy: same name and code, other class identity
    expect(
      isDeviceOfflineError(
        Object.assign(new Error("offline"), { name: "DeviceOfflineError", code: "device.offline" }),
      ),
    ).toBe(true);
    expect(isDeviceOfflineError(Object.assign(new Error("x"), { code: "device.offline" }))).toBe(
      false,
    );
    expect(isDeviceOfflineError({ name: "DeviceOfflineError", code: "device.offline" })).toBe(
      false,
    );

    // a pre-effect scope refusal: every scope check still treats it as one
    const notSent = new DeviceRequestNotSentError("connection changed");
    expect(notSent).toBeInstanceOf(SandboxScopeDeniedError);
    expect(isSandboxScopeDeniedError(notSent)).toBe(true);
    expect(isDeviceRequestNotSent(notSent)).toBe(true);
    expect(
      isDeviceRequestNotSent(
        Object.assign(new Error("x"), {
          name: "SandboxScopeDeniedError",
          sandboxScopeDenied: true,
          notSent: true,
        }),
      ),
    ).toBe(true);
    // a plain scope refusal, or a non-scope error tagged notSent, is not one
    expect(isDeviceRequestNotSent(new SandboxScopeDeniedError("x"))).toBe(false);
    expect(isDeviceRequestNotSent(Object.assign(new Error("x"), { notSent: true }))).toBe(false);
    expect(isDeviceRequestNotSent(null)).toBe(false);
  });
});

describe("DialInAnswerTimeoutError", () => {
  it("is recognized by name and code (another SDK copy's error too), never as offline", () => {
    const e = new DialInAnswerTimeoutError(30_000);
    expect(e.code).toBe("device.answer_timeout");
    expect(e.message).toMatch(/deadline of 30 s; the outcome is unknown/);
    expect(isDialInAnswerTimeoutError(e)).toBe(true);
    expect(isDeviceOfflineError(e)).toBe(false);
    const copy = Object.assign(new Error("x"), {
      name: "DialInAnswerTimeoutError",
      code: "device.answer_timeout",
    });
    expect(isDialInAnswerTimeoutError(copy)).toBe(true);
    expect(isDialInAnswerTimeoutError(new DeviceOfflineError("d"))).toBe(false);
  });
});

it("rejects duplicate machine, service or placement keys in raw stop receipts", () => {
  const result = {
    machineId: "80000000-0000-4000-8000-000000000001",
    placementId: "p1",
    service: "ext.service",
  };
  const raw = JSON.stringify({ type: "res", id: "r", body: { ok: true, result } });
  expect(parseDialInMachineFrame(raw, 4096)).toMatchObject({ body: { result } });
  for (const key of Object.keys(result)) {
    expect(() =>
      parseDialInMachineFrame(raw.replace(`"${key}":`, `"${key}":"old","${key}":`), 4096),
    ).toThrow(DialInProtocolError);
  }
});

describe("protocol 10 detached enrollment proof", () => {
  const attempt = "00000000-0000-4000-8000-000000000001";
  const machineId = "00000000-0000-4000-8000-000000000002";
  const newMachineId = "00000000-0000-4000-8000-000000000003";
  const bootId = "00000000-0000-4000-8000-000000000004";
  const tag = { tag: "00000000-0000-7000-8000-000000000005" };
  const host = { service: "ext.agent", placementId: "p" };
  const tree = { ...host, treeId: "t" };
  const challenge = {
    type: "debt.settle" as const,
    attempt,
    machineId,
    newMachineId,
    bootId,
    currentBootId: bootId,
    work: [tag, tree, host],
  };
  const exact = {
    type: "debt.settled" as const,
    ok: true as const,
    attempt,
    machineId,
    mode: "exact" as const,
    bootId,
    work: [tag, host],
  };
  const receipt = { ...exact, proof: "ab".repeat(64) };
  const complete = { type: "debt.complete", attempt, machineId, newMachineId };
  const kernel = (v: unknown) => parseDialInKernelFrame(JSON.stringify(v), 1 << 20);
  it("binds both enrollments and exact ordered subsets independent of member ordering", () => {
    const bytes = debtProofBytes(challenge, exact);
    expect(debtProofBytes(challenge, receipt)).toEqual(bytes);
    expect(
      debtProofBytes(challenge, {
        ...exact,
        work: [tag, { placementId: "p", service: "ext.agent" }],
      }),
    ).toEqual(bytes);
    expect(debtProofBytes({ ...challenge, newMachineId: attempt }, exact)).not.toEqual(bytes);
    expect(debtProofBytes(challenge, { ...exact, work: [tree] })).not.toEqual(bytes);
    for (const work of [[], [host, tag], [tag, tag], [{ ...host, placementId: "other" }]])
      expect(() => debtProofBytes(challenge, { ...exact, work })).toThrow();
    expect(() => debtProofBytes(challenge, { ...exact, attempt: machineId })).toThrow();
    expect(() => debtProofBytes(challenge, { ...exact, bootId: attempt })).toThrow();
    const changed = { ...challenge, currentBootId: attempt, work: [] };
    expect(kernel(changed)).toEqual(changed);
    expect(
      debtProofBytes(changed, { ...exact, bootId: attempt, mode: "reboot", work: [] }),
    ).toBeInstanceOf(Uint8Array);
    expect(() => debtProofBytes(changed, exact)).toThrow();
  });
  it("strictly separates directions and rejects ambiguous receipts, boot claims and echoes", () => {
    const refused = { type: "debt.settled", attempt, machineId, ok: false };
    for (const v of [refused, receipt]) {
      expect(parse(v)).toEqual(v);
      expect(() => kernel(v)).toThrow();
    }
    for (const v of [challenge, complete]) {
      expect(kernel(v)).toEqual(v);
      expect(() => parse(v)).toThrow();
    }
    for (const v of [
      { proof: undefined },
      { proof: "ff" },
      { work: [] },
      { mode: "reboot" },
      { work: [tag, tag] },
      { work: [{ tag: machineId }] },
      { work: [{ ...host, tag: tag.tag }] },
      { ok: false },
    ])
      expect(() => parse({ ...receipt, ...v })).toThrow();
    for (const v of [
      { work: [] },
      { work: [tree, tree] },
      { newMachineId: machineId },
      { currentBootId: attempt },
      { work: [{ ...tree, service: "bare" }] },
    ])
      expect(() => kernel({ ...challenge, ...v })).toThrow();
    const repeat = (v: unknown) =>
      JSON.stringify(v).replace('"placementId":', '"placementId":"old","placementId":');
    expect(() => parseDialInMachineFrame(repeat(receipt), 4096)).toThrow();
    expect(() => parseDialInKernelFrame(repeat(challenge), 4096)).toThrow();
  });
  it("bounds origin hints and accepts only a single well-formed commitment", () => {
    const program = {
      ...hello().program,
      debtCommitment: "ab".repeat(32),
      debtOrigins: [machineId],
    };
    expect(parse(hello({ program }))).toMatchObject({ program });
    for (const v of [
      { debtCommitment: "AB".repeat(32) },
      { debtOrigins: [machineId, machineId] },
      { debtOrigins: ["bad"] },
      {
        debtOrigins: Array.from(
          { length: 17 },
          (_, i) => machineId.slice(0, -2) + String(i).padStart(2, "0"),
        ),
      },
    ])
      expect(() => parse(hello({ program: { ...program, ...v } }))).toThrow();
    expect(() =>
      parseDialInMachineFrame(
        JSON.stringify(hello({ program })).replace(
          '"debtCommitment":',
          '"debtCommitment":"old","debtCommitment":',
        ),
        4096,
      ),
    ).toThrow();
  });
});

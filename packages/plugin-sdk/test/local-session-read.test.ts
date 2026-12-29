import { describe, expect, it, vi } from "vitest";
import {
  readLocalSessionReadBodyLength as bodyLength,
  DialInProtocolError,
  decodeLocalSessionReadReplyFrame as decodeReply,
  decodeLocalSessionReadRequestFrame as decodeRequest,
  encodeLocalSessionReadReplyFrame as encodeReply,
  encodeLocalSessionReadRequestFrame as encodeRequest,
  parseDialInKernelFrame as fromKernel,
  parseDialInMachineFrame as fromMachine,
  LOCAL_SESSION_READ_MAX_FRAME_BYTES,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
  matchesLocalSessionReadReply as matches,
  parseLocalSessionReadReady as parseReady,
  parseLocalSessionReadReply as parseReply,
  parseLocalSessionReadRequest as parseRequest,
} from "../src/index.js";

const id = (number: number) => `abcdef0${number}-abcd-4000-8000-0123456789ab`;
const launch = { placementId: id(1), launchId: id(2), readConnectionId: id(3) };
const digest = `sha256:${"a".repeat(64)}`;
const ready = { kind: "ready", ...launch, digest } as const;
const echo = {
  ...launch,
  treeId: id(4),
  requestId: id(5),
  turnId: id(6),
  method: "readLocalCommands",
} as const;
const revision = id(7);
const read = {
  kind: "read",
  ...echo,
  digest,
  orgId: "org-1",
  accountId: "a_1",
  deviceId: "d1",
  conversationId: "c1",
  agent: "codex",
  mode: "read-only",
  modeDigest: "b".repeat(64),
  root: "~/.capybara/workspace/d1",
  cwd: "~/.capybara/workspace/d1",
  model: null,
  effort: null,
  expiresAt: 1800000000000,
  remainingMs: 5000,
} as const satisfies LocalSessionReadRequest;
const check = { ...read, kind: "check", revision, remainingMs: 1 } as const;
const result = {
  ...echo,
  kind: "result",
  revision,
  observation: { state: "reported", source: "codex", controls: ["goal.read"] },
} as const satisfies LocalSessionReadReply;
const checked = { ...echo, kind: "checked", revision, current: true } as const;
const goal = { ...result, method: "readLocalGoal", observation: { state: "absent" } } as const;

describe("existing local session bodies", () => {
  it("separates dial-in directions and the initial fd 5 handshake", () => {
    expect(LOCAL_SESSION_READ_MAX_FRAME_BYTES).toBe(49152);
    expect(parseReady(ready)).toStrictEqual(ready);
    for (const input of [read, check, { ...read, turnId: null, method: "readLocalGoal" }]) {
      expect(parseRequest(input)).toStrictEqual(input);
      expect(parseReply(input)).toBeUndefined();
      expect(parseReady(input)).toBeUndefined();
    }
    for (const input of [
      result,
      goal,
      checked,
      { ...checked, current: false, turnId: null },
      ready,
    ]) {
      expect(parseReply(input)).toStrictEqual(input);
      expect(parseRequest(input)).toBeUndefined();
      if (input !== ready) expect(parseReady(input)).toBeUndefined();
    }
  });

  it("requires exactly the own enumerable data fields of each variant without reading diagnostics", () => {
    const getter = vi.fn(() => {
      throw Error("private");
    });
    for (const [parse, input] of [
      [parseRequest, read],
      [parseRequest, check],
      [parseReady, ready],
      [parseReply, ready],
      [parseReply, result],
      [parseReply, checked],
    ] as const) {
      for (const key of Object.keys(input)) {
        const copy: Record<string, unknown> = { ...input };
        delete copy[key];
        expect(parse(copy)).toBeUndefined();
        expect(parse({ ...copy, [key]: undefined })).toBeUndefined();
        expect(
          parse(Object.defineProperty(copy, key, { get: getter, enumerable: true })),
        ).toBeUndefined();
      }
      for (const value of [
        { ...input, diagnostic: "private" },
        { ...input, [Symbol()]: true },
        Object.create(input),
        Object.assign(Object.create({ private: true }), input),
        Object.defineProperty({ ...input }, "kind", { enumerable: false }),
        new Proxy(input, {
          ownKeys: () => {
            throw Error("private");
          },
        }),
        null,
        [],
      ])
        expect(parse(value)).toBeUndefined();
    }
    expect(getter).not.toHaveBeenCalled();
    for (const patch of [
      { revision },
      { kind: "check", revision: null },
      { service: "local-agents.agents" },
      { initiator: "person" },
      { kind: "cancel" },
      { kind: "readLocalGoal" },
    ])
      expect(parseRequest({ ...read, ...patch })).toBeUndefined();
    for (const input of [
      { ...ready, treeId: id(9) },
      { ...result, current: true },
      { ...checked, observation: goal.observation },
      { ...checked, current: 1 },
      { ...checked, revision: null },
      { ...result, digest },
      { ...goal, method: "readLocalCommands" },
      { ...result, method: "readLocalGoal" },
    ])
      expect(parseReply(input)).toBeUndefined();
  });

  it("requires canonical UUIDv4 identities, exact digests and bounded control IDs", () => {
    for (const invalid of [
      "",
      id(1).toUpperCase(),
      id(1).replace("-4", "-7"),
      id(1).replace("-8", "-7"),
      `${id(1)}\n`,
      1,
    ]) {
      for (const key of [...Object.keys(launch), "requestId", "treeId", "turnId", "revision"]) {
        expect(parseRequest({ ...check, [key]: invalid })).toBeUndefined();
        expect(parseReply({ ...result, [key]: invalid })).toBeUndefined();
      }
    }
    for (const key of ["orgId", "accountId", "deviceId", "conversationId"]) {
      const input = { ...read, [key]: "_".repeat(128) };
      expect(parseRequest(input)).toStrictEqual(input);
      for (const value of ["_".repeat(129), "a/b", "", false])
        expect(parseRequest({ ...read, [key]: value })).toBeUndefined();
    }
    for (const invalid of [digest.toUpperCase(), read.modeDigest, `${digest}0`, "sha256:"]) {
      expect(parseRequest({ ...read, digest: invalid })).toBeUndefined();
      expect(parseReply({ ...ready, digest: invalid })).toBeUndefined();
    }
    for (const invalid of [digest, read.modeDigest.toUpperCase(), "b".repeat(63)])
      expect(parseRequest({ ...read, modeDigest: invalid })).toBeUndefined();
  });

  it("bounds budgets, policy and admitted UTF-8 paths and effective options", () => {
    for (const value of [-1, 0, 1.5, "1", Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
      expect(parseRequest({ ...read, expiresAt: value })).toBeUndefined();
      expect(parseRequest({ ...check, remainingMs: value })).toBeUndefined();
    }
    for (const patch of [
      { remainingMs: 5001 },
      { mode: "manual" },
      { agent: "unknown" },
      { method: "other" },
      { method: "readLocalGoal", agent: "claude", mode: "manual" },
    ])
      expect(parseRequest({ ...read, ...patch })).toBeUndefined();
    for (const key of ["root", "cwd", "model", "effort"]) {
      const isPath = key === "root" || key === "cwd";
      const value = isPath ? `/a${"é".repeat(2047)}` : "é".repeat(128);
      const input = { ...read, [key]: value };
      expect(parseRequest(input)).toStrictEqual(input);
      for (const invalid of [`${value}x`, " ", "/x\0", "/x\ud800", 1])
        expect(parseRequest({ ...read, [key]: invalid })).toBeUndefined();
      if (isPath)
        for (const invalid of [null, "relative", "~/..", "/x//y", "/%2e%2e", "/x\\y"])
          expect(parseRequest({ ...read, [key]: invalid })).toBeUndefined();
    }
  });

  it("distinguishes empty, absent, unknown and unavailable and binds revisions to evidence", () => {
    for (const observation of [{ state: "unknown" }, { state: "unavailable", reason: "stale" }]) {
      for (const frame of [goal, result]) {
        const input = { ...frame, observation, revision: null };
        expect(parseReply(input)).toStrictEqual(input);
        expect(parseReply({ ...input, revision })).toBeUndefined();
      }
    }
    const empty = { ...result, observation: { state: "reported", source: "claude", commands: [] } };
    expect(parseReply(empty)).toStrictEqual(empty);
    for (const frame of [empty, result, goal]) {
      expect(parseReply({ ...frame, revision: null })).toBeUndefined();
      expect(
        parseReply({
          ...frame,
          revision: null,
          observation: { state: "unavailable", reason: "private" },
        }),
      ).toBeUndefined();
    }
    for (const control of ["goal.pause", "goal.clear", "goal.resume", "goal.set", "goal.stop"])
      expect(
        parseReply({
          ...result,
          observation: { ...result.observation, controls: ["goal.read", control] },
        }),
      ).toBeUndefined();
  });

  it("copies only complete observations within byte, count and status limits", () => {
    const present = {
      state: "present",
      objective: "é".repeat(2048),
      status: "active",
      timeUsedSeconds: 0,
      tokensUsed: 0,
    };
    expect(parseReply({ ...goal, observation: present })).toStrictEqual({
      ...goal,
      observation: present,
    });
    for (const patch of [
      { objective: `${present.objective}x` },
      { status: "other" },
      { tokenBudget: null },
      { tokensUsed: -1 },
      { timeUsedSeconds: -1 },
      { diagnostic: "private" },
    ])
      expect(parseReply({ ...goal, observation: { ...present, ...patch } })).toBeUndefined();
    const commands = Array.from({ length: 128 }, (_, i) => ({ name: String(i), description: "" }));
    const observation = { state: "reported", source: "acp", commands };
    const input = { ...result, observation };
    expect(parseReply(input)).toStrictEqual(input);
    commands.push({ name: "extra", description: "" });
    expect(parseReply(input)).toBeUndefined();
    commands.pop();
    for (const entry of commands) {
      const room = 32768 - Buffer.byteLength(JSON.stringify(observation));
      entry.description = "x".repeat(Math.min(room, 512));
    }
    expect(Buffer.byteLength(JSON.stringify(observation))).toBe(32768);
    const copy = parseReply(input);
    expect(copy).toStrictEqual(input);
    const last = commands.at(-1);
    if (!last) throw Error("Missing command");
    last.description += "x";
    expect(copy).not.toEqual(input);
    expect(parseReply(input)).toBeUndefined();
  });

  it("matches only the outstanding verb, all echoes, check revision and driver source", () => {
    expect(matches(read, result)).toBe(true);
    expect(matches(check, checked)).toBe(true);
    expect(matches(check, { ...checked, current: false })).toBe(true);
    expect(matches(check, { ...checked, revision: id(8) })).toBe(false);
    expect(matches(check, result)).toBe(false);
    expect(matches(read, checked)).toBe(false);
    expect(matches(read, ready)).toBe(false);
    expect(matches(read, goal)).toBe(false);
    expect(matches({ ...read, method: "readLocalGoal" }, goal)).toBe(true);
    for (const key of Object.keys(echo)) {
      expect(matches(read, { ...result, [key]: id(8) })).toBe(false);
      expect(matches(check, { ...checked, [key]: id(8) })).toBe(false);
    }
    for (const [agent, mode] of [
      ["claude", "manual"],
      ["agy", "default"],
      ["qwen", "default"],
      ["kimi", "default"],
      ["copilot", "default"],
    ] as const) {
      const request = { ...read, agent, mode };
      expect(matches(request, result)).toBe(false);
      for (const source of ["claude", "acp"] as const) {
        const reply = {
          ...result,
          observation: { state: "reported", source, commands: [] },
        } as const;
        expect(matches(request, reply)).toBe((agent === "claude") === (source === "claude"));
        expect(matches(read, reply)).toBe(false);
      }
      const unavailable = {
        ...goal,
        revision: null,
        observation: { state: "unavailable", reason: "unsupported" },
      } as const;
      expect(matches(request, unavailable)).toBe(false);
      expect(matches({ ...request, method: "readLocalGoal" }, unavailable)).toBe(false);
    }
  });
});

describe("local session read dial-in envelopes", () => {
  const envelope = (body: unknown) => ({ type: "local-session-read", body });
  const wire = (body: unknown) => JSON.stringify(envelope(body));
  const cap = LOCAL_SESSION_READ_MAX_FRAME_BYTES;

  it("allows only the normalized bodies in their own direction", () => {
    for (const request of [read, check]) {
      expect(fromKernel(wire(request), cap)).toStrictEqual(envelope(parseRequest(request)));
      expect(() => fromMachine(wire(request), cap)).toThrow(DialInProtocolError);
    }
    for (const reply of [ready, result, goal, checked]) {
      expect(fromMachine(wire(reply), cap)).toStrictEqual(envelope(parseReply(reply)));
      expect(() => fromKernel(wire(reply), cap)).toThrow(DialInProtocolError);
    }
  });

  it("counts raw UTF-8 envelope bytes including whitespace at both ceilings", () => {
    for (const [parse, body] of [
      [fromKernel, { ...read, model: "😀" }],
      [fromMachine, result],
    ] as const) {
      for (const limit of [1024, cap * 2]) {
        const raw = wire(body);
        const padded = raw + " ".repeat(Math.min(limit, cap) - Buffer.byteLength(raw));
        expect(parse(padded, limit)).toStrictEqual(envelope(body));
        expect(() => parse(`${padded} `, limit)).toThrow(DialInProtocolError);
      }
    }
  });

  it("rejects duplicate and private fields without reflecting them", () => {
    for (const [parse, body] of [
      [fromKernel, read],
      [fromMachine, result],
    ] as const) {
      for (const raw of [
        JSON.stringify({ type: "local-session-read" }),
        wire(null),
        wire(body).replace('"body":', '"body":"private","body":'),
        wire(body).replace('"kind":', '"k\\u0069nd":"private","kind":'),
        wire({ ...body, private: "private" }),
        JSON.stringify({ ...envelope(body), private: "private" }),
        wire({ ...body, kind: "private" }),
      ]) {
        expect(() => parse(raw, cap)).toThrow(DialInProtocolError);
        expect(() => parse(raw, cap)).not.toThrow(/private/);
      }
    }
    const nested = wire(result).replace('"source":', '"source":"private","source":');
    expect(() => fromMachine(nested, cap)).toThrow(DialInProtocolError);
    expect(() => fromKernel(wire({ ...read, model: "\ud800" }), cap)).toThrow(DialInProtocolError);
  });
});

function framed(json: string): Buffer {
  const bytes = Buffer.from(json);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

describe("private local session read frames", () => {
  const max = LOCAL_SESSION_READ_MAX_FRAME_BYTES;
  const unicode = { ...read, model: 'α:"\\🎯' };

  it("round trips a single length-prefixed body in each direction including the ready echo", () => {
    for (const [encode, decode, values] of [
      [encodeRequest, decodeRequest, [ready, unicode, check]],
      [encodeReply, decodeReply, [ready, result, goal, checked]],
    ] as const) {
      for (const value of values) {
        const bytes = Buffer.from(encode(value, max) ?? []);
        expect(bytes.readUInt32BE()).toBe(bytes.length - 4);
        expect(JSON.parse(bytes.subarray(4).toString())).toStrictEqual(value);
        const padded = Buffer.concat([Buffer.from("x"), bytes, Buffer.from("y")]);
        expect(bodyLength(padded.subarray(1, 5), max)).toBe(bytes.length - 4);
        expect(decode(padded.subarray(1, -1), max)).toStrictEqual(value);
        expect(encode(value, bytes.length)).toEqual(encode(value, max));
        expect(decode(bytes, bytes.length)).toStrictEqual(value);
        expect(encode(value, bytes.length - 1)).toBeUndefined();
        expect(decode(bytes, bytes.length - 1)).toBeUndefined();
      }
    }
  });

  it("rejects the wrong direction, envelopes and lossy JSON inputs before serialization", () => {
    const getter = vi.fn(() => {
      throw Error("private");
    });
    for (const [encode, decode, values] of [
      [encodeRequest, decodeRequest, [result, goal, checked, { ...read, remainingMs: "1" }]],
      [encodeReply, decodeReply, [read, check, { ...checked, current: 1 }]],
    ] as const) {
      for (const value of [...values, { type: "local-session-read", body: ready }]) {
        expect(encode(value, max)).toBeUndefined();
        expect(decode(framed(JSON.stringify(value)), max)).toBeUndefined();
      }
      expect(encode({ ...ready, extra: undefined }, max)).toBeUndefined();
      expect(
        encode(Object.defineProperty({ ...ready }, "kind", { get: getter }), max),
      ).toBeUndefined();
      expect(encode({ ...ready, toJSON: getter }, max)).toBeUndefined();
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("rejects overwritten properties at any depth even when keys use escapes", () => {
    const json = JSON.stringify(result);
    for (const key of ["kind", "source"]) {
      for (const alias of [
        key,
        `\\u${key.charCodeAt(0).toString(16).padStart(4, "0")}${key.slice(1)}`,
      ]) {
        const duplicate = json.replace(`"${key}":`, `"${alias}":null,"${key}":`);
        expect(decodeReply(framed(duplicate), max)).toBeUndefined();
      }
    }
  });

  it("rejects a BOM, invalid UTF-8 in an otherwise valid string and invalid JSON", () => {
    const json = JSON.stringify(unicode);
    const bytes = framed(json);
    bytes[bytes.indexOf("α")] = 0xff;
    for (const input of [bytes, framed(`\ufeff${json}`), framed(json + json), framed("{")]) {
      expect(decodeRequest(input, max)).toBeUndefined();
    }
  });

  it("checks the full frame limit on the header alone and refuses trailing or missing bytes", () => {
    const json = JSON.stringify(ready);
    const bytes = framed(json);
    const header = bytes.subarray(0, 4);
    for (const invalid of [header.subarray(1), bytes, Buffer.alloc(4), Buffer.alloc(4, 255)]) {
      expect(bodyLength(invalid, max)).toBeUndefined();
    }
    expect(bodyLength(header, bytes.length - 1)).toBeUndefined();
    for (const invalid of [
      header,
      header.subarray(1),
      bytes.subarray(0, -1),
      Buffer.concat([bytes, bytes]),
    ]) {
      expect(decodeReply(invalid, max)).toBeUndefined();
    }
    for (const extra of [0, 1]) {
      const padded = framed(json.padEnd(max - 4 + extra));
      expect(bodyLength(padded.subarray(0, 4), max + 1)).toBe(extra ? undefined : max - 4);
      expect(decodeReply(padded, max + 1)).toEqual(extra ? undefined : ready);
    }
  });

  it("never coerces byte inputs or limits", () => {
    const bytes = framed(JSON.stringify(ready));
    for (const invalid of [
      0,
      -1,
      NaN,
      Infinity,
      max + 0.5,
      Number.MAX_SAFE_INTEGER + 1,
      String(max) as unknown as number,
    ]) {
      expect(bodyLength(bytes.subarray(0, 4), invalid)).toBeUndefined();
      expect(decodeRequest(bytes, invalid)).toBeUndefined();
      expect(encodeRequest(ready, invalid)).toBeUndefined();
    }
    for (const invalid of [Array.from(bytes), new Int8Array(bytes), bytes.buffer]) {
      expect(decodeReply(invalid as unknown as Uint8Array, max)).toBeUndefined();
    }
  });
});

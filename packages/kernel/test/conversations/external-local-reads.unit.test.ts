import {
  type ConversationTarget,
  CtxReadError,
  type LocalTargetReadCall,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { mirrorScope, withMirrorScope } from "../../src/conversations/external/mirror-scope.js";
import {
  callLocalReadProvider,
  supportsLocalRead,
} from "../../src/conversations/external/service/local-reads.js";
import {
  issueLocalReadPerson,
  localReadOf,
  revokeLocalReadPerson,
} from "../../src/device-access/local-read-person.js";
import { issuePersonHandle, personOf } from "../../src/device-access/person-handles.js";

function binding() {
  return {
    method: "readLocalGoal" as const,
    extension: "local",
    orgId: "org",
    accountId: "owner",
    deviceId: "device",
    conversationId: "conversation",
    signal: new AbortController().signal,
    check: () => true,
  };
}

it("keeps a frozen read binding disjoint from ordinary person handles", () => {
  const input = binding();
  const person = issueLocalReadPerson(input);
  const expected = { ...input };
  input.deviceId = "another";
  expect(Object.isFrozen(person)).toBe(true);
  expect(Object.isFrozen(localReadOf(person))).toBe(true);
  expect(localReadOf(person)).toEqual(expected);
  expect(personOf(person)).toBeNull();
  expect(localReadOf(issuePersonHandle("org", "owner", "device"))).toBeNull();
  expect(localReadOf({ ...person })).toBeNull();
  expect(localReadOf(null)).toBeNull();
  revokeLocalReadPerson(person);
  expect(localReadOf(person)).toBeNull();
});

it("refuses aborted handles and invalidated caller authority", () => {
  const controller = new AbortController();
  const person = issueLocalReadPerson({ ...binding(), signal: controller.signal });
  controller.abort();
  expect(localReadOf(person)).toBeNull();
  let valid = true;
  const checked = issueLocalReadPerson({
    ...binding(),
    check: () => {
      if (!valid) throw new Error("expired");
      return true;
    },
  });
  valid = false;
  expect(localReadOf(checked)).toBeNull();
});

function scope() {
  return { ...binding(), observation: { state: "absent" } as const };
}

function catalog() {
  return {
    ...binding(),
    method: "readLocalCommands" as const,
    observation: {
      state: "reported" as const,
      source: "acp" as const,
      commands: [{ name: "help" }, { name: "next", acceptsInput: false }],
    },
  };
}

const v1 = { readLocalGoal: true, readLocalCommands: true } as const;

function provider(impl: Partial<ConversationTarget>) {
  return {
    extension: "local",
    config: { effective: "org" },
    impl: Object.assign(impl, { localReadInputV1: v1 }) as ConversationTarget,
  };
}

const mirror = () => mirrorScope("local", "org", "conversation");

it("binds one read to its method, caller and effective config, then revokes it", async () => {
  const input = scope();
  let handle: unknown;
  const target = provider({
    async readLocalGoal(a) {
      handle = a.person;
      expect(personOf(handle)).toBeNull();
      expect(Object.isFrozen(a.observation)).toBe(true);
      expect(localReadOf(handle)).toEqual({
        ...binding(),
        signal: a.signal,
        check: expect.any(Function),
      });
      expect(a).toEqual({
        orgId: input.orgId,
        accountId: input.accountId,
        deviceId: input.deviceId,
        conversationId: input.conversationId,
        config: target.config,
        method: input.method,
        observation: input.observation,
        person: handle,
        signal: a.signal,
      });
      return { state: "absent" };
    },
  });
  await expect(callLocalReadProvider(target, input, 1000)).resolves.toEqual({ state: "absent" });
  expect(localReadOf(handle)).toBeNull();
});

it("denies mirrors even under an outer scope and after the read returns", async () => {
  const input = scope();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detached!: Promise<void>;
  const target = provider({
    async readLocalCommands() {
      expect(mirror).toThrow(CtxReadError);
      withMirrorScope(input, () => expect(mirror).toThrow(CtxReadError));
      await Promise.resolve();
      expect(mirror).toThrow(CtxReadError);
      detached = wait.then(() => {
        expect(mirror).toThrow(CtxReadError);
      });
      return { state: "reported", source: "acp", commands: [{ name: "/help" }] };
    },
  });
  await withMirrorScope(input, async () => {
    const result = await callLocalReadProvider(
      target,
      {
        ...catalog(),
        observation: { state: "reported", source: "acp", commands: [{ name: "help" }] },
      },
      1000,
    );
    expect(result).toEqual({ state: "reported", source: "acp", commands: [{ name: "help" }] });
    expect(mirror()).toBe(input);
    release();
    await detached;
  });
  expect(mirror()).toBeUndefined();
});

it("never falls back to another method or accepts a mismatched extension", async () => {
  const send = vi.fn();
  const target = provider({ send, readLocalCommands: send });
  await expect(callLocalReadProvider(target, scope(), 1000)).resolves.toEqual({
    state: "unavailable",
    reason: "unsupported",
  });
  await expect(
    callLocalReadProvider(target, { ...scope(), method: "send" as "readLocalGoal" }, 1000),
  ).rejects.toThrow();
  await expect(
    callLocalReadProvider(target, { ...catalog(), extension: "wrong" }, 1000),
  ).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("rejects malformed and crossed observations and redacts diagnostics", async () => {
  for (const [method, value] of [
    ["readLocalGoal", { state: "reported", source: "acp", commands: [] }],
    ["readLocalCommands", { state: "absent" }],
    ["readLocalGoal", { state: "absent", objective: "private" }],
    ["readLocalCommands", undefined],
  ] as const) {
    const target = provider({ [method]: async () => value });
    await expect(
      callLocalReadProvider(target, method === "readLocalGoal" ? scope() : catalog(), 1000),
    ).rejects.toThrow("Invalid local read observation");
  }
  const target = provider({
    readLocalGoal: async () => {
      throw new Error("private");
    },
  });
  await expect(callLocalReadProvider(target, scope(), 1000)).rejects.toThrow("Local read failed");
});

it("checks authority before calling and after the provider returns", async () => {
  let live = false;
  const input = {
    ...scope(),
    check: () => {
      if (!live) throw new Error("expired");
      return true;
    },
  };
  const readLocalGoal = vi.fn(async () => {
    live = false;
    return { state: "absent" } as const;
  });
  await expect(callLocalReadProvider(provider({ readLocalGoal }), input, 1000)).rejects.toThrow();
  expect(readLocalGoal).not.toHaveBeenCalled();
  live = true;
  await expect(callLocalReadProvider(provider({ readLocalGoal }), input, 1000)).rejects.toThrow();
  expect(readLocalGoal).toHaveBeenCalledOnce();
});

it.each(["cancel", "expire"])(
  "drops late replies on %s and denies mirrors in abort listeners",
  async (end) => {
    vi.useFakeTimers();
    try {
      const outer = new AbortController();
      const input = { ...scope(), signal: outer.signal };
      let finish!: () => void;
      let started!: (a: LocalTargetReadCall) => void;
      const called = new Promise<LocalTargetReadCall>((resolve) => {
        started = resolve;
      });
      const denied = vi.fn();
      const target = provider({
        async readLocalGoal(a) {
          a.signal.addEventListener("abort", () => {
            try {
              mirror();
            } catch (error) {
              denied(error);
            }
          });
          started(a);
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return { state: "absent" };
        },
      });
      const pending = callLocalReadProvider(target, input, 1000);
      const a = await called;
      expect(localReadOf(a.person)).not.toBeNull();
      if (end === "cancel") outer.abort();
      else vi.advanceTimersByTime(1000);
      await expect(pending).rejects.toMatchObject({
        name: end === "cancel" ? "AbortError" : "TimeoutError",
      });
      expect(denied).toHaveBeenCalledWith(expect.any(CtxReadError));
      expect(localReadOf(a.person)).toBeNull();
      finish();
      await expect(
        callLocalReadProvider(target, { ...input, signal: AbortSignal.abort() }, 1000),
      ).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("denies mirrors in method lookup, thenable resolution and observation parsing", async () => {
  const phases: string[] = [];
  const assertDenied = (phase: string) => {
    expect(mirror).toThrow(CtxReadError);
    phases.push(phase);
  };
  const raw = new Proxy(
    { state: "absent" },
    {
      ownKeys(value) {
        assertDenied("parse");
        return Reflect.ownKeys(value);
      },
    },
  );
  const target = provider(
    Object.defineProperty({}, "readLocalGoal", {
      get() {
        assertDenied("lookup");
        return () => ({
          // biome-ignore lint/suspicious/noThenProperty: exercise a provider thenable
          then(resolve: (value: unknown) => void) {
            assertDenied("then");
            resolve(raw);
          },
        });
      },
    }),
  );
  await expect(callLocalReadProvider(target, scope(), 1000)).resolves.toEqual({ state: "absent" });
  expect(phases).toEqual(["lookup", "then", "parse"]);
});

it("rejects late results even before the deadline timer runs", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    const target = provider({
      async readLocalGoal(a) {
        clock.mockReturnValue(30_000);
        expect(localReadOf(a.person)).toBeNull();
        return { state: "absent" };
      },
    });
    await expect(callLocalReadProvider(target, scope(), 60_000)).rejects.toMatchObject({
      name: "TimeoutError",
    });
  } finally {
    clock.mockRestore();
  }
});

it("skips method lookup when the caller cancels before dispatch", async () => {
  const outer = new AbortController();
  const get = vi.fn();
  const target = provider(Object.defineProperty({}, "readLocalGoal", { get }));
  const result = callLocalReadProvider(target, { ...scope(), signal: outer.signal }, 1000);
  outer.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(get).not.toHaveBeenCalled();
});

it.each([
  ["false", (): boolean => false],
  ["void", (): undefined => undefined],
  ["async true", async (): Promise<boolean> => true],
  [
    "async rejection",
    async () => {
      throw new Error("invalid async check");
    },
  ],
  [
    "thenable",
    () => ({
      // biome-ignore lint/suspicious/noThenProperty: simulate an invalid thenable authority result
      then: (resolve: (value: boolean) => void) => resolve(true),
    }),
  ],
] as const)("refuses a %s authority result on lookup and before dispatch", async (_, invalid) => {
  let live = false;
  const input = { ...scope(), check: (() => live || invalid()) as () => boolean };
  const person = issueLocalReadPerson({ ...binding(), check: input.check });
  expect(localReadOf(person)).toBeNull();
  const readLocalGoal = vi.fn(async () => ({ state: "absent" }) as const);
  await expect(callLocalReadProvider(provider({ readLocalGoal }), input, 1000)).rejects.toThrow();
  expect(readLocalGoal).not.toHaveBeenCalled();
  live = true;
  expect(localReadOf(person)).toBeNull();
});

it("takes a private snapshot before dispatch and freezes a separate normalized copy", async () => {
  const input = catalog();
  const command = { name: "/help" };
  input.observation.commands[0] = command;
  let copy: unknown;
  const target = provider({
    async readLocalCommands({ observation, method }) {
      copy = observation;
      expect(method).toBe(input.method);
      expect(observation).toEqual(catalog().observation);
      expect(Object.isFrozen(observation)).toBe(true);
      if (observation.state !== "reported" || observation.source !== "acp") throw new Error();
      expect(Object.isFrozen(observation.commands)).toBe(true);
      expect(observation.commands.every(Object.isFrozen)).toBe(true);
      return observation;
    },
  });
  const pending = callLocalReadProvider(target, input, 1000);
  command.name = "changed";
  const result = await pending;
  expect(result).toEqual(catalog().observation);
  expect(result).not.toBe(copy);
  expect(result).not.toBe(input.observation);
});

it("rejects invalid input before invoking either callback", async () => {
  const read = vi.fn();
  const target = provider({ readLocalCommands: read, readLocalGoal: read });
  for (const input of [
    { ...scope(), observation: catalog().observation },
    { ...catalog(), observation: scope().observation },
    { ...scope(), observation: undefined },
    { ...scope(), observation: { state: "absent", private: "sensitive" } },
    {
      ...catalog(),
      observation: { state: "reported", source: "codex", controls: ["goal.read", "goal.clear"] },
    },
    {
      ...catalog(),
      observation: {
        ...catalog().observation,
        commands: Array.from({ length: 64 }, (_, i) => ({
          name: String(i),
          description: "x".repeat(512),
        })),
      },
    },
  ]) {
    await expect(
      callLocalReadProvider(target, input as ReturnType<typeof scope>, 1000),
    ).rejects.toThrow(/^Invalid local read observation$/);
  }
  expect(read).not.toHaveBeenCalled();
});

it("rejects reordered commands, missing optional fields and substituted goals", async () => {
  const { observation } = catalog();
  for (const commands of [
    [...observation.commands].reverse(),
    [{ name: "help" }, { name: "next" }],
  ]) {
    const target = provider({ readLocalCommands: async () => ({ ...observation, commands }) });
    await expect(callLocalReadProvider(target, catalog(), 1000)).rejects.toThrow(
      /^Invalid local read observation$/,
    );
  }
  const goal = {
    state: "present",
    status: "active",
    objective: "private",
    tokensUsed: 0,
    timeUsedSeconds: 1,
  } as const;
  const target = provider({ readLocalGoal: async () => ({ ...goal, objective: "replacement" }) });
  await expect(
    callLocalReadProvider(target, { ...scope(), observation: goal }, 1000),
  ).rejects.toThrow(/^Invalid local read observation$/);
});

it("requires explicit own support for the callable method and checks again at dispatch", async () => {
  const readLocalGoal = vi.fn();
  const get = vi.fn(() => true);
  for (const impl of [
    { readLocalGoal, localReadInputV1: Object.defineProperty({}, "readLocalGoal", { get }) },
    { readLocalGoal },
    { readLocalGoal, localReadInputV1: { readLocalCommands: true } },
    { readLocalGoal, localReadInputV1: { readLocalGoal: 1 } },
    { readLocalGoal, localReadInputV1: Object.create(v1) },
    Object.assign(Object.create({ localReadInputV1: v1 }), { readLocalGoal }),
    { readLocalGoal: true, localReadInputV1: v1 },
    { localReadInputV1: v1 },
  ]) {
    expect(supportsLocalRead(impl, "readLocalGoal")).toBe(false);
    await expect(callLocalReadProvider({ ...provider({}), impl }, scope(), 1000)).resolves.toEqual({
      state: "unavailable",
      reason: "unsupported",
    });
  }
  expect(get).not.toHaveBeenCalled();
  const flags = { readLocalGoal: true as const };
  const impl = Object.assign(provider({ readLocalGoal }).impl, { localReadInputV1: flags });
  expect(supportsLocalRead(impl, "readLocalGoal")).toBe(true);
  const pending = callLocalReadProvider({ ...provider({}), impl }, scope(), 1000);
  Reflect.deleteProperty(flags, "readLocalGoal");
  await expect(pending).resolves.toEqual({ state: "unavailable", reason: "unsupported" });
  expect(readLocalGoal).not.toHaveBeenCalled();
});

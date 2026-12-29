import {
  CONVERSATION_TARGET_EXTENSION_POINT,
  type ConversationTarget,
  CtxReadError,
  type LocalTargetReadCall,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { mirrorScope, withMirrorScope } from "../../src/conversations/external/mirror-scope.js";
import {
  callLocalReadProvider,
  prepareLocalRead,
  prepareServingLocalRead,
} from "../../src/conversations/external/service/local-reads.js";
import { createExtensionAuthority } from "../../src/ctx/create-ctx/authority.js";
import { createProviderGate } from "../../src/ctx/create-ctx/provider-gate.js";
import {
  issueLocalReadPerson,
  localReadOf,
  revokeLocalReadPerson,
} from "../../src/device-access/local-read-person.js";
import { issuePersonHandle, personOf } from "../../src/device-access/person-handles.js";
import type { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { isExtensionEnabled } from "../../src/extensions/enabled.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { bindLocalReads } from "../../src/extensions/isolated/revision/bind-local-reads.js";
import type { SendFn } from "../../src/extensions/isolated/revision/types.js";
import { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import { withOrgScope, withoutOrgScope } from "../../src/infra/database/org-scope.js";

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
    confirm: async (_signal: AbortSignal) => true,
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

function invoke(
  target: ReturnType<typeof provider>,
  input: Parameters<typeof callLocalReadProvider>[1],
  timeout: number,
) {
  const ticket = prepareLocalRead(target, input.method);
  if (!ticket) throw new Error("Missing test callback");
  return callLocalReadProvider(ticket, input, timeout);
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
        confirm: input.confirm,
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
  await expect(invoke(target, input, 1000)).resolves.toEqual({ state: "absent" });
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
    const result = await invoke(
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
  expect(prepareLocalRead(target, "readLocalGoal")).toBeUndefined();
  expect(prepareLocalRead(target, "send" as "readLocalGoal")).toBeUndefined();
  const ticket = prepareLocalRead(target, "readLocalCommands");
  if (!ticket) throw new Error();
  await expect(
    callLocalReadProvider(ticket as Parameters<typeof callLocalReadProvider>[0], scope(), 1000),
  ).rejects.toThrow();
  await expect(invoke(target, { ...catalog(), extension: "wrong" }, 1000)).rejects.toThrow();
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
      invoke(target, method === "readLocalGoal" ? scope() : catalog(), 1000),
    ).rejects.toThrow("Invalid local read observation");
  }
  const target = provider({
    readLocalGoal: async () => {
      throw new Error("private");
    },
  });
  await expect(invoke(target, scope(), 1000)).rejects.toThrow("Local read failed");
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
  await expect(invoke(provider({ readLocalGoal }), input, 1000)).rejects.toThrow();
  expect(readLocalGoal).not.toHaveBeenCalled();
  live = true;
  await expect(invoke(provider({ readLocalGoal }), input, 1000)).rejects.toThrow();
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
      const pending = invoke(target, input, 1000);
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
        invoke(target, { ...input, signal: AbortSignal.abort() }, 1000),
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
    new Proxy(
      { readLocalGoal: vi.fn() },
      {
        get(obj, key) {
          if (key !== "readLocalGoal") return Reflect.get(obj, key);
          assertDenied("lookup");
          return () => ({
            // biome-ignore lint/suspicious/noThenProperty: exercise a provider thenable
            then(resolve: (value: unknown) => void) {
              assertDenied("then");
              resolve(raw);
            },
          });
        },
      },
    ),
  );
  await expect(invoke(target, scope(), 1000)).resolves.toEqual({ state: "absent" });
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
    await expect(invoke(target, scope(), 60_000)).rejects.toMatchObject({
      name: "TimeoutError",
    });
  } finally {
    clock.mockRestore();
  }
});

it("skips authority refresh and dispatch when the caller cancels immediately", async () => {
  const outer = new AbortController();
  const confirm = vi.fn();
  const readLocalGoal = vi.fn();
  const result = invoke(
    provider({ readLocalGoal }),
    { ...scope(), confirm, signal: outer.signal },
    1000,
  );
  outer.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(confirm).not.toHaveBeenCalled();
  expect(readLocalGoal).not.toHaveBeenCalled();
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
  await expect(invoke(provider({ readLocalGoal }), input, 1000)).rejects.toThrow();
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
  const pending = invoke(target, input, 1000);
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
    await expect(invoke(target, input as ReturnType<typeof scope>, 1000)).rejects.toThrow(
      /^Invalid local read observation$/,
    );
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
    await expect(invoke(target, catalog(), 1000)).rejects.toThrow(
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
  await expect(invoke(target, { ...scope(), observation: goal }, 1000)).rejects.toThrow(
    /^Invalid local read observation$/,
  );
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
    expect(prepareLocalRead({ ...provider({}), impl }, "readLocalGoal")).toBeUndefined();
  }
  expect(
    prepareLocalRead(
      provider(Object.defineProperty({}, "readLocalGoal", { get })),
      "readLocalGoal",
    ),
  ).toBeUndefined();
  expect(get).not.toHaveBeenCalled();
  const flags = { readLocalGoal: true as const };
  const impl = Object.assign(provider({ readLocalGoal }).impl, { localReadInputV1: flags });
  const pending = invoke({ ...provider({}), impl }, scope(), 1000);
  Reflect.deleteProperty(flags, "readLocalGoal");
  await expect(pending).rejects.toThrow();
  expect(readLocalGoal).not.toHaveBeenCalled();
});

it.each(["callback", "config", "implementation", "extension", "authority"])(
  "rejects changed %s during the final refresh",
  async (change) => {
    const readLocalGoal = vi.fn();
    const replacement = vi.fn();
    const target = provider({ readLocalGoal });
    let live = true;
    const confirm = vi.fn(async (signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      if (change === "callback") target.impl.readLocalGoal = replacement;
      if (change === "config") target.config = { effective: "new" };
      if (change === "implementation") target.impl = provider({ readLocalGoal: replacement }).impl;
      if (change === "extension") target.extension = "different";
      if (change === "authority") live = false;
      return true;
    });
    await expect(invoke(target, { ...scope(), confirm, check: () => live }, 1000)).rejects.toThrow(
      /^Local read failed$/,
    );
    expect(confirm).toHaveBeenCalledOnce();
    expect(readLocalGoal).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  },
);

it("requires positive confirmation and contains refresh diagnostics", async () => {
  const readLocalGoal = vi.fn();
  for (const confirm of [
    undefined,
    () => true,
    async () => false,
    async () => {
      throw new Error("secret");
    },
  ]) {
    await expect(
      invoke(
        provider({ readLocalGoal }),
        { ...scope(), confirm } as ReturnType<typeof scope>,
        1000,
      ),
    ).rejects.toThrow(/^Local read failed$/);
  }
  expect(readLocalGoal).not.toHaveBeenCalled();
});

it("aborts an outstanding refresh and ignores its late success", async () => {
  const outer = new AbortController();
  const readLocalGoal = vi.fn();
  let start!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    start = resolve;
  });
  let finish!: (allowed: boolean) => void;
  const grant = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const pending = invoke(
    provider({ readLocalGoal }),
    {
      ...scope(),
      signal: outer.signal,
      confirm(signal) {
        start(signal);
        return grant;
      },
    },
    1000,
  );
  const signal = await started;
  outer.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(signal.aborted).toBe(true);
  finish(true);
  await Promise.resolve();
  expect(readLocalGoal).not.toHaveBeenCalled();
});

it("consumes only the exact ticket and calls the pinned registry wrapper once", async () => {
  const raw = vi.fn();
  const wrapper = vi.fn(async () => ({ state: "absent" }));
  const lookup = vi.fn(() => wrapper);
  const target = provider(
    new Proxy(
      { readLocalGoal: raw },
      {
        get(obj, key) {
          return key === "readLocalGoal" ? lookup() : Reflect.get(obj, key);
        },
      },
    ),
  );
  const ticket = prepareLocalRead(target, "readLocalGoal");
  if (!ticket) throw new Error();
  expect(Reflect.ownKeys(ticket)).toEqual([]);
  await expect(callLocalReadProvider({ ...ticket }, scope(), 1000)).rejects.toThrow();
  await expect(callLocalReadProvider(ticket, scope(), 1000)).resolves.toEqual({ state: "absent" });
  await expect(callLocalReadProvider(ticket, scope(), 1000)).rejects.toThrow();
  expect(lookup).toHaveBeenCalledOnce();
  expect(wrapper).toHaveBeenCalledOnce();
  expect(raw).not.toHaveBeenCalled();
});

function throughGate(impl: object, check = async () => true, confirmedAllows = () => true) {
  const authority = createExtensionAuthority(
    {
      leases: { open: () => ({ check, confirmedAllows, refusalOf: () => "unconfirmed" }) },
    } as unknown as Parameters<typeof createExtensionAuthority>[0],
    "local",
    {} as Parameters<typeof createExtensionAuthority>[2],
    new AbortController().signal,
  );
  const shell = createProviderGate(authority)(impl, CONVERSATION_TARGET_EXTENSION_POINT);
  return { ...provider({}), impl: new Proxy(shell, {}) as ConversationTarget };
}

it("accepts the generated conversation target getter and refreshes after the permission gate", async () => {
  const order: string[] = [];
  const target = throughGate(
    {
      localReadInputV1: v1,
      async readLocalGoal() {
        order.push("read");
        return { state: "absent" };
      },
    },
    async () => {
      order.push("lease");
      return true;
    },
  );
  const confirm = async () => {
    order.push("confirm");
    return true;
  };
  expect(Object.getOwnPropertyDescriptor(target.impl, "localReadInputV1")?.get).toBeTypeOf(
    "function",
  );
  await expect(invoke(target, { ...scope(), confirm }, 1000)).resolves.toEqual({ state: "absent" });
  expect(order).toEqual(["confirm", "lease", "confirm", "read"]);
});

it("refuses inherited or accessor-backed opt-ins and methods under the real provider gate", () => {
  const get = vi.fn(() => v1);
  const readLocalGoal = vi.fn();
  for (const impl of [
    Object.assign(Object.create({ localReadInputV1: v1 }), { readLocalGoal }),
    Object.assign(Object.create({ readLocalGoal }), { localReadInputV1: v1 }),
    Object.defineProperty({ readLocalGoal }, "localReadInputV1", { get }),
    Object.defineProperty({ localReadInputV1: v1 }, "readLocalGoal", { get }),
    { readLocalGoal, localReadInputV1: Object.defineProperty({}, "readLocalGoal", { get }) },
  ])
    expect(prepareLocalRead(throughGate(impl), "readLocalGoal")).toBeUndefined();
  expect(get).not.toHaveBeenCalled();
});

it.each(["method", "flags", "opt-in", "lease", "confirmation"])(
  "rejects a changed %s during the provider gate wait",
  async (change) => {
    const readLocalGoal = vi.fn();
    const replacement = vi.fn();
    const raw = { readLocalGoal, localReadInputV1: { readLocalGoal: true } };
    let valid = true;
    const target = throughGate(
      raw,
      async () => {
        if (change === "method") raw.readLocalGoal = replacement;
        if (change === "flags") raw.localReadInputV1 = { readLocalGoal: true };
        if (change === "opt-in") raw.localReadInputV1.readLocalGoal = false;
        valid = false;
        return true;
      },
      () => valid || change !== "lease",
    );
    await expect(
      invoke(target, { ...scope(), confirm: async () => valid || change !== "confirmation" }, 1000),
    ).rejects.toThrow("Local read failed");
    expect(readLocalGoal).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  },
);

vi.mock("../../src/extensions/enabled.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/enabled.js")>()),
  isExtensionEnabled: vi.fn(),
}));

function servingFixture(impl: object) {
  const input = { ...scope(), extension: "local-agents", confirm: vi.fn(async () => true) };
  const grant = {
    generation: 42,
    realm: "in-process",
    sha256: null,
    version: "1",
    sha512: "a".repeat(128),
  } as const;
  const entry = { plugin: input.extension, capability: CONVERSATION_TARGET_EXTENSION_POINT, impl };
  const entries = [entry];
  let confirmed = false;
  const check = vi.fn(() => confirmed);
  const confirm = vi.fn(async () => {
    confirmed = true;
    return true;
  });
  const instance = { pinLocalReadGrant: vi.fn(() => ({ check, confirm })) };
  const owner = vi.fn((candidate: unknown) => (candidate === entry ? instance : undefined));
  const enabled = vi.mocked(isExtensionEnabled).mockReset().mockResolvedValue(true);
  const get = vi.fn<EffectiveConfigs["get"]>(
    async () => ({ ok: true, config: { key: 7 }, source: "copy" }) as const,
  );
  const serving = new ExtensionPointServing(
    { db: {} } as never,
    { list: () => entries, servingLocalReadInstance: owner } as never,
    { get },
    {} as never,
  );
  const prepare = () =>
    prepareServingLocalRead(serving, input.orgId, grant, input.method, input.signal);
  const ready = async () => {
    const ticket = await prepare();
    if (!ticket) throw Error("No serving ticket");
    return ticket;
  };
  return { input, entries, grant, check, confirm, instance, owner, enabled, get, prepare, ready };
}

it("reconfirms the same serving registration and owner after the direct gate wait", () =>
  withOrgScope("org", async () => {
    const readLocalGoal = vi.fn(async ({ config }: LocalTargetReadCall) => {
      expect(config).toEqual({ key: 7 });
      return { state: "absent" };
    });
    const f = servingFixture(throughGate({ readLocalGoal, localReadInputV1: v1 }).impl);
    const ticket = await f.ready();
    expect(Reflect.ownKeys(ticket)).toEqual([]);
    expect(f.instance.pinLocalReadGrant).toHaveBeenCalledWith(f.grant);
    expect(readLocalGoal).not.toHaveBeenCalled();
    await expect(callLocalReadProvider(ticket, f.input, 1000)).resolves.toEqual(
      f.input.observation,
    );
    expect(f.enabled).toHaveBeenCalledWith({}, "org", "local-agents");
    expect(f.get).toHaveBeenCalledWith("org", "local-agents");
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(f.confirm).toHaveBeenCalledTimes(3);
    expect(f.input.confirm).toHaveBeenCalledTimes(2);
    await expect(callLocalReadProvider(ticket, f.input, 1000)).rejects.toThrow();
    expect(readLocalGoal).toHaveBeenCalledOnce();
  }));

it("refuses missing support, undeclared hooks, ambiguity and mismatched orgs before config", async () => {
  const configured = vi.fn();
  const impl = { readLocalGoal: vi.fn(), localReadInputV1: v1 };
  const f = servingFixture(impl);
  await expect(withOrgScope("other", f.prepare)).resolves.toBeUndefined();
  await withOrgScope("org", async () => {
    f.entries.push(...f.entries);
    await expect(f.prepare()).resolves.toBeUndefined();
    f.entries.pop();
    Reflect.deleteProperty(impl, "localReadInputV1");
    await expect(f.prepare()).resolves.toBeUndefined();
    Object.assign(impl, { localReadInputV1: v1 });
    Object.defineProperty(impl, "configured", { get: configured });
    await expect(f.prepare()).resolves.toBeUndefined();
  });
  expect(configured).not.toHaveBeenCalled();
  expect(f.get).not.toHaveBeenCalled();
});

it.each(["abort", "withdraw", "method", "disabled", "invalid", "lease"])(
  "discards the local read during preparation on %s",
  (reason) =>
    withOrgScope("org", async () => {
      const impl = { readLocalGoal: vi.fn(), localReadInputV1: v1 };
      const f = servingFixture(impl);
      const controller = new AbortController();
      f.input.signal = controller.signal;
      if (reason === "disabled") f.enabled.mockResolvedValue(false);
      f.get.mockImplementation(async () => {
        if (reason === "abort") controller.abort();
        if (reason === "withdraw") f.owner.mockReturnValue(undefined);
        if (reason === "method") impl.readLocalGoal = vi.fn();
        if (reason === "invalid") return { ok: false, issues: [] };
        if (reason === "lease") f.check.mockReturnValue(false);
        return { ok: true, config: {}, source: "copy" };
      });
      await expect(f.prepare()).resolves.toBeUndefined();
      expect(impl.readLocalGoal).not.toHaveBeenCalled();
    }),
);

it.each(["org", "context", "signal", "withdraw", "config", "lease", "owner", "epoch"])(
  "drops a prepared read after a change in %s",
  (change) =>
    withOrgScope("org", async () => {
      const readLocalGoal = vi.fn();
      const f = servingFixture({ readLocalGoal, localReadInputV1: v1 });
      const ticket = await f.ready();
      if (change === "org") f.input.orgId = "another";
      if (change === "signal") f.input.signal = new AbortController().signal;
      if (change === "config")
        f.get.mockResolvedValue({ ok: true, config: { key: 8 }, source: "copy" });
      if (change === "lease") f.confirm.mockResolvedValue(false);
      f.input.confirm.mockImplementation(async () => {
        if (change === "withdraw") f.owner.mockReturnValue(undefined);
        if (change === "epoch") f.check.mockReturnValue(false);
        return change !== "owner";
      });
      await expect(
        withOrgScope(change === "context" ? "other" : "org", () =>
          callLocalReadProvider(ticket, f.input, 1000),
        ),
      ).rejects.toThrow();
      expect(readLocalGoal).not.toHaveBeenCalled();
    }),
);

it("checks the same grant and caller again inside isolated dispatch", () =>
  withOrgScope("org", async () => {
    const dispatch = vi.fn();
    const send: SendFn = async (_id, _build, meta, options) => {
      const read = options?.exchange?.localRead?.();
      if (!read || !meta?.signal) throw Error();
      if (await read.confirm(meta.signal)) dispatch();
      throw Error("refused");
    };
    const f = servingFixture(
      bindLocalReads(
        { kind: "conversation-target", id: "conversation-target", localReadInputV1: v1 },
        send,
        "local-agents",
      ),
    );
    const ticket = await f.ready();
    f.input.confirm.mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(callLocalReadProvider(ticket, f.input, 1000)).rejects.toThrow("Local read failed");
    expect(f.input.confirm).toHaveBeenCalledTimes(2);
    expect(f.confirm).toHaveBeenCalledTimes(3);
    expect(dispatch).not.toHaveBeenCalled();
  }));

it("accepts a bound isolated broker reply outside the request context", () =>
  withOrgScope("org", async () => {
    const broker = createIsolatedBroker({
      ctx: {} as never,
      plugin: "local-agents",
      current: () => true,
      network: async () => false,
      effects: vi.fn(),
      keys: vi.fn(),
    });
    const lane = {
      mode: "org",
      role: "api",
      orgId: "org",
      invocation: "inv",
      lane: "lane",
      revision: "rev",
    } as const;
    const codec = new CodecInvocation<unknown, unknown>(lane, {
      maxReferences: 0,
      maxTimeoutMs: 10000,
      parentDeadline: performance.now() + 10000,
      sinkBytes: 32768,
    });
    const send: SendFn = async (_id, build, meta, options) => {
      const read = options?.exchange?.localRead?.();
      if (
        !read ||
        !meta?.signal ||
        typeof build !== "function" ||
        !options?.finish ||
        !(await read.confirm(meta.signal))
      )
        throw Error();
      build(codec, meta.config);
      const bytes = Buffer.from('{"state":"absent"}');
      const invocation = { ...lane, codec, signal: codec.signal, ...options.exchange };
      await withoutOrgScope(() =>
        broker("broker.codec.write", [bytes], invocation, codec.signal, lane),
      );
      return options.finish(bytes.length, codec);
    };
    try {
      const f = servingFixture(
        bindLocalReads(
          { kind: "conversation-target", id: "conversation-target", localReadInputV1: v1 },
          send,
          "local-agents",
        ),
      );
      const ticket = await f.ready();
      await expect(callLocalReadProvider(ticket, f.input, 1000)).resolves.toEqual(
        f.input.observation,
      );
      expect(f.input.confirm).toHaveBeenCalledTimes(2);
      expect(f.confirm).toHaveBeenCalledTimes(3);
    } finally {
      codec.close();
    }
  }));

import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type DeviceProjectReach,
  FileSystemGoneError,
  instanceSupported,
  isPermissionProfile,
  isSandboxGoneError,
  isSandboxOperationOutcomeUnknownError,
  isSandboxPermissionUnsupportedError,
  isSandboxScopeDeniedError,
  isSandboxScopeValidationError,
  isSandboxWorkUnsettledError,
  matchesProjectReachAck,
  parseSandboxBrowseScope,
  parseSandboxExecutionRef,
  parseSandboxOperationRef,
  parseSandboxOperationScope,
  parseSandboxPreparationScope,
  type SandboxBackground,
  type SandboxBrowse,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
  SandboxScopeValidationError,
  SandboxWorkUnsettledError,
} from "../src/index.js";

describe("matchesProjectReachAck", () => {
  it("requires both the negotiated reach and the instance generation in a success reply", () => {
    const ceiling: DeviceProjectReach = "paths";
    const expected = { ceiling, instanceGeneration: "17" };
    expect(matchesProjectReachAck(expected, { ...expected })).toBe(true);
    expect(matchesProjectReachAck(expected, undefined)).toBe(false);
    expect(matchesProjectReachAck(expected, { ...expected, ceiling: "machine" })).toBe(false);
    expect(matchesProjectReachAck(expected, { ...expected, ceiling: "workspace" })).toBe(false);
    expect(matchesProjectReachAck(expected, { ...expected, instanceGeneration: "18" })).toBe(false);
  });
});

describe("instanceSupported", () => {
  const instance = {
    version: 2,
    boundary: "instance",
    restricted: null,
    network: { openPublic: true, allowlist: true, perOperationHosts: false },
    outsideSandbox: false,
    background: true,
  } as const;
  it("is true for an instance boundary with no unavailable reason", () => {
    expect(instanceSupported(instance)).toBe(true);
  });
  it("is false for an instance report naming why it is unavailable (a stale image)", () => {
    expect(
      instanceSupported({
        ...instance,
        network: { openPublic: false, allowlist: false, perOperationHosts: false },
        background: false,
        unavailableReason: "The instance runs a stale image",
      }),
    ).toBe(false);
  });
  it("is false for an operation boundary", () => {
    expect(instanceSupported({ ...instance, boundary: "operation" })).toBe(false);
  });
});

describe("isPermissionProfile", () => {
  it.each(["request-approval", "approve-for-me", "full-access"])("accepts %s", (value) => {
    expect(isPermissionProfile(value)).toBe(true);
  });

  it("rejects legacy modes, unknown names, inherited keys and non-string inputs", () => {
    for (const value of [
      "auto",
      "sandbox",
      "unknown",
      "",
      " full-access",
      "Full-access",
      "constructor",
      "toString",
      "__proto__",
      undefined,
      null,
      true,
      1,
      {},
      ["full-access"],
      { toString: () => "full-access" },
    ]) {
      expect(isPermissionProfile(value)).toBe(false);
    }
  });
});

describe.each([
  {
    name: "SandboxPermissionUnsupportedError",
    tag: "sandboxPermissionUnsupported",
    ErrorClass: SandboxPermissionUnsupportedError,
    isError: isSandboxPermissionUnsupportedError,
  },
  {
    name: "SandboxScopeDeniedError",
    tag: "sandboxScopeDenied",
    ErrorClass: SandboxScopeDeniedError,
    isError: isSandboxScopeDeniedError,
  },
  {
    name: "SandboxScopeValidationError",
    tag: "sandboxScopeValidation",
    ErrorClass: SandboxScopeValidationError,
    isError: isSandboxScopeValidationError,
  },
  {
    name: "SandboxOperationOutcomeUnknownError",
    tag: "sandboxOperationOutcomeUnknown",
    ErrorClass: SandboxOperationOutcomeUnknownError,
    isError: isSandboxOperationOutcomeUnknownError,
  },
])("$name", ({ name, tag, ErrorClass, isError }) => {
  it("preserves the caller's message and cause and is distinct from a gone instance", () => {
    const cause = new Error("The requested operation could not be authorized.");
    const message = "Choose a supported permission profile and retry the operation.";
    const error = new ErrorClass(message, { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(message);
    expect(error.cause).toBe(cause);
    expect(isError(error)).toBe(true);
    expect(isSandboxGoneError(error)).toBe(false);
    expect(isError(new ErrorClass(message))).toBe(true);
  });

  it("recognizes matching Error instances from another SDK copy", () => {
    const error = Object.assign(new Error("Operation refused."), { name, [tag]: true });
    expect(isError(error)).toBe(true);
  });

  it("requires an Error with both the exact name and a true tag", () => {
    // the permission-unsupported predicate is tag-only: a subclass carries its own name
    const tagOnly = name === "SandboxPermissionUnsupportedError";
    for (const error of [
      new Error("Operation failed."),
      new SandboxGoneError("Instance gone."),
      new FileSystemGoneError("File system gone."),
      ...(tagOnly ? [] : [Object.assign(new Error("Wrong name."), { [tag]: true })]),
      Object.assign(new Error("Missing tag."), { name }),
      Object.assign(new Error("False tag."), { name, [tag]: false }),
      Object.assign(new Error("Non-boolean tag."), { name, [tag]: "true" }),
      { name, [tag]: true },
      null,
      undefined,
    ]) {
      expect(isError(error)).toBe(false);
    }
  });
});

const validationError = expect.objectContaining({
  name: "SandboxScopeValidationError",
  sandboxScopeValidation: true,
});

const operationScope = () => ({
  operationId: "operation-1",
  admitBeforeMs: 1_800_000_000_000,
  deviceId: "device-1",
  rootConversationId: "root-1",
  profileRevision: 0,
  ceilingRevision: "ceiling-1",
  profile: "approve-for-me",
  actor: { accountId: "account-1", conversationId: "child-1", runId: "run-1" },
  tag: "operation-1",
  filesystem: { kind: "scoped", projectRoot: "/project", writeRoots: ["/project/output"] },
  network: { kind: "allowlist", hosts: ["example.com", "*.example.org"] },
});

const browseScope = () => ({
  operationId: "browse-1",
  admitBeforeMs: 1_800_000_000_000,
  deviceId: "device-1",
  accountId: "account-1",
  ceilingRevision: "ceiling-1",
  readRoots: ["/"],
  tag: "browse-1",
});

const preparationScope = () => ({
  operationId: "prepare-1",
  deviceId: "device-1",
  purpose: "skills",
  writeRoots: ["/skills"],
  tag: "prepare-1",
});

const executionRef = () => ({
  executionId: "execution-1",
  operationId: "operation-1",
  instanceId: "instance-1",
  instanceGeneration: "generation-1",
});

describe("immutable operation scope parsing", () => {
  it("copies and deeply freezes all nested grants and actor fields", () => {
    const input = operationScope();
    const parsed = parseSandboxOperationScope(input);
    input.actor.accountId = "other-account";
    input.filesystem.projectRoot = "/private";
    input.filesystem.writeRoots[0] = "/";
    input.network.hosts.push("other.example.com");
    expect(parsed).toEqual(operationScope());
    expect(parsed).not.toBe(input);
    for (const value of [parsed, parsed.actor, parsed.filesystem, parsed.network]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    if (parsed.filesystem.kind !== "scoped" || parsed.network.kind !== "allowlist") {
      throw new Error("Expected scoped filesystem and allowlist grants.");
    }
    for (const value of [parsed.filesystem.writeRoots, parsed.network.hosts]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  it("accepts strict variants, empty grants and explicitly supplied root paths", () => {
    expect(
      parseSandboxOperationScope({
        ...operationScope(),
        profile: "full-access",
        filesystem: { kind: "device" },
        network: { kind: "environment" },
        actor: { accountId: "a", conversationId: "c" },
      }).filesystem,
    ).toEqual({ kind: "device" });
    expect(
      parseSandboxOperationScope({
        ...operationScope(),
        profile: "request-approval",
        filesystem: { kind: "scoped", projectRoot: "/", writeRoots: [] },
        network: { kind: "none" },
      }).network,
    ).toEqual({ kind: "none" });
    expect(
      parseSandboxOperationScope({
        ...operationScope(),
        filesystem: { kind: "scoped", projectRoot: null, writeRoots: [] },
        network: { kind: "allowlist", hosts: [] },
      }).filesystem,
    ).toEqual({ kind: "scoped", projectRoot: null, writeRoots: [] });
  });

  it("a scoped filesystem carries projectRoot and writeRoots, never readRoots", () => {
    const base = operationScope();
    expect(
      parseSandboxOperationScope({
        ...base,
        filesystem: { kind: "scoped", projectRoot: "/w/p", writeRoots: ["/w/p"] },
      }).filesystem,
    ).toEqual({ kind: "scoped", projectRoot: "/w/p", writeRoots: ["/w/p"] });
    expect(() =>
      parseSandboxOperationScope({
        ...base,
        filesystem: { kind: "scoped", projectRoot: null, readRoots: [], writeRoots: [] },
      }),
    ).toThrow(SandboxScopeValidationError);
    // the protocol 4 shape: read roots and no project root
    expect(() =>
      parseSandboxOperationScope({
        ...base,
        filesystem: { kind: "scoped", readRoots: ["/w/p"], writeRoots: ["/w/p"] },
      }),
    ).toThrow(SandboxScopeValidationError);
  });

  it.each([
    undefined,
    "",
    "relative",
    "/a//b",
    "/../secret",
    "/a\u0000b",
    `/${"a".repeat(4096)}`,
    ["/w"],
    1,
  ])("rejects a missing or malformed projectRoot: %j", (projectRoot) => {
    const filesystem: Record<string, unknown> = { kind: "scoped", writeRoots: [] };
    if (projectRoot !== undefined) filesystem.projectRoot = projectRoot;
    expect(() => parseSandboxOperationScope({ ...operationScope(), filesystem })).toThrow(
      validationError,
    );
  });

  it.each([
    { profile: "auto" },
    { profileRevision: -1 },
    { profileRevision: 0.5 },
    { profileRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ceilingRevision: "" },
    { ceilingRevision: "r".repeat(129) },
    { actor: { accountId: "a" } },
    { actor: { accountId: "a", conversationId: "c", admin: true } },
    { actor: { accountId: "a", conversationId: "c", runId: "" } },
    { tag: "invalid.tag" },
    { tag: "a".repeat(65) },
    { filesystem: { kind: "unknown" } },
    { filesystem: { kind: "device", readRoots: [] } },
    { filesystem: { kind: "device", projectRoot: null } },
    { network: { kind: "open-public", hosts: [] } },
    { network: { kind: "open" } },
    { network: { kind: "public" } },
    { network: { kind: "host-environment" } },
    { network: { kind: "Environment" } },
    { network: { kind: "none", hosts: [] } },
    { network: { kind: "environment", hosts: [] } },
    { network: { kind: "allowlist", hosts: ["127.0.0.1"] } },
    { network: { kind: "allowlist", hosts: ["https://example.com"] } },
    { network: { kind: "allowlist", hosts: ["a".repeat(254)] } },
    { network: { kind: "allowlist", hosts: Array(101).fill("example.com") } },
  ])("rejects invalid or unknown operation fields: %j", (patch) => {
    expect(() => parseSandboxOperationScope({ ...operationScope(), ...patch })).toThrow(
      validationError,
    );
  });

  it("accepts exact maximum bounds without coercing revisions or deadlines", () => {
    const parsed = parseSandboxOperationScope({
      ...operationScope(),
      operationId: "o".repeat(128),
      ceilingRevision: "r".repeat(128),
      profileRevision: Number.MAX_SAFE_INTEGER,
      admitBeforeMs: Number.MAX_SAFE_INTEGER,
      tag: "a".repeat(64),
      filesystem: { kind: "scoped", projectRoot: "/", writeRoots: Array(64).fill("/") },
      network: { kind: "allowlist", hosts: Array(100).fill("example.com") },
    });
    expect(parsed.profileRevision).toBe(Number.MAX_SAFE_INTEGER);
    expect(parsed.admitBeforeMs).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each(["request-approval", "approve-for-me", "full-access"])(
    "accepts the open public network with a scoped filesystem for %s",
    (profile) => {
      const parsed = parseSandboxOperationScope({
        ...operationScope(),
        profile,
        network: { kind: "open-public" },
      });
      expect(parsed.network).toEqual({ kind: "open-public" });
      expect(Object.isFrozen(parsed.network)).toBe(true);
      expect(parsed.filesystem.kind).toBe("scoped");
    },
  );

  it.each([
    { kind: "scoped", projectRoot: null, writeRoots: [] },
    { kind: "scoped", projectRoot: "/", writeRoots: ["/"] },
  ])("rejects the environment network without the device filesystem: %j", (filesystem) => {
    for (const profile of ["request-approval", "approve-for-me", "full-access"])
      expect(() =>
        parseSandboxOperationScope({
          ...operationScope(),
          profile,
          filesystem,
          network: { kind: "environment" },
        }),
      ).toThrow(/network\.kind: environment requires the device filesystem/);
  });

  it("rejects the device filesystem without the environment network (the pair goes both ways)", () => {
    for (const network of [
      { kind: "none" },
      { kind: "open-public" },
      { kind: "allowlist", hosts: ["example.com"] },
    ])
      expect(() =>
        parseSandboxOperationScope({
          ...operationScope(),
          filesystem: { kind: "device" },
          network,
        }),
      ).toThrow(/filesystem\.kind: device requires the environment network/);
  });

  it.each(["request-approval", "approve-for-me"])(
    "preserves explicit expanded grants for %s without inferring policy",
    (profile) => {
      const parsed = parseSandboxOperationScope({
        ...operationScope(),
        profile,
        filesystem: { kind: "device" },
        network: { kind: "environment" },
      });
      expect(parsed.profile).toBe(profile);
      expect(parsed.filesystem).toEqual({ kind: "device" });
      expect(parsed.network).toEqual({ kind: "environment" });
    },
  );
});

describe.each([
  { name: "operation", parse: parseSandboxOperationScope, make: operationScope },
  { name: "browse", parse: parseSandboxBrowseScope, make: browseScope },
  { name: "preparation", parse: parseSandboxPreparationScope, make: preparationScope },
])("$name project reach authority", ({ parse, make }) => {
  it("preserves the ceiling and generation on an immutable grant", () => {
    const authority = { ceiling: "paths", instanceGeneration: "17" };
    const parsed = parse({ ...make(), projectReach: authority });
    expect(parsed).toHaveProperty("projectReach", authority);
    expect(Object.isFrozen(Reflect.get(parsed, "projectReach"))).toBe(true);
    expect(parse(make())).not.toHaveProperty("projectReach");
  });

  it("rejects malformed, unbound or extra authority fields", () => {
    for (const projectReach of [
      undefined,
      { ceiling: "all", instanceGeneration: "17" },
      { ceiling: "paths", instanceGeneration: null },
      { ceiling: "workspace", instanceGeneration: "17:18" },
      { ceiling: "machine", instanceGeneration: "17", roots: [] },
    ]) {
      expect(() => parse({ ...make(), projectReach })).toThrow(SandboxScopeValidationError);
    }
  });
});

describe.each([
  { name: "operation", parse: parseSandboxOperationScope, make: operationScope },
  { name: "browse", parse: parseSandboxBrowseScope, make: browseScope },
  { name: "preparation", parse: parseSandboxPreparationScope, make: preparationScope },
  { name: "execution reference", parse: parseSandboxExecutionRef, make: executionRef },
  {
    name: "operation reference",
    parse: parseSandboxOperationRef,
    make: () => ({ operationId: "operation-1", admitBeforeMs: 1_800_000_000_000 }),
  },
])("strict $name parser", ({ parse, make }) => {
  it("returns a frozen copy and rejects missing, unknown and invalid ID fields", () => {
    const input = make();
    const parsed = parse(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(parse(Object.assign(Object.create(null), input))).toEqual(input);
    for (const value of [
      null,
      [],
      {},
      { ...input, extra: true },
      { ...input, operationId: "" },
      { ...input, operationId: "o".repeat(129) },
      { ...input, operationId: 1 },
    ]) {
      expect(() => parse(value)).toThrow(validationError);
    }
    for (const key of Object.keys(input)) {
      const missing = { ...input } as Record<string, unknown>;
      delete missing[key];
      expect(() => parse(missing)).toThrow(validationError);
    }
  });

  it("rejects inherited data, accessors and hidden unknown keys without evaluating getters", () => {
    const inherited = Object.create(make());
    expect(() => parse(inherited)).toThrow(validationError);
    const getter = Object.defineProperty(make(), "operationId", {
      get() {
        throw new Error("Getter must not execute.");
      },
      enumerable: true,
    });
    expect(() => parse(getter)).toThrow(validationError);
    expect(() => parse(Object.defineProperty(make(), "extra", { value: true }))).toThrow(
      validationError,
    );
    expect(() => parse({ ...make(), [Symbol("extra")]: true })).toThrow(validationError);
  });

  it("rejects missing required fields even when Object.prototype supplies valid data", () => {
    const input = make() as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      const missing = { ...input };
      delete missing[key];
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
      let failure: unknown;
      try {
        Object.defineProperty(Object.prototype, key, {
          configurable: true,
          writable: true,
          value: input[key],
        });
        try {
          parse(missing);
        } catch (error) {
          failure = error;
        }
      } finally {
        if (previous) Object.defineProperty(Object.prototype, key, previous);
        else Reflect.deleteProperty(Object.prototype, key);
      }
      expect(failure, key).toEqual(validationError);
    }
  });

  it("rejects missing required fields without invoking Object.prototype getters", () => {
    const input = make() as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      const missing = { ...input };
      delete missing[key];
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
      let reads = 0;
      let failure: unknown;
      try {
        Object.defineProperty(Object.prototype, key, {
          configurable: true,
          get() {
            reads++;
            return input[key];
          },
        });
        try {
          parse(missing);
        } catch (error) {
          failure = error;
        }
      } finally {
        if (previous) Object.defineProperty(Object.prototype, key, previous);
        else Reflect.deleteProperty(Object.prototype, key);
      }
      expect(reads, key).toBe(0);
      expect(failure, key).toEqual(validationError);
    }
  });
});

describe.each([
  { parse: parseSandboxOperationScope, make: operationScope },
  { parse: parseSandboxBrowseScope, make: browseScope },
  { parse: parseSandboxOperationRef, make: () => ({ operationId: "op", admitBeforeMs: 1 }) },
])("admission deadline validation", ({ parse, make }) => {
  it("rejects nonpositive, unsafe and non-integer deadlines but does not perform a clock lookup", () => {
    for (const admitBeforeMs of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "123"]) {
      expect(() => parse({ ...make(), admitBeforeMs })).toThrow(validationError);
    }
    expect(parse({ ...make(), admitBeforeMs: 1 }).admitBeforeMs).toBe(1);
  });
});

describe("browse and preparation grants", () => {
  it("accepts owner browsing without a conversation and copies its bounded read roots", () => {
    const input = browseScope();
    const parsed = parseSandboxBrowseScope(input);
    input.readRoots.push("/private");
    expect(parsed.readRoots).toEqual(["/"]);
    expect(Object.isFrozen(parsed.readRoots)).toBe(true);
    for (const key of [
      "rootConversationId",
      "profile",
      "exec",
      "writeFile",
      "writeRoots",
      "purpose",
    ]) {
      expect(() => parseSandboxBrowseScope({ ...browseScope(), [key]: "unexpected" })).toThrow(
        validationError,
      );
    }
  });

  it("accepts only trusted preparation purposes and copies its write roots", () => {
    const input = preparationScope();
    const parsed = parseSandboxPreparationScope(input);
    input.writeRoots.push("/");
    expect(parsed.writeRoots).toEqual(["/skills"]);
    expect(Object.isFrozen(parsed.writeRoots)).toBe(true);
    expect(
      parseSandboxPreparationScope({ ...preparationScope(), purpose: "attachments" }).purpose,
    ).toBe("attachments");
    for (const patch of [
      { purpose: "exec" },
      { network: { kind: "environment" } },
      { profile: "full-access" },
    ]) {
      expect(() => parseSandboxPreparationScope({ ...preparationScope(), ...patch })).toThrow(
        validationError,
      );
    }
  });

  it.each([[], ["/"], [`/${"a".repeat(4095)}`]].map((roots) => ({ roots })))(
    "preserves valid path list %#",
    ({ roots }) => {
      expect(parseSandboxBrowseScope({ ...browseScope(), readRoots: roots }).readRoots).toEqual(
        roots,
      );
    },
  );

  it.each(
    [
      ["relative"],
      ["/../secret"],
      ["/%2e%2e/secret"],
      ["/a//b"],
      ["/a\\b"],
      ["/a\u0000b"],
      [`/${"a".repeat(4096)}`],
      Array(65).fill("/"),
      [1],
      "not-an-array",
    ].map((roots) => ({ roots })),
  )("rejects malformed or unbounded roots %#", ({ roots }) => {
    for (const parse of [
      () => parseSandboxBrowseScope({ ...browseScope(), readRoots: roots }),
      () => parseSandboxPreparationScope({ ...preparationScope(), writeRoots: roots }),
      () =>
        parseSandboxOperationScope({
          ...operationScope(),
          filesystem: { kind: "scoped", projectRoot: null, writeRoots: roots },
        }),
    ])
      expect(parse).toThrow(validationError);
  });
});

it("validates every execution locator without accepting PID or path substitutes", () => {
  for (const key of ["executionId", "operationId", "instanceId", "instanceGeneration"]) {
    for (const value of ["", "x".repeat(129), 123, null]) {
      expect(() => parseSandboxExecutionRef({ ...executionRef(), [key]: value })).toThrow(
        validationError,
      );
    }
  }
  expect(() => parseSandboxExecutionRef({ ...executionRef(), pid: 123 })).toThrow(validationError);
});

it("keeps browse methods read-only and background controls precisely reference-bound", () => {
  expectTypeOf<keyof SandboxBrowse>().toEqualTypeOf<"stat" | "list" | "scan">();
  expectTypeOf<Parameters<SandboxBackground["tail"]>[2]>().toEqualTypeOf<{
    maxBytes: number;
    signal: AbortSignal;
  }>();
  expectTypeOf<Parameters<SandboxBackground["stop"]>[2]>().toEqualTypeOf<{
    graceMs: number;
    signal: AbortSignal;
  }>();
  expectTypeOf<Awaited<ReturnType<SandboxBackground["stop"]>>>().toEqualTypeOf<
    | { outcome: "already-exited"; exitCode: number | null; timedOut: boolean }
    | { outcome: "stopped" }
    | { outcome: "cancel-pending" }
    | { outcome: "lost" }
  >();
  expectTypeOf<Awaited<ReturnType<SandboxBackground["tail"]>>>().toEqualTypeOf<
    { data: Uint8Array; truncated: boolean } | { unavailable: "lost" | "expired" }
  >();
  expectTypeOf<Parameters<SandboxBackground["tail"]>[1]>().toEqualTypeOf<{
    readonly executionId: string;
    readonly operationId: string;
    readonly instanceId: string;
    readonly instanceGeneration: string;
  }>();
  expectTypeOf<Parameters<SandboxBackground["start"]>[2]>().toMatchTypeOf<{
    taskId: string;
    outputPath: string;
    retainUntilMs: number;
  }>();
});

it("distinguishes unsupported permissions from denied scopes", () => {
  expect(isSandboxScopeDeniedError(new SandboxPermissionUnsupportedError("Unsupported."))).toBe(
    false,
  );
  expect(isSandboxPermissionUnsupportedError(new SandboxScopeDeniedError("Denied."))).toBe(false);
});

it("requires exact-reference positional raw-byte reads without path or scope arguments", () => {
  type Read = SandboxBackground["readOutput"];
  expectTypeOf<Parameters<Read>[0]>().toEqualTypeOf<Parameters<SandboxBackground["tail"]>[0]>();
  expectTypeOf<Parameters<Read>[1]>().toEqualTypeOf<Parameters<SandboxBackground["tail"]>[1]>();
  expectTypeOf<Parameters<Read>[2]>().toEqualTypeOf<{
    offset: number;
    maxBytes: number;
    signal: AbortSignal;
  }>();
  expectTypeOf<Awaited<ReturnType<Read>>>().toEqualTypeOf<
    | { data: Uint8Array; offset: number; nextOffset: number; totalBytes: number }
    | { unavailable: "lost" | "expired" }
  >();
  const options: Parameters<Read>[2] = {
    offset: 0,
    maxBytes: 0,
    signal: new AbortController().signal,
  };
  // @ts-expect-error Output controls cannot accept a caller-selected path.
  const pathOptions: Parameters<Read>[2] = { ...options, path: "/other/output" };
  // @ts-expect-error Retained output does not consume a new operation grant.
  const scopeOptions: Parameters<Read>[2] = { ...options, scope: operationScope() };
  type Success = Extract<Awaited<ReturnType<Read>>, { data: Uint8Array }>;
  // @ts-expect-error A successful byte slice requires its exact offset and committed snapshot length.
  const incomplete: Success = { data: new Uint8Array(), nextOffset: 0 };
  expect(options.maxBytes).toBe(0);
  void [pathOptions, scopeOptions, incomplete];
});

describe("SandboxWorkUnsettledError", () => {
  it("is its own refusal and also a permission-unsupported refusal", () => {
    const e = new SandboxWorkUnsettledError("x");
    expect(isSandboxWorkUnsettledError(e)).toBe(true);
    expect(isSandboxPermissionUnsupportedError(e)).toBe(true);
    expect(isSandboxWorkUnsettledError(new SandboxPermissionUnsupportedError("x"))).toBe(false);
  });
  it("the base predicate matches any subclass by the inherited tag", () => {
    class AdHocRefusal extends SandboxPermissionUnsupportedError {
      constructor(message: string) {
        super(message);
        this.name = "AdHocRefusal";
      }
    }
    expect(isSandboxPermissionUnsupportedError(new AdHocRefusal("x"))).toBe(true);
    expect(isSandboxPermissionUnsupportedError(new Error("x"))).toBe(false);
    expect(isSandboxPermissionUnsupportedError({ sandboxPermissionUnsupported: true })).toBe(false);
  });
});

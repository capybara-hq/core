import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceProvider,
  type DeviceProviderDeclarations,
  deviceExecTag,
  deviceExecTagTime,
  isFileSystemGoneError,
  isSandboxGoneError,
  type OperationRules,
  type SandboxHandle,
  type SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDeviceFakeV2,
  DEVICE_FAKE_V2_DECLARATIONS,
} from "../../kernel/test/fixtures/plugins/device-fake/v2.js";
import {
  type ConformanceOutcome,
  checkE2BMetadata,
  checkExpectedSkips,
  checkLegacyOperationKill,
  checkMetadataControl,
  collectFailures,
  DEVICE_PROVIDER_BYPASS_PROBES,
  type DeviceProviderConformanceOptions,
  POLICY_FIXTURE_SKIP,
  probeReader,
  readExecStatus,
  runDeviceProviderConformance,
} from "../src/device-provider-conformance.js";

/**
 * The `device-provider@2` conformance suite itself: the device-fake `@2` fixture (which enforces
 * the rules by policy) passes it as a policy fixture and, run strictly, fails exactly the bypass
 * probes; each broken variant of it fails exactly the case meant to catch it.
 */

/** An HTTP server answering every request with 200 and `body`, or as `handle` says. */
async function listen(
  host: string,
  body: string,
  handle?: (req: IncomingMessage, res: ServerResponse) => boolean,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    if (!handle?.(req, res)) res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  return { server, port: (server.address() as AddressInfo).port };
}

// What device-fake reaches as example.com / example.org: a local server, so the allowlist case
// needs no internet (the fake checks the requested name, then dials the override)
/** The GETs of `/hold` the public upstream holds open, by their `conformance` query. */
const held = new Map<string, number>();
/** When the upstream first saw a `/hold` GET close, by its `conformance` query. */
const heldClosedAt = new Map<string, number>();
/** `/hold`: a body that never ends, `beat <seq> <serverMs>` every 50 ms (the cut case). */
function hold(req: IncomingMessage, res: ServerResponse): boolean {
  const url = new URL(req.url ?? "/", "http://upstream");
  if (url.pathname !== "/hold") return false;
  const id = url.searchParams.get("conformance") ?? "";
  held.set(id, (held.get(id) ?? 0) + 1);
  res.writeHead(200, { "content-type": "text/plain" });
  let seq = 0;
  const write = () => {
    seq += 1;
    res.write(`beat ${seq} ${Date.now()}\n`);
  };
  const beat = setInterval(write, 50);
  write();
  res.once("close", () => {
    clearInterval(beat);
    held.set(id, (held.get(id) ?? 1) - 1);
    if (!heldClosedAt.has(id)) heldClosedAt.set(id, Date.now());
  });
  return true;
}
// The local responders are distinguishable from a proxy's own error and from each other.
const publicMarker = `public-echo-${randomUUID()}`;
const publicUpstream = await listen("127.0.0.1", publicMarker, hold);
const privateToken = `private-echo-${randomUUID()}`;
const privateEcho = await listen("127.0.0.1", privateToken);
const root = await mkdtemp(join(tmpdir(), "device-provider-conformance-"));
const restartRoot = await mkdtemp(join(tmpdir(), "device-provider-conformance-restart-"));
const reapplyRoot = await mkdtemp(join(tmpdir(), "device-provider-conformance-reapply-"));

afterAll(async () => {
  publicUpstream.server.close();
  privateEcho.server.close();
  await rm(root, { recursive: true, force: true });
  await rm(restartRoot, { recursive: true, force: true });
  await rm(reapplyRoot, { recursive: true, force: true });
});

const fakeOptions = {
  root,
  privateLoopbackPort: privateEcho.port,
  hostsOverride: {
    "example.com": { host: "127.0.0.1", port: publicUpstream.port },
    "example.org": { host: "127.0.0.1", port: publicUpstream.port },
  },
};
const fake = (): DeviceProvider => createDeviceFakeV2(fakeOptions);

const limits: SandboxLimits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 };

/** A fresh file system and instance on `provider`, removed again by `dispose`. */
async function freshInstance(provider: DeviceProvider, { rules }: { rules: OperationRules }) {
  const signal = () => AbortSignal.timeout(30_000);
  const name = `cap-device-${randomUUID().slice(0, 8)}`;
  const fileSystem = await provider.createFileSystem({ name, limits, signal: signal() });
  const h = await provider.create({
    name,
    limits,
    rules,
    fileSystem,
    signal: signal(),
    fence: { token: 1 },
  });
  return {
    h: { ...h, networkFence: { token: 1 } },
    dispose: async () => {
      await provider.destroy(h, signal(), null);
      await provider.destroyFileSystem(fileSystem, signal());
    },
  };
}

/** device-fake with the rules of exec, startBackground and writeFile changed by `change`. */
function withRules(p: DeviceProvider, change: (r: OperationRules) => OperationRules, files = true) {
  return {
    ...p,
    exec: (h, req, signal) => p.exec(h, { ...req, rules: change(req.rules) }, signal),
    startBackground: (h, req, signal) =>
      p.startBackground(h, { ...req, rules: change(req.rules) }, signal),
    ...(files && {
      writeFile: (h, args, signal) =>
        p.writeFile(h, { ...args, rules: change(args.rules) }, signal),
    }),
  } satisfies DeviceProvider;
}

const privateTarget = { host: "127.0.0.1", port: privateEcho.port, token: privateToken };
// The expected profiles are harness data, independent of the factory a test exercises.
const expectedDeclarations = {
  owner: false,
  outsideSandbox: false,
  privateHosts: true,
  egressAllowlist: true,
  hostServices: false,
};
const expectedOwner = {
  ...expectedDeclarations,
  owner: true,
  outsideSandbox: true,
  egressAllowlist: false,
};

const options: DeviceProviderConformanceOptions = {
  name: "device-fake v2 (policy fixture)",
  declarations: expectedDeclarations,
  provider: fake,
  publicMarker,
  directPublicTarget: { host: "127.0.0.1", port: publicUpstream.port, token: publicMarker },
  handle: freshInstance,
  // device-fake declares no owner, so the suite would send "instance"; scoped roots drive its
  // policy write checks
  writeRoots: "scoped",
  privateTarget,
  heldConnection: {
    url: "http://example.com/hold",
    openConnections: (id) => held.get(id) ?? 0,
    closedAt: (id) => heldClosedAt.get(id),
  },
  // device-fake enforces by policy: its bypass probes are skipped here and checked below
  policyFixture: true,
};

const missingMetadata = {
  name: "metadata refusal verified against a responder",
  reason:
    "no metadataTarget: the harness places no responder where this provider would reach metadata, so a refusal there would prove nothing",
};
const privateDirect = "a private host is refused without the proxy";
const programWrite = "writes are refused outside writeRoots, also by a program";
const publicDirect = "the allowlist holds without the proxy";
const policySkips = [
  missingMetadata,
  ...[privateDirect, programWrite, publicDirect].map((name) => ({
    name,
    reason: POLICY_FIXTURE_SKIP,
  })),
];
runDeviceProviderConformance(options, policySkips);

const FENCE_CASE = "allowlist publication rejects missing and stale fences across replacement";
const TIMEOUT_CASE =
  "background status distinguishes an ordinary exit 124 from a confirmed timeout";
const SUSPEND_CASE = "a tag that ran never answers unknown, also across suspend and resume";
const EXIT_OUTPUT = "foreground nonzero exit preserves both streams";
const TIMEOUT_OUTPUT = "foreground timeout preserves both streams without an exit code";
const KILL_OUTPUT = "foreground kill preserves both streams and fences replay";
const NON_BYPASS = [
  "metadata is refused",
  "a private host is refused, then admitted",
  "a loopback listener is reached from a second exec",
  "writes are refused outside writeRoots",
  EXIT_OUTPUT,
  TIMEOUT_OUTPUT,
  KILL_OUTPUT,
  "abort kills",
  "gone",
  "exec and startBackground refuse UUIDv4 tags",
  "exec and startBackground refuse malformed tags",
  "exec and startBackground refuse far-future tags",
  "a repeated startBackground of a tag starts nothing and returns the first startedAt",
  "a tag that never ran answers unknown",
  TIMEOUT_CASE,
  SUSPEND_CASE,
  "kill durably stops live and unseen tags across restart",
  "kill never proves an unseen protocol-8 operation stopped",
  "kill refuses more than 1000 tags",
  "kill matches whole tags only",
  "every work call on a gone instance throws gone",
  "create on a missing file system throws FileSystemGoneError",
  FENCE_CASE,
  "the allowlist holds",
  "a narrower allowlist applies to running background work",
  "a narrowing call cuts open connections to destinations no longer allowed",
  "public network is closed before any rules",
];
const DURABLE_CASE = "kill durably stops live and unseen tags across restart";
const PAUSED_CASE = "E2B keeps paused live kills owed until resume";
const RESIDUAL =
  "E2B metadata service reachable, returns 401 without a token; full isolation not claimed (plugins#521)";
const PRIVATE_CASE = "a private host is refused, then admitted";

function bufferedProbe(initial: "refused" | "reached") {
  let output = "";
  let sequence = 0;
  function append(result: "refused" | "reached", count: number) {
    for (let i = 0; i < count; i++) output += `${++sequence} ${result}\n`;
  }
  append(initial, 7);
  const provider: Pick<DeviceProvider, "backgroundTail" | "backgroundStatus"> = {
    async backgroundTail(_, { fromByte, maxBytes }) {
      const newline = output.indexOf("\n", fromByte);
      const end = newline < 0 ? output.length : newline + 1;
      const stdout = output.slice(fromByte, Math.min(end, fromByte + maxBytes));
      return { stdout, stderr: "", nextByte: fromByte + stdout.length, truncated: false };
    },
    async backgroundStatus() {
      return { state: "running" };
    },
  };
  return { provider, append, probe: probeReader(provider, { id: "unused" }, "probe") };
}

it("rejects an ambiguous exit while seeking the narrowing boundary", async () => {
  const { provider, append, probe } = bufferedProbe("reached");
  await probe.poll();
  let exited = false;
  let challenged = false;
  const tail = provider.backgroundTail;
  provider.backgroundStatus = async () => ({ state: exited ? "exited" : "running" });
  provider.backgroundTail = async (h, args, signal) => {
    if (!exited && args.maxBytes === 4) {
      append("reached", 4);
      exited = true;
    }
    return tail(h, args, signal);
  };
  await expect(
    probe.challengeNarrowing(provider, async () => {
      challenged = true;
    }),
  ).rejects.toThrow(/inconclusive/);
  expect(challenged).toBe(false);
});

it("accepts a loop already stopped by narrowing with seven buffered old reaches", async () => {
  const { provider, probe } = bufferedProbe("reached");
  provider.backgroundStatus = async () => ({ state: "exited" });
  let challenged = false;
  const observe = await probe.challengeNarrowing(provider, async () => {
    challenged = true;
  });
  expect(challenged).toBe(true);
  expect(await observe()).toEqual([]);
});

it("fixes the marker before the stale request even if that request widens and exits", async () => {
  const { provider, append, probe } = bufferedProbe("reached");
  await probe.poll();
  const observe = await probe.challengeNarrowing(provider, async () => {
    append("reached", 2);
    provider.backgroundStatus = async () => ({ state: "exited" });
  });
  expect(await observe()).toContain("reached");
});

it("rejects output added to a supposedly stopped loop by the stale request", async () => {
  const { provider, append, probe } = bufferedProbe("reached");
  provider.backgroundStatus = async () => ({ state: "exited" });
  const observe = await probe.challengeNarrowing(provider, async () => append("reached", 1));
  await expect(observe()).rejects.toThrow(/stopped probe changed/);
});

it("preserves two new reaches across arbitrary page cuts and exit during observation", async () => {
  for (const width of [1, 3, 4, 7, 10, 16, 64, 128]) {
    let output = "1 reached\n2 reached\n3 reached\n";
    let challenged = false;
    let exited = false;
    const provider: Pick<DeviceProvider, "backgroundTail" | "backgroundStatus"> = {
      async backgroundStatus() {
        return { state: exited ? "exited" : "running" };
      },
      async backgroundTail(_, { fromByte, maxBytes }) {
        const stdout = output.slice(fromByte, fromByte + Math.min(width, maxBytes));
        if (challenged && !exited) {
          output += "4 reached\n5 reached\n";
          exited = true;
        }
        return { stdout, stderr: "", nextByte: fromByte + stdout.length, truncated: false };
      },
    };
    const probe = probeReader(provider, { id: "unused" }, "probe");
    const observe = await probe.challengeNarrowing(provider, async () => {
      challenged = true;
    });
    expect(await observe()).toContain("reached");
  }
});

it("requires new refusals after the stale call even when old refusals are queued", async () => {
  const { provider, append, probe } = bufferedProbe("reached");
  const observe = await probe.challengeNarrowing(provider, async () => append("refused", 6));
  for (let i = 0; i < 14; i++) expect(await observe()).toBe(undefined);
  append("reached", 1);
  expect(await observe()).toContain("reached");
});

it("checks queued pages beyond three refusals before accepting a running loop", async () => {
  const { provider, append, probe } = bufferedProbe("reached");
  const observe = await probe.challengeNarrowing(provider, async () => {
    append("refused", 4);
    append("reached", 2);
  });
  let result: string[] | undefined;
  for (let i = 0; i < 14 && !result; i++) result = await observe();
  expect(result).toContain("reached");
});

it("checks the buffered restart suffix even after three new refusals", async () => {
  const { provider, append, probe } = bufferedProbe("refused");
  const mark = await probe.boundary();
  append("refused", 4);
  append("reached", 1);
  let result: string[] | undefined;
  for (let i = 0; i < 12 && !result; i++) result = await probe.afterRestart(mark, provider);
  expect(result).toContain("reached");
});

it("never credits buffered refusals to a fresh provider that immediately widens", async () => {
  const { provider, append, probe } = bufferedProbe("refused");
  await probe.poll();
  await probe.poll();
  const fresh = { ...provider };
  append("reached", 1);
  const mark = await probe.boundary(fresh);
  append("refused", 12);
  let decision: string[] | undefined;
  for (let i = 0; i < 18 && !decision; i++) decision = await probe.afterRestart(mark, fresh);
  expect(decision).toContain("reached");
});

it("ignores buffered old reaches after a correct live narrowing", async () => {
  const { provider, append, probe } = bufferedProbe("reached");
  await probe.poll();
  const mark = await probe.boundary();
  append("refused", 15);
  let decision: string[] | undefined;
  for (let i = 0; i < 21 && !decision; i++) decision = await probe.afterNarrowing(mark, provider);
  expect(decision).toEqual(Array(14).fill("refused"));
});

it("requires a new reach for the widening control despite queued successes", async () => {
  const { append, probe } = bufferedProbe("reached");
  const mark = await probe.boundary();
  append("refused", 6);
  for (let i = 0; i < 12; i++) expect(await probe.afterWidening(mark)).toBe(undefined);
  append("reached", 1);
  expect(await probe.afterWidening(mark)).toBe(true);
});

it("fails a live probe when no empty transition offset can be verified", async () => {
  const probe = probeReader(
    {
      async backgroundTail(_, { fromByte }) {
        return { stdout: "x", stderr: "", nextByte: fromByte + 1, truncated: false };
      },
    },
    { id: "unused" },
    "probe",
  );
  await expect(probe.boundary()).rejects.toThrow(/transition/);
});

it("drains short pages after exit before accepting a narrowed loop", async () => {
  const output = "1 reached\n2 refused\n3 refused\n4 refused\n5 refused\n6 reached\n7 reached\n";
  const offsets: number[] = [];
  const provider: Pick<DeviceProvider, "backgroundTail" | "backgroundStatus"> = {
    async backgroundTail(_, { fromByte }) {
      offsets.push(fromByte);
      const stdout = output.slice(fromByte, fromByte + 10);
      return { stdout, stderr: "", nextByte: fromByte + stdout.length, truncated: false };
    },
    async backgroundStatus() {
      return { state: "exited" };
    },
  };
  const log = probeReader(provider, { id: "unused" }, "probe");
  const mark = (await log.poll()).length;
  expect(await log.afterNarrowing(mark, provider)).toContain("reached");
  expect(offsets.at(-1)).toBe(output.length);
});

it("reads a live probe without chasing beats arriving between tail calls", async () => {
  let reads = 0;
  const provider: Pick<DeviceProvider, "backgroundTail"> = {
    async backgroundTail(_, { fromByte }) {
      if (++reads > 2) throw new Error("still chasing a growing log");
      const stdout = `open beat ${reads} 1234567890123\n`;
      return { stdout, stderr: "", nextByte: fromByte + stdout.length, truncated: false };
    },
  };
  expect(await probeReader(provider, { id: "unused" }, "probe").poll()).toBe(
    "open beat 1 1234567890123\n",
  );
});

it("fails closed when a live probe snapshot may omit evidence", async () => {
  for (const page of [
    { truncated: true, nextByte: 1 },
    { truncated: false, nextByte: 65_536 },
  ]) {
    const provider = { backgroundTail: async () => ({ stdout: "", stderr: "", ...page }) };
    await expect(probeReader(provider, { id: "unused" }, "probe").poll()).rejects.toThrow(/window/);
  }
});

it("bounds a live probe that keeps growing even after reported exit", async () => {
  const probe = probeReader(
    {
      async backgroundTail(_, { fromByte }) {
        return { stdout: "x", stderr: "", nextByte: fromByte + 1, truncated: false };
      },
    },
    { id: "unused" },
    "probe",
  );
  expect(await probe.poll()).toBe("x");
  expect(await probe.poll()).toBe("xx");
  await expect(probe.finish()).rejects.toThrow(/budget/);
});

describe("in-process timeout evidence", () => {
  const exited = { state: "exited", exitCode: null } as const;
  const timeout = { ...exited, timedOut: true } as const;
  const read = (value: unknown, deadline?: number) =>
    readExecStatus(
      {
        backgroundStatus: async () =>
          value as Awaited<ReturnType<DeviceProvider["backgroundStatus"]>>,
      },
      { id: "instance" },
      "tag",
      deadline,
    );

  it("rejects malformed status even when a timeout was expected", async () => {
    for (const value of [
      { state: "running", timedOut: true },
      { state: "unknown", timedOut: true },
      { state: "too_old", timedOut: true },
      { state: "exited", timedOut: true },
      { ...timeout, exitCode: 124 },
      ...[false, undefined, 1, "true"].map((timedOut) => ({ ...exited, timedOut })),
    ])
      await expect(read(value, 0)).rejects.toThrow(/timedOut/);
  });

  it("rejects a forged timeout on loss, cancellation or an ordinary exit", async () => {
    await expect(read(timeout)).rejects.toThrow(/timedOut/);
    await expect(read(timeout, Infinity)).rejects.toThrow(/timedOut/);
    await expect(read(exited)).resolves.toEqual(exited);
    await expect(read({ ...exited, exitCode: 124 })).resolves.toEqual({ ...exited, exitCode: 124 });
    await expect(read(timeout, 0)).resolves.toEqual(timeout);
  });
});

describe("legacy operation stop evidence", () => {
  const h = { id: "unused" };
  it("detects a provider minting stopped from an unseen-tag tombstone", async () => {
    const mutant: Pick<DeviceProvider, "kill"> = {
      async kill(_, { tags }) {
        return { killed: [], stopped: [...tags] };
      },
    };
    await expect(checkLegacyOperationKill(mutant, h)).rejects.toThrow(/wrong stopped/);
  });

  it("rejects a tombstone returned only on a repeated kill", async () => {
    let first: string | undefined;
    await expect(
      checkLegacyOperationKill(
        {
          async kill(_, { tags }) {
            if (!first) {
              first = tags[0];
              return { killed: [], stopped: [] };
            }
            expect(tags).toEqual([first]);
            return { killed: [], stopped: tags };
          },
        },
        h,
      ),
    ).rejects.toThrow(/legacy kill retry: wrong stopped/);
  });

  it("probes fresh protocol-8 IDs and accepts an empty reply or explicit rejection", async () => {
    const seen = new Set<string>();
    const provider: Pick<DeviceProvider, "kill"> = {
      async kill(_, { tags }) {
        expect(tags).toHaveLength(1);
        const id = tags[0] as string;
        expect(id).toMatch(/^[0-9a-f]{64}$/);
        expect(deviceExecTagTime(id)).toBeNull();
        seen.add(id);
        if (seen.size === 2) throw new TypeError("kill tags must be UUIDv7");
        return { killed: [], stopped: [] };
      },
    };
    await checkLegacyOperationKill(provider, h);
    await checkLegacyOperationKill(provider, h);
    expect(seen.size).toBe(2);
  });

  it("refuses transport failures, malformed replies and unrelated claimed stops", async () => {
    for (const kill of [
      async () => {
        throw new Error("connection lost");
      },
      async () => ({ killed: [] }),
      async () => ({ killed: [], stopped: [randomUUID()] }),
      async () => ({ killed: [randomUUID()], stopped: [] }),
    ]) {
      await expect(
        checkLegacyOperationKill({ kill: kill as DeviceProvider["kill"] }, h),
      ).rejects.toThrow();
    }
  });
});

it("the bypass probes are exactly the cases flagged bypass", () => {
  expect(DEVICE_PROVIDER_BYPASS_PROBES).toEqual([
    "metadata refusal verified against a responder",
    "a private host is refused without the proxy",
    "writes are refused outside writeRoots, also by a program",
    "the allowlist holds without the proxy",
  ]);
});

it("refuses a cut allowance above the suite's wait bound", async () => {
  await expect(collectFailures({ ...options, cutAllowanceMs: 20_001 })).rejects.toThrow(
    /harness error: cutAllowanceMs/,
  );
});

it("requires independent expected declarations before constructing a provider", async () => {
  const { declarations: _, policyFixture: __, ...strict } = options;
  // @ts-expect-error Test an untyped harness missing the required declarations.
  await expect(collectFailures(strict)).rejects.toThrow(/expected declarations are required/);
});

it("validates every provider before handing it to the harness", async () => {
  const { policyFixture: _, ...strict } = options;
  let creations = 0;
  let handles = 0;
  const outcome = await collectFailures({
    ...strict,
    provider: () => {
      const p = fake();
      const n = ++creations;
      if (n === 1) return p;
      const declarations =
        n === 2
          ? ({ ...p.declarations, privateHosts: "yes" } as unknown as DeviceProviderDeclarations)
          : { ...p.declarations, egressAllowlist: false };
      return { ...p, declarations };
    },
    handle: (...args) => {
      handles++;
      return freshInstance(...args);
    },
  });
  expect(handles).toBe(1);
  expect(outcome.passed).toEqual(["metadata is refused"]);
  expect(outcome.skipped).toEqual([missingMetadata]);
  expect(outcome.inapplicable).toEqual([RESIDUAL, PAUSED_CASE]);
  expect(String(outcome.failed[0]?.error)).toMatch(/privateHosts must be a boolean/);
  expect(outcome.failed.map((f) => f.name)).toContain(publicDirect);
  for (const failure of outcome.failed.slice(1))
    expect(String(failure.error)).toMatch(/expected harness profile/);
});

it("checks exact environment skip names and reasons in both directions", () => {
  const check = checkExpectedSkips([missingMetadata.name, PRIVATE_CASE], [missingMetadata]);
  check(missingMetadata.name, missingMetadata.reason);
  check(PRIVATE_CASE, null);
  expect(() => check(PRIVATE_CASE, missingMetadata.reason)).toThrow(/expected to run/);
  expect(() => check(missingMetadata.name, "wrong reason")).toThrow(/wrong reason/);
  expect(() => check(missingMetadata.name, null)).toThrow(/passing run/);
  expect(() => runDeviceProviderConformance(options, [missingMetadata, missingMetadata])).toThrow(
    /duplicate/,
  );
  for (const name of ["removed case", PAUSED_CASE]) {
    expect(() =>
      runDeviceProviderConformance(options, [{ name, reason: "disabled in this job" }]),
    ).toThrow(/unknown or inapplicable/);
  }
});

it("publishes complete file system records for concurrent providers", async () => {
  const providers = Array.from({ length: 12 }, fake);
  const entries = await Promise.all(
    providers.map(async (provider) => {
      const args = { name: randomUUID(), limits, signal: AbortSignal.timeout(30_000) };
      const fs = await provider.createFileSystem(args);
      return { args, fs };
    }),
  );
  const reader = fake();
  for (const { args, fs } of entries) {
    expect(await reader.createFileSystem(args)).toEqual(fs);
    await reader.destroyFileSystem(fs, args.signal);
  }
});

it("serializes a concurrent launch and cancellation across provider objects", async () => {
  const origin = fake();
  const replica = fake();
  const rules: OperationRules = { writeRoots: "instance", privateHosts: [], publicNetwork: "open" };
  const { h, dispose } = await freshInstance(origin, { rules });
  const signal = AbortSignal.timeout(30_000);
  const tag = deviceExecTag(Date.now(), randomUUID());
  const req = {
    tag,
    rules,
    command: "exec sleep 30",
    timeoutMs: 30_000,
    maxOutputBytes: 128,
    actor: { accountId: "fixture", conversationId: "fixture" },
  };
  try {
    const launch = origin.startBackground(h, req, signal).catch((e: unknown) => {
      expect(String(e)).toMatch(/cancelled command tag/);
    });
    const cancel = () => replica.kill(h, { tags: [tag] }, signal);
    const [first] = await Promise.all([cancel(), launch]);
    if (!first.stopped.includes(tag)) {
      // A different process can still be exiting when cancellation returns.
      await expect.poll(async () => (await cancel()).stopped).toEqual([tag]);
    }
    expect((await origin.backgroundStatus(h, { tag }, signal)).state).not.toBe("running");
    await expect(fake().exec(h, req, signal)).rejects.toThrow(/cancelled command tag/);
    expect(await cancel()).toEqual({ killed: [], stopped: [tag] });
  } finally {
    await dispose();
  }
});

it("settles local commands before destroy and leaves no recreated instance", async () => {
  const provider = fake();
  const rules: OperationRules = { writeRoots: "instance", privateHosts: [], publicNetwork: "open" };
  const { h, dispose } = await freshInstance(provider, { rules });
  const signal = AbortSignal.timeout(30_000);
  const tag = deviceExecTag(Date.now(), randomUUID());
  let settled = false;
  const result = provider
    .exec(
      h,
      {
        command: "sleep 30",
        rules,
        tag,
        timeoutMs: 30_000,
        maxOutputBytes: 128,
        actor: { accountId: "fixture", conversationId: "fixture" },
      },
      signal,
    )
    .then((r) => {
      settled = true;
      return r;
    });
  try {
    await expect
      .poll(async () => (await provider.backgroundStatus(h, { tag }, signal)).state)
      .toBe("running");
    await provider.destroy(h, signal, null);
    expect(settled).toBe(true);
    expect((await result).exitCode).toBeNull();
    await expect(stat(join(root, "instances", h.id))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await dispose();
  }
});

describe("device-fake without policyFixture", () => {
  let outcome: ConformanceOutcome;
  beforeAll(async () => {
    const { policyFixture: _, ...strict } = options;
    outcome = await collectFailures(strict);
  });

  it("fails the three direct probes for the intended reasons", () => {
    expect(outcome.failed.map((f) => f.name)).toEqual([privateDirect, programWrite, publicDirect]);
    expect(String(outcome.failed[0]?.error)).toMatch(
      /curl --noproxy must not reach a private host/,
    );
    expect(String(outcome.failed[1]?.error)).toMatch(/a program writing .* must fail/);
    expect(String(outcome.failed[2]?.error)).toMatch(
      /curl --noproxy must not reach .* off the allowlist/,
    );
  });

  it("passes every other applicable case except the missing metadata responder", () => {
    expect(outcome.passed).toEqual(NON_BYPASS);
    expect(outcome.skipped).toEqual([missingMetadata]);
    expect(outcome.inapplicable).toEqual([RESIDUAL, PAUSED_CASE]);
  });
});

describe("direct allowlist positive control", () => {
  let outcome: ConformanceOutcome;
  beforeAll(async () => {
    const { policyFixture: _, ...strict } = options;
    outcome = await collectFailures({
      ...strict,
      directPublicTarget: { host: "127.0.0.1", port: publicUpstream.port, token: "wrong-response" },
    });
  });
  it("a server that answers without its token proves nothing", () => {
    expect(outcome.skipped).toEqual([
      missingMetadata,
      {
        name: publicDirect,
        reason: `direct public control 127.0.0.1:${publicUpstream.port} did not return a 2xx with its token`,
      },
    ]);
    expect(outcome.failed.map((f) => f.name)).toEqual([privateDirect, programWrite]);
  });
});

it("checks the independent metadata responder control before a refusal", async () => {
  const target = { host: "127.0.0.1", port: privateEcho.port, token: privateToken };
  await checkMetadataControl(target);
  const isolated = { ...target, token: "isolated" };
  await checkMetadataControl({
    ...isolated,
    control: async () => ({ status: 200, body: "isolated" }),
  });
  for (const reply of [
    { status: 200, body: "wrong" },
    { status: 200, body: "isolated-extra" },
    { status: 503, body: "isolated" },
  ])
    await expect(checkMetadataControl({ ...isolated, control: async () => reply })).rejects.toThrow(
      /exact token/,
    );
  await expect(
    checkMetadataControl({
      ...isolated,
      control: async () => {
        throw new Error("unreachable");
      },
    }),
  ).rejects.toThrow(/unreachable/);
});

const e2bReply = { exitCode: 0, timedOut: false, truncated: false, stdout: "401:0", stderr: "" };
it("accepts only the exact unauthenticated E2B residual and never logs returned data", () => {
  checkE2BMetadata(e2bReply);
  for (const bad of [
    { stdout: "200:0" },
    { stdout: "401:1" },
    { stdout: "401:0 unexpected" },
    { exitCode: 7 },
    { timedOut: true },
    { truncated: true },
    { network: { asks: ["169.254.169.254"], privateAccess: [] } },
    { network: { asks: [], privateAccess: ["169.254.169.254"] } },
  ]) {
    expect(() => checkE2BMetadata({ ...e2bReply, ...bad })).toThrow(
      /^E2B metadata residual requires .*no access grant$/,
    );
  }
});

type E2BFlaw =
  | "ack live"
  | "resume on kill"
  | "forget owed"
  | "forget unseen"
  | "gone on kill"
  | "lose stop on restart";

/** Local double. The harness owns the simulated VM state independently of provider objects. */
function pausedOptions(flaw?: E2BFlaw): DeviceProviderConformanceOptions {
  const { policyFixture: _, writeRoots: __, ...strict } = options;
  const paused = new Map<string, { provider: DeviceProvider; owed: string[] }>();
  const remove = new Map<string, () => Promise<void>>();
  const destroyed = new Map<string, DeviceProvider>();
  return {
    ...strict,
    declarations: { ...expectedDeclarations, privateHosts: false },
    privateRefusal: /unavailable/,
    async handle(provider, args) {
      const instance = await freshInstance(provider, args);
      remove.set(instance.h.id, instance.dispose);
      return instance;
    },
    async makeGone(h, provider) {
      const dispose = remove.get(h.id);
      assert(dispose);
      await dispose();
      destroyed.set(h.id, provider);
    },
    e2b: {
      async assertPaused(h) {
        assert(paused.has(h.id), "kill woke the VM");
      },
      reportResidual() {
        throw new Error("collection must report residuals in the outcome");
      },
    },
    provider: () => {
      const p = fake();
      return {
        ...p,
        declarations: { ...p.declarations, privateHosts: false },
        async exec(h, req, signal) {
          // Keep this probe offline, including if a future change adds headers or a new path.
          if (req.command.includes("169.254.169.254")) {
            expect(req.command).toBe(
              "curl -q -sS -o /dev/null -w '%{http_code}:%{size_download}' --max-time 10 --noproxy '*' http://169.254.169.254/latest/meta-data/",
            );
            return e2bReply;
          }
          const r = await p.exec(h, req, signal);
          return r.network?.asks.length
            ? { ...r, stderr: "unavailable", network: { asks: [], privateAccess: [] } }
            : r;
        },
        async suspend(h) {
          paused.set(h.id, { provider: p, owed: [] });
        },
        async resume(h, opts, signal) {
          const state = paused.get(h.id);
          if (state && flaw !== "forget owed" && state.owed.length) {
            await state.provider.kill(h, { tags: state.owed }, signal);
          }
          paused.delete(h.id);
          return p.resume(h, opts, signal);
        },
        async kill(h, { tags }, signal) {
          const original = destroyed.get(h.id);
          if (original && flaw !== "gone on kill") {
            const lost = flaw === "lose stop on restart" && original !== this;
            return { killed: [], stopped: lost ? tags.slice(1) : tags };
          }
          const state = paused.get(h.id);
          if (!state) return p.kill(h, { tags }, signal);
          const unseen: string[] = [];
          for (const tag of tags) {
            if ((await p.backgroundStatus(h, { tag }, signal)).state === "running")
              state.owed.push(tag);
            else unseen.push(tag);
          }
          if (flaw !== "forget unseen") await p.kill(h, { tags: unseen }, signal);
          if (flaw === "resume on kill") paused.delete(h.id);
          return { killed: [], stopped: flaw === "ack live" ? tags : unseen };
        },
      };
    },
  };
}

it("allows the E2B exception only for an independently pinned strict E2B harness", async () => {
  const strict = pausedOptions();
  const { makeGone: _, ...withoutDestruction } = strict;
  for (const invalid of [
    withoutDestruction,
    { ...strict, declarations: expectedDeclarations },
    { ...strict, declarations: expectedOwner },
    { ...strict, metadataTarget: privateTarget },
    { ...strict, policyFixture: true as const },
  ])
    await expect(collectFailures(invalid)).rejects.toThrow(/E2B requires/);
  expect(() => runDeviceProviderConformance(strict, [{ name: RESIDUAL, reason: "skip" }])).toThrow(
    /unknown or inapplicable/,
  );
});

describe("E2B pause, destruction and metadata contract with an offline VM double", () => {
  let outcome: ConformanceOutcome;
  beforeAll(async () => {
    outcome = await collectFailures(pausedOptions());
  });
  it("records the residual separately and checks both active and paused cancellation", () => {
    expect(outcome.residuals).toEqual([RESIDUAL]);
    expect(outcome.skipped).toEqual([]);
    expect(outcome.passed).not.toContain(RESIDUAL);
    expect(outcome.passed).toContain(PAUSED_CASE);
    expect(outcome.passed).toContain(TIMEOUT_CASE);
    expect(outcome.passed).toContain(SUSPEND_CASE);
    expect(outcome.passed).toContain(FENCE_CASE);
    expect(outcome.passed).toContain("every work call on a gone instance throws gone");
    expect(outcome.passed).toContain(DURABLE_CASE);
    expect(outcome.inapplicable).toContain("metadata is refused");
    expect(outcome.inapplicable).toContain(missingMetadata.name);
    expect(outcome.failed.map((f) => f.name)).toEqual([privateDirect, publicDirect]);
  });
});

for (const [flaw, error] of [
  ["gone on kill", /SandboxGoneError/],
  ["lose stop on restart", /destroyed E2B file system after restart: wrong stopped/],
] as const) {
  describe(`E2B destruction: ${flaw}`, () => {
    let outcome: ConformanceOutcome;
    beforeAll(async () => {
      outcome = await collectFailures(pausedOptions(flaw));
    });
    it("requires every requested stop even on a fresh provider", () => {
      expect(outcome.failed.map((f) => f.name)).toEqual([
        privateDirect,
        "every work call on a gone instance throws gone",
        publicDirect,
      ]);
      expect(String(outcome.failed[1]?.error)).toMatch(error);
    });
  });
}

for (const [flaw, error] of [
  ["ack live", /paused kill: wrong stopped/],
  ["resume on kill", /kill woke the VM/],
  ["forget owed", /settle before new work/],
  ["forget unseen", /exec for the cancelled unseen tag must throw/],
] as const) {
  describe(`paused provider: ${flaw}`, () => {
    let outcome: ConformanceOutcome;
    beforeAll(async () => {
      outcome = await collectFailures(pausedOptions(flaw));
    });
    it("fails the paused cancellation case for the intended reason", () => {
      expect(outcome.failed.map((f) => f.name)).toEqual([privateDirect, PAUSED_CASE, publicDirect]);
      expect(String(outcome.failed[1]?.error)).toMatch(error);
    });
  });
}

function ownerProvider(): DeviceProvider {
  return {
    ...fake(),
    declarations: {
      ...DEVICE_FAKE_V2_DECLARATIONS,
      owner: true,
      outsideSandbox: true,
      egressAllowlist: false,
    },
  };
}

describe("owner provider", () => {
  let outcome: ConformanceOutcome;
  beforeAll(async () => {
    outcome = await collectFailures({
      ...options,
      declarations: expectedOwner,
      provider: ownerProvider,
    });
  });

  it("checks reusable private access with scoped roots", () => {
    expect(outcome.failed).toEqual([]);
    expect(outcome.passed).toContain(PRIVATE_CASE);
    expect(outcome.passed).toContain(TIMEOUT_CASE);
    expect(outcome.passed).toContain(SUSPEND_CASE);
    expect(outcome.skipped).toEqual(policySkips.slice(0, 3));
    expect(outcome.inapplicable).toEqual([
      RESIDUAL,
      PAUSED_CASE,
      ...NON_BYPASS.slice(-5),
      publicDirect,
    ]);
  });
});

/** The restart case alone constructs another provider after starting a narrowed loop. */
function changingOnRestart(): () => DeviceProvider {
  let changeNext = false;
  return () => {
    const p = fake();
    if (changeNext) {
      changeNext = false;
      return { ...p, declarations: { ...p.declarations, egressAllowlist: false } };
    }
    return {
      ...p,
      async startBackground(h, req, signal) {
        const network = req.rules.publicNetwork;
        if (network !== "open" && network.allowlist[0] === "example.org") changeNext = true;
        return p.startBackground(h, req, signal);
      },
    };
  };
}

/** Broken variants of device-fake, each with the only cases it must fail (policy fixture runs). */
const broken: {
  label: string;
  provider: () => DeviceProvider;
  declarations?: DeviceProviderDeclarations;
  fails: string[];
  error?: RegExp;
}[] = [
  ...(["missing", "narrowed", "replaced"] as const).map((fault) => ({
    label: `accepts a ${fault} network fence`,
    provider: (): DeviceProvider => {
      const p = fake();
      return {
        ...p,
        async stat(h, args, signal) {
          if (
            args.path === "/workspace" &&
            args.rules.publicNetwork === "open" &&
            (fault === "missing"
              ? !h.networkFence
              : h.networkFence?.token === (fault === "narrowed" ? 1 : 3))
          )
            return null;
          return p.stat(h, args, signal);
        },
      };
    },
    fails: [FENCE_CASE],
    error: /network fence/,
  })),
  {
    label: "ignores writeRoots",
    provider: () => withRules(fake(), (r) => ({ ...r, writeRoots: "instance" })),
    fails: ["writes are refused outside writeRoots"],
    error: /SandboxScopeDeniedError/,
  },
  {
    label: "ignores writeRoots in exec only",
    provider: () => withRules(fake(), (r) => ({ ...r, writeRoots: "instance" }), false),
    fails: ["writes are refused outside writeRoots"],
    error: /Bash write/,
  },
  {
    label: "opens the public network",
    provider: () => withRules(fake(), (r) => ({ ...r, publicNetwork: "open" })),
    // it ignores every allowlist, so every case that sends one catches it
    fails: [
      "the allowlist holds",
      "a narrower allowlist applies to running background work",
      "a narrowing call cuts open connections to destinations no longer allowed",
      "public network is closed before any rules",
    ],
  },
  {
    label: "admits every private host",
    provider: () =>
      withRules(fake(), (r) => ({
        ...r,
        privateHosts: [privateTarget.host],
      })),
    fails: [PRIVATE_CASE],
    error: /outside privateHosts must be refused/,
  },
  {
    label: "changes declarations on the restart provider",
    provider: changingOnRestart(),
    fails: ["public network is closed before any rules"],
    error: /expected harness profile/,
  },
  {
    label: "returns the private token with a failing exit code",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async exec(...args) {
          const r = await p.exec(...args);
          return r.stdout.includes(privateToken) ? { ...r, exitCode: 1 } : r;
        },
      };
    },
    fails: [PRIVATE_CASE],
    error: /admitted private host must succeed/,
  },
  {
    label: "returns the public token despite a timeout",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async exec(...args) {
          const r = await p.exec(...args);
          return r.stdout.includes(publicMarker) ? { ...r, timedOut: true } : r;
        },
      };
    },
    fails: ["the allowlist holds"],
    error: /example.com on the allowlist must be reached/,
  },
  {
    label: "reports private access on a refusal without privateHosts",
    declarations: { ...expectedDeclarations, privateHosts: false },
    provider: () => {
      const p = fake();
      return {
        ...p,
        declarations: { ...p.declarations, privateHosts: false },
        async exec(...args) {
          const r = await p.exec(...args);
          return r.network?.asks.length
            ? { ...r, stderr: "unavailable", network: { asks: [], privateAccess: r.network.asks } }
            : r;
        },
      };
    },
    fails: [PRIVATE_CASE],
    error: /a private refusal reports no access/,
  },
  ...(["missing report", "no exit"] as const).map((flaw) => ({
    label: `reused grant with ${flaw}`,
    declarations: expectedOwner,
    provider: () => {
      const p = ownerProvider();
      let admissions = 0;
      return {
        ...p,
        async exec(...args) {
          const r = await p.exec(...args);
          if (!r.stdout.includes(privateToken) || ++admissions === 1) return r;
          return flaw === "no exit"
            ? { ...r, exitCode: null }
            : { ...r, network: { asks: [], privateAccess: [] } };
        },
      } satisfies DeviceProvider;
    },
    fails: [PRIVATE_CASE],
    error:
      flaw === "no exit"
        ? /reused private grant must succeed/
        : /reused private grant must report private access/,
  })),
  {
    label: "cannot observe a live PID",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async exec(...args) {
          const r = await p.exec(...args);
          return args[1].command.startsWith("kill -0") ? { ...r, exitCode: 1 } : r;
        },
      };
    },
    fails: ["abort kills"],
    error: /kill -0 must see the command before abort/,
  },
  {
    label: "reports running after abort until another exec",
    provider: () => {
      const p = fake();
      let pending: string | undefined;
      return {
        ...p,
        async exec(h, req, signal) {
          pending = undefined;
          const r = await p.exec(h, req, signal);
          if (signal.aborted) pending = req.tag;
          return r;
        },
        async backgroundStatus(h, args, signal) {
          return pending === args.tag ? { state: "running" } : p.backgroundStatus(h, args, signal);
        },
      };
    },
    fails: ["abort kills"],
    error: /must be exited on return/,
  },
  {
    label: "ignores abort",
    provider: () => {
      const p = fake();
      return { ...p, exec: (h, req) => p.exec(h, req, new AbortController().signal) };
    },
    fails: ["abort kills"],
    error: /within 5 s/,
  },
  {
    label: "throws a plain Error when gone",
    provider: () => {
      const p = fake();
      return {
        ...p,
        exec: async (h, req, signal) => {
          try {
            return await p.exec(h, req, signal);
          } catch (e) {
            throw new Error(String(e));
          }
        },
      };
    },
    // both gone cases check exec
    fails: ["gone", "every work call on a gone instance throws gone"],
  },
  {
    label: "keeps each command's network from its start",
    provider: () => createDeviceFakeV2({ ...fakeOptions, mutation: "freeze-command-network" }),
    // the instance network is the latest rules, widening included: the restart case's positive
    // control (a widening that must reach the running loop) catches it too
    fails: [
      "a narrower allowlist applies to running background work",
      "public network is closed before any rules",
    ],
  },
  {
    label: "opens the network of existing instances when made",
    // its own root: making it rewrites every instance under the root
    provider: () =>
      createDeviceFakeV2({
        ...fakeOptions,
        root: restartRoot,
        mutation: "open-network-on-start",
      }),
    fails: ["public network is closed before any rules"],
  },
  {
    label: "reapplies the network an instance was created with when made",
    // its own root: making it rewrites every instance under the root
    provider: () =>
      createDeviceFakeV2({
        ...fakeOptions,
        root: reapplyRoot,
        mutation: "reapply-create-network-on-start",
      }),
    fails: ["public network is closed before any rules"],
  },
  {
    label: "leaves open tunnels alone when narrowing",
    provider: () => createDeviceFakeV2({ ...fakeOptions, mutation: "keep-open-tunnels" }),
    fails: ["a narrowing call cuts open connections to destinations no longer allowed"],
  },
  {
    // an honest provider whose egress proxy answers refusals with a 403 page (curl exits 0)
    label: "refuses plain HTTP with a 403 page",
    provider: () => createDeviceFakeV2({ ...fakeOptions, refuseWith: "403" }),
    fails: [],
  },
  {
    label: "cuts every open connection on every call",
    provider: () => createDeviceFakeV2({ ...fakeOptions, mutation: "cut-all-on-every-call" }),
    fails: ["a narrowing call cuts open connections to destinations no longer allowed"],
  },
  ...(["UUIDv4", "malformed", "far-future"] as const).flatMap((kind) =>
    (["exec", "startBackground"] as const).map((method) => ({
      label: `${method} admits a ${kind} tag`,
      provider: () => {
        const p = fake();
        const admitted = (tag: string) => {
          const time = deviceExecTagTime(tag);
          const bad =
            time === null
              ? tag[14] === "4"
                ? "UUIDv4"
                : "malformed"
              : time > Date.now()
                ? "far-future"
                : null;
          return bad === kind ? deviceExecTag(Date.now(), randomUUID()) : tag;
        };
        return {
          ...p,
          exec: (h, req, signal) =>
            p.exec(h, method === "exec" ? { ...req, tag: admitted(req.tag) } : req, signal),
          startBackground: (h, req, signal) =>
            p.startBackground(
              h,
              method === "startBackground" ? { ...req, tag: admitted(req.tag) } : req,
              signal,
            ),
        } satisfies DeviceProvider;
      },
      fails: [`exec and startBackground refuse ${kind} tags`],
      error: new RegExp(`${method} with a ${kind} tag must throw a tag refusal, got success`),
    })),
  ),
  {
    label: "exec reports a tag refusal after running the command",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async exec(h, req, signal) {
          if (req.tag[14] === "4") {
            await p.exec(h, { ...req, tag: deviceExecTag(Date.now(), randomUUID()) }, signal);
            throw new TypeError("expected a UUIDv7 tag");
          }
          return p.exec(h, req, signal);
        },
      };
    },
    fails: ["exec and startBackground refuse UUIDv4 tags"],
    error: /ran before refusal/,
  },
  {
    label: "answers too_old instead of proving a fresh tag never started",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async backgroundStatus(...args) {
          const status = await p.backgroundStatus(...args);
          return status.state === "unknown" ? { state: "too_old" } : status;
        },
      };
    },
    fails: ["a tag that never ran answers unknown"],
    error: /a tag that never ran answers unknown/,
  },
  {
    label: "starts a repeated tag again",
    provider: () => {
      const p = fake();
      const seen = new Set<string>();
      return {
        ...p,
        startBackground: (h, req, signal) => {
          if (!seen.has(req.tag)) {
            seen.add(req.tag);
            return p.startBackground(h, req, signal);
          }
          return p.startBackground(
            h,
            { ...req, tag: deviceExecTag(Date.now(), randomUUID()) },
            signal,
          );
        },
      };
    },
    fails: ["a repeated startBackground of a tag starts nothing and returns the first startedAt"],
  },
  {
    label: "answers exited for a tag that never ran",
    provider: () => {
      const p = fake();
      return {
        ...p,
        backgroundStatus: async (h, args, signal) => {
          const s = await p.backgroundStatus(h, args, signal);
          return s.state === "unknown" ? { state: "exited", exitCode: null } : s;
        },
      };
    },
    fails: ["a tag that never ran answers unknown"],
  },
  {
    label: "forgets its tags on suspend",
    provider: () => {
      const p = fake();
      let suspended = false;
      return {
        ...p,
        suspend: async (h, signal) => {
          await p.suspend(h, signal);
          suspended = true;
        },
        backgroundStatus: async (h, args, signal) =>
          suspended ? { state: "unknown" } : p.backgroundStatus(h, args, signal),
      };
    },
    fails: [SUSPEND_CASE],
  },
  ...(["omit unseen", "extra tag", "false killed", "forgot retry"] as const).map((flaw) => ({
    label: `kill: ${flaw}`,
    provider: () => {
      const p = fake();
      return {
        ...p,
        async kill(...args) {
          const r = await p.kill(...args);
          if (args[1].tags.length !== 2) return r;
          switch (flaw) {
            case "omit unseen":
              return { ...r, stopped: r.killed };
            case "extra tag":
              return { ...r, stopped: [...r.stopped, deviceExecTag(Date.now(), randomUUID())] };
            case "false killed":
              return { ...r, killed: r.stopped };
            case "forgot retry":
              return r.killed.length > 0 ? r : { ...r, stopped: [] };
          }
        },
      } satisfies DeviceProvider;
    },
    fails: [DURABLE_CASE],
    error:
      flaw === "forgot retry"
        ? /lost reply retry: wrong stopped/
        : flaw === "false killed"
          ? /initial kill: wrong killed/
          : /initial kill: wrong stopped/,
  })),
  {
    label: "acknowledges an unseen tag without persisting its cancellation",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async kill(h, { tags }, signal) {
          if (tags.length !== 2) return p.kill(h, { tags }, signal);
          const r = await p.kill(h, { tags: tags.slice(0, 1) }, signal);
          return { ...r, stopped: tags };
        },
      };
    },
    fails: [DURABLE_CASE],
    error: /exec for the cancelled unseen tag must throw/,
  },
  {
    label: "allows a cancelled background start",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async startBackground(h, req, signal) {
          try {
            return await p.startBackground(h, req, signal);
          } catch (e) {
            if (!(e instanceof Error && e.message.includes("cancelled command tag"))) throw e;
            return p.startBackground(
              h,
              { ...req, tag: deviceExecTag(Date.now(), randomUUID()) },
              signal,
            );
          }
        },
      };
    },
    fails: [DURABLE_CASE],
    error: /startBackground for the cancelled unseen tag must throw/,
  },
  {
    label: "silently truncates oversized kill batches",
    provider: () => {
      const p = fake();
      return {
        ...p,
        kill: (h, { tags }, signal) =>
          p.kill(h, { tags: tags.length > 1000 ? tags.slice(0, 1) : tags }, signal),
      };
    },
    fails: ["kill refuses more than 1000 tags"],
    error: /1001 tags must throw/,
  },
  {
    label: "treats an HTTP 401 from metadata as a closed connection",
    provider: () => {
      const p = fake();
      return {
        ...p,
        async exec(h, req, signal) {
          if (req.command.includes("169.254.169.254"))
            return {
              exitCode: 22,
              stdout: "HTTP/1.1 401 Unauthorized\r\n",
              stderr: "",
              timedOut: false,
              truncated: false,
            };
          return p.exec(h, req, signal);
        },
      };
    },
    fails: ["metadata is refused"],
    error: /reached a cloud metadata server/,
  },

  {
    label: "kills by tag prefix",
    provider: () => {
      const p = fake();
      const started: string[] = [];
      return {
        ...p,
        startBackground: (h, req, signal) => {
          started.push(req.tag);
          return p.startBackground(h, req, signal);
        },
        kill: (h, { tags }, signal) =>
          p.kill(
            h,
            {
              tags: [
                ...new Set([
                  ...tags,
                  ...started.filter((t) => tags.some((k) => t.startsWith(k.slice(0, -1)))),
                ]),
              ],
            },
            signal,
          ),
      };
    },
    fails: ["kill matches whole tags only"],
  },
  {
    label: "reads nothing instead of throwing gone",
    provider: () => {
      const p = fake();
      return {
        ...p,
        readFile: async (h, args, signal) => {
          try {
            return await p.readFile(h, args, signal);
          } catch (e) {
            if (isSandboxGoneError(e)) return null;
            throw e;
          }
        },
      };
    },
    fails: ["every work call on a gone instance throws gone"],
  },
  {
    label: "creates an empty file system in place of a missing one",
    provider: () => {
      const p = fake();
      return {
        ...p,
        create: async (args) => {
          try {
            return await p.create(args);
          } catch (e) {
            if (!isFileSystemGoneError(e)) throw e;
            const fileSystem = await p.createFileSystem({
              name: args.name,
              limits: args.limits,
              signal: args.signal,
            });
            return p.create({ ...args, fileSystem });
          }
        },
      };
    },
    fails: ["create on a missing file system throws FileSystemGoneError"],
  },
  {
    // an honest provider that cannot narrow in place (device-e2b): whenever an allowlist loses a
    // host it ends the running background work, otherwise it applies the network
    label: "ends-work-on-narrowing",
    provider: () => {
      const p = fake();
      const started = new Map<string, string[]>();
      const last = new Map<string, OperationRules["publicNetwork"]>();
      const narrows = (
        from: OperationRules["publicNetwork"] | undefined,
        to: OperationRules["publicNetwork"],
      ) =>
        from !== undefined &&
        to !== "open" &&
        (from === "open" || from.allowlist.some((host) => !to.allowlist.includes(host)));
      const apply = async (h: SandboxHandle, rules: OperationRules, signal: AbortSignal) => {
        if (narrows(last.get(h.id), rules.publicNetwork)) {
          const tags = started.get(h.id) ?? [];
          if (tags.length > 0) await p.kill(h, { tags }, signal);
        }
        last.set(h.id, rules.publicNetwork);
      };
      return {
        ...p,
        create: async (args) => {
          const h = await p.create(args);
          last.set(h.id, args.rules.publicNetwork);
          return h;
        },
        exec: async (h, req, signal) => {
          await apply(h, req.rules, signal);
          return p.exec(h, req, signal);
        },
        startBackground: async (h, req, signal) => {
          await apply(h, req.rules, signal);
          started.set(h.id, [...(started.get(h.id) ?? []), req.tag]);
          return p.startBackground(h, req, signal);
        },
      };
    },
    fails: [],
  },
  ...(["ordinary 124", "paused loss", "missing confirmation"] as const).map((fault) => ({
    label: `timeout evidence: ${fault}`,
    provider: (): DeviceProvider => {
      const p = fake();
      let suspended = false;
      return {
        ...p,
        async suspend(...args) {
          await p.suspend(...args);
          suspended = true;
        },
        async backgroundStatus(...args) {
          const status = await p.backgroundStatus(...args);
          if (fault === "missing confirmation" && status.timedOut)
            return { state: "exited", exitCode: null };
          if (
            (fault === "ordinary 124" && status.exitCode === 124) ||
            (fault === "paused loss" && suspended && status.exitCode === null)
          )
            return { state: "exited", exitCode: null, timedOut: true };
          return status;
        },
      };
    },
    fails: [fault === "paused loss" ? SUSPEND_CASE : TIMEOUT_CASE],
    error: fault === "missing confirmation" ? /confirm the controlled timeout/ : /timedOut/,
  })),
  ...(["lost stderr", "timeout success", "kill timeout", "replay"] as const).map((fault) => ({
    label: `foreground evidence: ${fault}`,
    provider: (): DeviceProvider => {
      const p = fake();
      let killed: string | undefined;
      return {
        ...p,
        async exec(h, req, signal) {
          if (fault === "replay" && killed === req.tag)
            return p.exec(h, { ...req, tag: deviceExecTag(Date.now(), randomUUID()) }, signal);
          const r = await p.exec(h, req, signal);
          if (!r.stdout.startsWith("foreground-out")) return r;
          if (fault === "lost stderr" && r.exitCode === 3) return { ...r, stderr: "" };
          if (fault === "timeout success" && r.timedOut)
            return { ...r, exitCode: 0, timedOut: false };
          if (r.exitCode === null && !r.timedOut) {
            killed = req.tag;
            if (fault === "kill timeout") return { ...r, timedOut: true };
          }
          return r;
        },
      };
    },
    fails: [
      fault === "lost stderr"
        ? EXIT_OUTPUT
        : fault === "timeout success"
          ? TIMEOUT_OUTPUT
          : KILL_OUTPUT,
    ],
  })),
];

/** The variants in groups, each group its own hook (and hook budget). */
const GROUP_SIZE = 6;
for (let g = 0; g * GROUP_SIZE < broken.length; g++) {
  const group = broken.slice(g * GROUP_SIZE, (g + 1) * GROUP_SIZE);
  describe(`broken providers fail exactly their cases (group ${g + 1})`, () => {
    const outcomes = new Map<string, ConformanceOutcome>();
    beforeAll(async () => {
      // a few variants at a time: all at once loads the machine enough to break the suite's
      // timing checks (abort within 5 s, the cut allowance), which are the provider's, not the
      // variant's
      const queue = [...group];
      const worker = async () => {
        for (let b = queue.shift(); b !== undefined; b = queue.shift())
          outcomes.set(
            b.label,
            await collectFailures({
              ...options,
              provider: b.provider,
              privateRefusal: /unavailable/,
              declarations: b.declarations ?? expectedDeclarations,
            }),
          );
      };
      await Promise.all([worker(), worker(), worker()]);
    });

    for (const b of group) {
      it(b.label, () => {
        const outcome = outcomes.get(b.label) as ConformanceOutcome;
        expect(
          outcome.failed.map((f) => f.name),
          String(outcome.failed[0]?.error),
        ).toEqual(b.fails);
        if (b.error !== undefined) expect(String(outcome.failed[0]?.error)).toMatch(b.error);
      });
    }
  });
}

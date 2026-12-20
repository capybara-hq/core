import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceProvider,
  defineExtension,
  deviceExecTag,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import {
  expectIsolated,
  type IsolatedTestKernel,
  startIsolatedTestKernel,
  startIsolationStack,
} from "@capybara-hq/testing/isolation";
import { expect, it, vi } from "vitest";
import {
  type DeviceCohort,
  DeviceLoad,
  type StopMethod,
  writeDeviceReport,
} from "../../../testing/src/isolation-load/device-provider.js";
import {
  dockerUnavailable,
  probeIsolationProfile,
} from "../../../testing/src/isolation-load/environment.js";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
} from "../../../testing/src/kernel-helpers.js";
import { attemptStopControl } from "../../src/devices/stop-control.js";
import * as broker from "../../src/extensions/isolated/device-provider-broker.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import {
  createDb,
  ExtensionHost,
  ExtensionRegistry,
  kernelDb,
  withOrgScope,
} from "../../src/index.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";
import { installBootDeviceCalls } from "../../src/sandbox/isolated-device-calls.js";
import {
  type LocalGateway,
  localStopTransport,
} from "../../src/sandbox/provider-transports/local.js";
import fixture from "../fixtures/plugins/isolated-device-provider/index.js";
import { pluginTgz } from "../helpers/plugin-packages.js";

const probe = await probeIsolationProfile();
const skip = dockerUnavailable() ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";
const plugin = fixture.name;
const service = "demo.echo";

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function pack(work: string) {
  const raw = await readFile(
    new URL("../fixtures/plugins/isolated-device-provider/index.ts", import.meta.url),
    "utf8",
  );
  // Match pluginTgz's bounded peer range in both manifests without changing the pipe fixture.
  const sdk = "^0.1.0-rc.0";
  const source = stripTypeScriptTypes(raw)
    .trim()
    .replace('sdk: "*"', `sdk: ${JSON.stringify(sdk)}`)
    .replace(
      "export default {",
      'import {defineExtension} from "@capybara-hq/plugin-sdk"; export default defineExtension({',
    )
    .replace(/}\s*;$/, "});");
  assert(source.endsWith("});") && source.includes(JSON.stringify(sdk)));
  const manifest = staticManifestOf(defineExtension(withFixturePurposes({ ...fixture, sdk })));
  const archive = join(work, "device-local.tgz");
  await writeFile(
    archive,
    await pluginTgz({
      manifest: { name: plugin, version: fixture.version },
      extension: { entry: source, manifest: { ...manifest } },
    }),
  );
  return archive;
}

async function workload(kernel: IsolatedTestKernel, load: DeviceLoad) {
  await expectIsolated(kernel, plugin);
  const raw = createDb(kernel.db.adminUrl, 1);
  let accountId: string;
  try {
    const db = kernelDb(raw);
    accountId = await createLocalAccount(db, "device-admin");
    const grant = await db
      .selectFrom("extension_revision_grants")
      .select("realms")
      .where("plugin", "=", plugin)
      .where("state", "=", "approved")
      .executeTakeFirstOrThrow();
    expect(grant.realms).toEqual({});
  } finally {
    await raw.destroy();
  }
  const req = await login(kernel, "device-admin");
  const orgId = await createOrg(req, "Device load");
  await enableOrgExtension(req, orgId, plugin);
  const instance = kernel.app.get(ExtensionRegistry).current(plugin);
  assert(instance);
  const point = instance.provided.get("device-provider@2") as DeviceProvider;
  assert(point);
  const host = kernel.app.get(ExtensionHost);
  const quota = host["quota"].get(plugin);
  const lanes = host["isolatedLanes"].get(instance);
  assert(quota && lanes);
  const observer = lanes["options"].observer;
  assert(observer);
  let execReleased = gate<number>();
  Object.assign(observer, {
    deviceCapacity: (work: string, event: string) => {
      load.capacity(work, event);
      if (work === "exec" && event === "release") {
        execReleased.resolve(performance.now());
      }
    },
  });
  const deviceId = randomUUID(),
    conversationId = randomUUID(),
    h = { id: randomUUID() };
  const route = {
    orgId,
    accountId,
    deviceId,
    instanceId: h.id,
    generation: "7",
    machineId: randomUUID(),
    connectionId: randomUUID(),
    leaseGeneration: "lease7",
    epoch: "e7",
    maxFrameBytes: 65536,
    processIdentity: { kind: "pid", pid: 77, startTime: "789" } as const,
  };
  const frames: string[] = [];
  const lease = new AbortController();
  const signal = lease.signal;
  const cleanup = new DeviceCleanupAllowance();
  const steps = vi.spyOn(broker, "dispatchDeviceStep");
  let statStarted = gate(),
    statReply = gate();
  let started = gate();
  let aborted = gate();
  let execSignal: AbortSignal | undefined;
  let captureSignal: AbortSignal | undefined;
  let expectedTag = "";
  let held = false;

  let fail = false;
  const snapshot = () => {
    const { stream, unary } = quota["calls"];
    const callbacks = quota["callbacks"]["inFlight"];
    for (const [key, n] of Object.entries({ stream, unary, callbacks })) load.sample(key, n);
    return { stream, unary, callbacks };
  };
  function gateway(lifetime: AbortSignal): LocalGateway {
    return {
      ...route,
      answerMarginMs: 1000,
      queuedAt: Date.now(),
      now: Date.now,
      requestId: randomUUID,
      current: async () => route,
      async send(wire, active) {
        lifetime.throwIfAborted();
        active.throwIfAborted();
        const { frame } = JSON.parse(wire);
        const { op, args, name } = frame.body;
        frames.push(op);
        load.event("device." + op);
        if (op === "stat") {
          statStarted.resolve();
          await statReply.promise;
          active.throwIfAborted();
          return {
            type: "res",
            id: frame.id,
            body: { ok: true, result: { size: 0, isDir: true } },
          };
        }
        if (op === "exec") {
          assert.equal(args.tag, expectedTag);
          execSignal = active;
          captureSignal = lifetime;
          started.resolve();
          return new Promise((_, reject) =>
            active.addEventListener(
              "abort",
              () => {
                load.event("device.abort");
                aborted.resolve();
                reject(active.reason);
              },
              { once: true },
            ),
          );
        }
        if (held) {
          assert(snapshot().stream >= 1);
          assert.equal(snapshot().unary, 1);
        }
        if (fail) throw Error("Simulated device refusal");
        if (op === "kill") assert.deepEqual(args.tags, [expectedTag]);
        else {
          assert.equal(op, "service.stop");
          assert.equal(name, service);
        }
        return {
          type: "res",
          id: frame.id,
          body: { ok: true, result: op === "kill" ? { killed: [], stopped: args.tags } : null },
        };
      },
    };
  }
  const wrap = installBootDeviceCalls(
    kernel.app.get(KernelDb),
    {
      answerMarginMs: () => 1000,
      dispose: () => {},
      capture: async (id, _method, ms) => {
        assert.equal(id, deviceId);
        const lifetime = new AbortController();
        return {
          gateway: gateway(lifetime.signal),
          signal: lifetime.signal,
          deadline: performance.now() + ms,
          check: async () => lifetime.signal.throwIfAborted(),
          dispose: () => lifetime.abort(),
          onceSpent: () => false,
          ceiling: undefined,
          lower: undefined,
          dispatchGeneration: "[1,1]",
          network: async () => {
            throw Error("Unexpected network update");
          },
        };
      },
    },
    { holderLive: async () => true },
    async () => {
      throw Error("No viewer");
    },
    async () => {
      throw Error("No creation");
    },
  );
  const provider = wrap(plugin, point, {
    deviceId,
    authority: accountAuthority({ accountId, conversationId }),
    lease: {
      kind: "shared",
      deviceId,
      signal,
      token: randomUUID(),
      renew: async () => true,
      release: async () => {},
      downgrade: async () => {
        throw Error("Shared lease");
      },
    },
  });
  const kill = async () => {
    const receipt = await provider.kill(h, { tags: [expectedTag] }, signal);
    assert.deepEqual(receipt.stopped, [expectedTag]);
  };
  const stop = async (cohort: DeviceCohort, method: StopMethod) => {
    const debt = load.obligation(randomUUID(), cohort, method);
    const before = frames.length;
    const now = new Date();
    const outcome = await attemptStopControl(
      {
        sampled_at: now,
        stop_owed_at: new Date(+now - (cohort === "forced" ? 5001 : 0)),
        startedAt: performance.now(),
      },
      performance.now() + 5000,
      async () => {
        if (method === "kill") await kill();
        else {
          assert(provider.stopService);
          await provider.stopService(h, service, signal);
        }
      },
    );
    if (outcome === "direct") {
      debt.direct = true;
      const transport = localStopTransport(gateway(signal));
      const pending = cleanup.tryRun(
        (track) =>
          transport.stop(
            {
              ...route,
              provider: plugin,
              owedAtMs: +now - 5001,
              transport: { ...route, kind: "local" },
              check: async () => {},
              obligation:
                method === "kill"
                  ? {
                      kind: "kill",
                      tag: expectedTag,
                      operationId: randomUUID(),
                      executionId: randomUUID(),
                    }
                  : { kind: "stopService", service },
            },
            signal,
            track,
          ),
        signal,
        performance.now() + 5000,
        () => load.event("direct.overdue"),
      );
      assert(pending);
      await pending;
    }
    expect(frames.slice(before)).toEqual([method === "kill" ? "kill" : "service.stop"]);
    debt.delivered = true;
    assert.equal(debt.direct, cohort === "forced");
  };
  try {
    await withOrgScope(orgId, async () => {
      for (const cohort of ["baseline", "forced"] as const) {
        expectedTag = deviceExecTag(Date.now(), randomUUID());
        await stop(cohort, "kill");
        await stop(cohort, "stopService");
      }
      for (let sample = 0; sample < 4; sample++) {
        expectedTag = deviceExecTag(Date.now(), randomUUID());
        const caller = new AbortController();
        started = gate();
        aborted = gate();
        execReleased = gate<number>();
        const pending = provider
          .exec(
            h,
            {
              tag: expectedTag,
              command: "printf simulated",
              timeoutMs: 15000,
              maxOutputBytes: 4096,
              actor: { accountId, conversationId, runId: randomUUID() },
              authoritySource: "auto",
              rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
            },
            caller.signal,
          )
          .then(
            () => false,
            () => true,
          );
        statStarted = gate();
        statReply = gate();
        let ordinary: ReturnType<DeviceProvider["stat"]> | undefined;
        const permits: (() => void)[] = [];
        try {
          await Promise.race([
            started.promise,
            pending.then(() => {
              throw Error("Exec failed before reaching transport");
            }),
          ]);
          const ticket = steps.mock.calls.at(-1);
          assert(ticket && ticket[2].deviceWork === "exec");
          assert(captureSignal && !captureSignal.aborted);
          ordinary = provider.stat(
            h,
            {
              path: "/workspace",
              rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
            },
            signal,
          );
          await Promise.race([
            statStarted.promise,
            ordinary.then(() => {
              throw Error("Stat returned without reaching the device");
            }),
          ]);
          assert.equal(quota.hasCall("unary", "standard"), false);
          // The extra stream and independent principals fill the remaining shared quotas.
          // They stay held across the aborted exec and its tagged cleanup.

          while (quota.hasCall("stream", "standard"))
            permits.push(quota.call("stream", "standard"));
          while (snapshot().callbacks < 32) {
            const slot = await quota.servingCallback("load-" + permits.length);
            permits.push(() => slot.release());
          }
          expect(snapshot()).toEqual({ unary: 1, stream: 2, callbacks: 32 });
          held = true;
          load.event("saturated");
          await stop("saturation", "stopService");
          const owedTag = expectedTag;
          expectedTag = deviceExecTag(Date.now(), randomUUID());
          await stop("saturation", "kill");
          expectedTag = owedTag;
          expect(snapshot()).toEqual({ unary: 1, stream: 2, callbacks: 32 });
          assert(execSignal && !execSignal.aborted);
          const startAt = performance.now();
          caller.abort();
          // The codec replaces the reason. Observe synchronous propagation before any deadline fires.
          assert(execSignal.aborted, "Exec abort did not reach LocalGateway");
          assert(execSignal.reason instanceof IsolatedRpcError);
          assert.equal(execSignal.reason.code, "cancelled");
          await aborted.promise;
          expect(await pending).toBe(true);
          // The broker can reject before the lane has returned the exec permit.
          const releasedAt = await execReleased.promise;
          assert(releasedAt >= startAt);
          load.released(releasedAt - startAt);
          assert(captureSignal.aborted);
          assert.equal(snapshot().stream, 1);
          load.event("capture.disposed");
          const count = frames.length;
          expect(await broker.dispatchDeviceStep(...ticket)).toMatchObject({ ok: false });
          expect(frames).toHaveLength(count);
          load.event("late-step.refused");
          await stop("saturation", "kill");
          assert.equal(snapshot().stream, 1);
          expect(quota.hasCall("unary", "standard")).toBe(false);
        } finally {
          caller.abort();

          held = false;
          load.event("ordinary.release");
          for (const release of permits.reverse()) release();
          statReply.resolve();
          if (ordinary) expect(await ordinary).toEqual({ size: 0, isDir: true });
          // Drain a broken caller-to-capture link on failure without waiting for the exec deadline.
          if (execSignal && !execSignal.aborted) lease.abort();
          await pending;
        }
        expect(snapshot()).toEqual({ unary: 0, stream: 0, callbacks: 0 });
      }
      fail = true;
      await expect(kill()).rejects.toThrow();
      fail = false;
      await kill();
      expect(snapshot()).toEqual({ unary: 0, stream: 0, callbacks: 0 });
      assert(load.report().controlsReleased);
      load.event("failure.slot-reused");
    });
  } finally {
    steps.mockRestore();
  }
}

it.skipIf(!required && skip !== null)(
  "T16: serves device controls under saturation in an isolated child",
  async () => {
    if (skip || !probe.ok) throw Error(skip ?? "Missing Linux profile");
    const work = await mkdtemp(join(tmpdir(), "device-load-"));
    const results: ReturnType<DeviceLoad["report"]>[] = [];
    const out = process.env.CAPYBARA_TEST_DEVICE_REPORT;
    try {
      const archive = await pack(work);
      const stack = await startIsolationStack({
        engineSocket: probe.profile.engineSocket,
        stateDir: probe.profile.stateDirectory,
        image: probe.profile.image,
      });
      try {
        for (const replica of [0, 1]) {
          const load = new DeviceLoad(replica);
          const kernel = await startIsolatedTestKernel({
            stack,
            extensions: [archive],
            config: {
              roles: ["api", "worker", "gateway"],
              extensionHost: {
                capacity: {
                  laneClass: "standard",
                  servingLanes: 1,
                  maxLanesPerGroup: 1,
                  callsPerLane: 1,
                  standardStreamsPerLane: 2,
                },
              },
            },
          });
          try {
            await workload(kernel, load);
          } finally {
            results.push(load.report());
            await kernel.close();
          }
        }
      } finally {
        await stack.stop();
      }
    } finally {
      await rm(work, { recursive: true, force: true });
      if (out) writeDeviceReport(out, results);
    }
  },
);

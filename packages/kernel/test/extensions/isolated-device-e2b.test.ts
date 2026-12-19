import { randomUUID } from "node:crypto";
import { DEVICE_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { reserveDeviceAllocation } from "../../src/sandbox/provider-allocation.js";
import { e2bAllocationMarker } from "../../src/sandbox/provider-dispatch.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import {
  type E2bAction,
  type E2bHost,
  e2bCleanup,
  e2bTransport,
} from "../../src/sandbox/provider-transports/e2b.js";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";
import { seedCloudVersion } from "../helpers/cloud-credentials.js";
import { TEST_E2B_MARKERS } from "../helpers/e2b-markers.js";
import { handlesFor } from "../helpers/identity.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  raw: ReturnType<typeof createDb>,
  h: ReturnType<typeof handlesFor>;
const allocationId = "01941f29-7c00-4000-8000-000000000007";
const generation = randomUUID();
const cleanupCredentialRef = randomUUID();
const tag = "01d1a949-e568-7000-8000-000000000007";
const identity = { orgId: "one", deviceId: "d", provider: "device-e2b", instanceId: "sb7" };
const route = { engineId: "engine", deploymentId: "deployment", cleanupCredentialRef };
const reservation = {
  org_id: "one",
  device_id: "d",
  provider: "device-e2b",
  deployment_id: "deployment",
  engine_id: "engine",
  profile_digest: "a".repeat(64),
  resource_role: "instance",
  instance_generation: generation,
  fence: 1,
  credential_origin: "platform" as const,
  cleanup_credential_ref: cleanupCredentialRef,
  parent_fs_allocation_id: null,
};
const scoped = <T>(fn: () => Promise<T>) => withOrgScope("one", fn);
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pg.url, 2);
  h = handlesFor(raw);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One')`.execute(raw);
  await seedCloudVersion(raw, { version: cleanupCredentialRef });
});
afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
});

it("mints host UUIDs once and rejects durable reuse after retirement", () =>
  scoped(async () => {
    const input = { ...reservation, device_id: "other", instance_generation: randomUUID() };
    const reserve = () => h.txHost.run(() => reserveDeviceAllocation(h.db, input));
    const first = await reserve();
    const id = first.row.allocation_id;
    expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(e2bAllocationMarker(TEST_E2B_MARKERS, id)).toBe(TEST_E2B_MARKERS.sandbox(id));
    expect((await reserve()).row.allocation_id).toBe(id);
    await h.txHost.run(() =>
      h.db
        .updateTable("device_provider_allocations")
        .set({ state: "retired" })
        .where("org_id", "=", "one")
        .where("allocation_id", "=", id)
        .execute(),
    );
    await expect(reserve()).rejects.toThrow();
    await expect(
      h.txHost.run(() =>
        h.db
          .insertInto("device_provider_allocations")
          .values({ ...input, instance_generation: randomUUID(), allocation_id: id })
          .execute(),
      ),
    ).rejects.toMatchObject({ code: "23505" });
  }));

const secrets = {
  apiKey: "test-key",
  envdToken: "envd-secret",
  userAuth: "test-user",
  secureInput: "private!",
  secretEnv: "test-secret",
};
const exec = {
  method: "exec",
  tag,
  timeoutMs: 5000,
  command: "printf ok",
  secureInput: () => secrets.secureInput,
} as const;
const target: StopTarget = {
  ...identity,
  generation,
  transport: { kind: "e2b", ...route, resourceId: "sb7", allocationId },
  obligation: { kind: "kill", tag, executionId: "execution", operationId: "operation" },
  owedAtMs: 1,
  check: async () => {},
};
const signal = new AbortController().signal;
function fixture(steps: Parameters<typeof capture<"e2b">>[1]) {
  const endpoint = capture("e2b", steps, secrets);
  const send = vi.fn(async (wire: string) => {
    const body = endpoint.receiveJson(wire);
    return {
      body,
      ...(steps[endpoint.requests.length - 1] === "lookup" ? { nextToken: "page7" } : {}),
    };
  });
  const host: E2bHost = {
    markers: async () => TEST_E2B_MARKERS,
    db: h.db,
    recordFailure: vi.fn(),
    route: {
      ...route,
      apiOrigin: "https://api.example.invalid",
      domain: "example.invalid",
      apiKey: secrets.apiKey,
      userAuth: secrets.userAuth,
      send,
    },
    profile: {
      alias: "demo",
      templateID: "tpl7",
      timeout: 300,
      digest: reservation.profile_digest,
    },
    supervisor: async (target) => ({ target }),
    verifyNetwork: async () => true,
    verifyProcess: async (_binding, pid) => pid === 78,
    verifyStop: async () => ({ admissionFenced: true, descendantsExited: true, target }),
  };
  function work(action: E2bAction) {
    const call = {
      ...identity,
      method: action.method,
      point: DEVICE_PROVIDER_EXTENSION_POINT,
      principal: { kind: "worker" } as const,
      revision: "rev",
      holder: "holder",
      generation: allocationId,
      parentDeadline: performance.now() + 30000,
      signal,
      dispose: () => {},
      check: vi.fn(async () => {}),
    } as const;
    const step = { step: action.method, localIds: action.method === "create" ? [] : ["local7"] };
    const transport = e2bTransport(host, call, action, generation, "local7");
    return { call, step, transport, dispatch: (s = step) => transport.dispatch(call, s) };
  }
  return { work, host, endpoint, send, stop: (t = target) => e2bCleanup(host).stop(t, signal) };
}

it("checks the template, claims once and records the authenticated sandbox before use", () =>
  scoped(async () => {
    await h.txHost.run(() =>
      h.db
        .insertInto("device_provider_allocations")
        .values({ ...reservation, allocation_id: allocationId })
        .execute(),
    );
    try {
      const { work, host, endpoint } = fixture(["template", "template", "create"]);
      const claim = vi.fn(async () => 30_000);
      const refused = vi.fn(async () => {});
      const record = vi.fn(async (id: string) => {
        await h.txHost.run(() =>
          h.db
            .updateTable("device_provider_allocations")
            .set({ state: "bound", engine_resource_id: id })
            .where("org_id", "=", "one")
            .where("allocation_id", "=", allocationId)
            .where("state", "=", "reserved")
            .execute(),
        );
      });
      const action = { method: "create", claim, record, refused } as const;
      // The alias now names another template: refused before the claim.
      host.profile = { ...host.profile, templateID: "tpl8" };
      await expect(work(action).dispatch()).rejects.toThrow();
      expect(claim).not.toHaveBeenCalled();
      host.profile = { ...host.profile, templateID: "tpl7" };
      const { dispatch } = work(action);
      await expect(dispatch()).resolves.toEqual({ state: "accepted" });
      await expect(dispatch()).rejects.toThrow();
      expect(claim).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledExactlyOnceWith("sb7");
      expect(refused).not.toHaveBeenCalled();
      endpoint.done();
    } finally {
      await h.txHost.run(() =>
        h.db
          .deleteFrom("device_provider_allocations")
          .where("org_id", "=", "one")
          .where("allocation_id", "=", allocationId)
          .execute(),
      );
    }
  }));

describe("bound allocation", () => {
  beforeAll(async () => {
    await scoped(() =>
      h.txHost.run(() =>
        h.db
          .insertInto("device_provider_allocations")
          .values({
            ...reservation,
            allocation_id: allocationId,
            state: "bound",
            engine_resource_id: "sb7",
          })
          .execute(),
      ),
    );
  });
  it("rejects extra keys, forged nested fields, wrong steps and swapped ids before transport", () =>
    scoped(async () => {
      const { work, send } = fixture([]);
      for (const override of [
        { templateID: "tpl8" },
        { metadata: {} },
        { timeout: 999 },
        { network: { allowOut: ["*"] } },
        { origin: "https://other.invalid" },
        { pid: 1 },
        { body: { process: { pid: 1 } } },
        { localIds: ["other"] },
        { localIds: ["local7", "local7"] },
        { localIds: [{ pid: 78 }] },
        { step: "resume" },
        { headers: {} },
        { query: {} },
        { autoPauseMemory: true },
        { secure: false },
        { placementId: "other" },
        ...[
          "process",
          "cmd",
          "args",
          "envs",
          "cwd",
          "stdin",
          "input",
          "signal",
          "path",
          "username",
          "filename",
          "allowOut",
          "denyOut",
          "allow_internet_access",
          "autoPause",
          "memory",
          "nextToken",
          "limit",
          "state",
          "method",
          "data",
          "bytes",
          "name",
          "domain",
          "envdAccessToken",
          "sandboxID",
          "Authorization",
          "X-Access-Token",
          "X-API-Key",
          "Content-Type",
          "capybara-sandbox-name",
        ].map((key) => ({ [key]: "forged" })),
      ]) {
        const { dispatch, step } = work(exec);
        await expect(dispatch({ ...step, ...override } as typeof step)).rejects.toThrow();
      }
      expect(send).not.toHaveBeenCalled();
    }));

  it.each([["paused"], ["inspect", "paused"]] as const)(
    "leaves paused stop debt outstanding (%s)",
    (...steps) =>
      scoped(async () => {
        const { endpoint, stop, host } = fixture(steps);
        host.supervisor = async (target) => ({ target, pid: 78, startId: "original" });
        await expect(stop()).rejects.toThrow();
        endpoint.done();
      }),
  );

  it("does not stop another sandbox with copied metadata", () =>
    scoped(async () => {
      const { send, stop, endpoint } = fixture(["inspect"]);
      send.mockImplementationOnce(async (wire) => ({
        body: { ...(endpoint.receiveJson(wire) as object), sandboxID: "sb8" },
      }));
      await expect(stop()).rejects.toThrow();
      endpoint.done();
    }));

  it("matches the frozen list pages then verifies the one recorded id directly", () =>
    scoped(async () => {
      const { work, endpoint } = fixture(["lookup", "lookupNext", "inspect"]);
      const { dispatch } = work({ method: "report" });
      await expect(dispatch()).resolves.toEqual({ state: "running" });
      await expect(dispatch()).rejects.toThrow();
      endpoint.done();
    }));

  it.each(["paused", "inspect"] as const)(
    "allows %s connect only during authorized resume",
    (state) =>
      scoped(async () => {
        const { work, endpoint } = fixture([
          state,
          state === "paused" ? "connect" : "warmConnect",
          "inspect",
          "network",
        ]);
        await expect(work({ method: "resume" }).dispatch()).resolves.toEqual({ state: "running" });
        endpoint.done();
      }),
  );

  it.each([false, true])(
    "delivers admitted supervisor input only to the authenticated PID (secret env %s)",
    (secret) =>
      scoped(async () => {
        const { work, endpoint } = fixture([
          "inspect",
          "inspect",
          secret ? "secretExec" : "exec",
          "inspect",
          "stdin",
          "inspect",
          "close",
        ]);
        const action = secret
          ? { ...exec, secretEnv: { DEMO_KEY: () => secrets.secretEnv } }
          : { ...exec };
        const { dispatch } = work(action);
        Object.assign(action, { command: "substitution" });
        await expect(dispatch()).resolves.toStrictEqual({ state: "accepted" });
        endpoint.done();
      }),
  );

  it("sends only admitted file and service helper fields", () =>
    scoped(async () => {
      const { work, endpoint } = fixture([
        "inspect",
        "inspect",
        "fileHelper",
        "inspect",
        "inspect",
        "serviceHelper",
        "inspect",
        "inspect",
        "upload",
      ]);
      await work({ method: "readFile", path: "/workspace/a.txt", maxBytes: 3 }).dispatch();
      await work({ method: "serviceStatus", service: "demo.echo" }).dispatch();
      await work({ method: "writeFile", path: "/workspace/a.txt", data: "ok\n" }).dispatch();
      endpoint.done();
    }));

  it("requires independent policy readback before work and process ownership before stdin", () =>
    scoped(async () => {
      const { work, host, endpoint } = fixture(["inspect", "inspect", "inspect", "exec"]);
      host.verifyNetwork = async () => false;
      await expect(work(exec).dispatch()).rejects.toThrow();
      host.verifyNetwork = async () => true;
      host.verifyProcess = async () => false;
      await expect(work(exec).dispatch()).rejects.toThrow();
      endpoint.done();
    }));

  it("requires exact supervisor evidence even after successful signal and helper start", () =>
    scoped(async () => {
      const { stop, host, endpoint } = fixture([
        "inspect",
        "inspect",
        "tagStop",
        "inspect",
        "signal",
      ]);
      host.supervisor = async (target) => ({ target, pid: 78, startId: "original" });
      host.verifyStop = async () => null;
      await expect(stop()).rejects.toThrow();
      endpoint.done();
    }));

  it("accepts a host-proven stop scoped to the same obligation", () =>
    scoped(async () => {
      const { stop, endpoint } = fixture(["inspect", "inspect", "tagStop"]);
      expect((await stop()).target).toBe(target);
      endpoint.done();
    }));

  it("refuses unverified shutdown and never destroys the filesystem", () =>
    scoped(async () => {
      const { stop, host, endpoint } = fixture(["inspect", "pause", "paused"]);
      host.verifyStop = async () => null;
      await expect(stop({ ...target, obligation: { kind: "shutdown" } })).rejects.toThrow();
      expect(host.recordFailure).toHaveBeenCalledExactlyOnceWith("verifyStop");
      endpoint.done();
    }));

  it("resolves the markers for every request: a long-lived host refuses once they stop verifying", () =>
    scoped(async () => {
      const { stop, host, send, endpoint } = fixture(["inspect", "inspect", "tagStop"]);
      let verified = true;
      host.markers = async () => {
        if (!verified) throw new Error("E2B markers unavailable");
        return TEST_E2B_MARKERS;
      };
      expect((await stop()).target).toBe(target);
      endpoint.done();
      const sent = send.mock.calls.length;
      verified = false;
      await expect(stop()).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(sent);
    }));

  it("refuses route, generation, credential and resource changes before any exchange", () =>
    scoped(async () => {
      const { stop, host, send } = fixture([]);
      const transport = { kind: "e2b" as const, ...route, resourceId: "sb7", allocationId };
      for (const change of [
        { generation: randomUUID() },
        { provider: "device-local" },
        { deviceId: "other" },
        { instanceId: "other" },
        { orgId: "other" },
        { instanceId: "sb8", transport: { ...transport, resourceId: "sb8" } },
        { transport: { ...transport, allocationId: randomUUID() } },
      ]) {
        await expect(stop({ ...target, ...change })).rejects.toThrow();
      }
      for (const change of [
        { engineId: "other" },
        { deploymentId: "other" },
        { cleanupCredentialRef: randomUUID() },
      ]) {
        Object.assign(host.route, route, change);
        await expect(stop()).rejects.toThrow();
      }
      expect(send).not.toHaveBeenCalled();
    }));

  it("rejects all partial and extended markers and forged envd origins", () =>
    scoped(async () => {
      const marker = TEST_E2B_MARKERS.sandbox(allocationId);
      for (const mismatch of [
        { metadata: { "capybara-sandbox-name": marker.slice(0, -1) } },
        { metadata: { "capybara-sandbox-name": `${marker}0` } },
        { metadata: { "capybara-sandbox-name": marker.toUpperCase() } },
        { domain: "example.invalid.attacker.invalid" },
        { templateID: "tpl8" },
      ]) {
        const { stop, send, endpoint, host } = fixture(["inspect"]);
        send.mockImplementationOnce(async (wire) => ({
          body: { ...(endpoint.receiveJson(wire) as object), ...mismatch },
        }));
        await expect(stop()).rejects.toThrow();
        expect(host.recordFailure).toHaveBeenCalledExactlyOnceWith(
          "metadata" in mismatch ? "marker" : "inspect",
        );
        endpoint.done();
      }
    }));

  it("never reconnects on a lost signal response, including on a paused retry", () =>
    scoped(async () => {
      const { stop, host, send, endpoint } = fixture([
        "inspect",
        "inspect",
        "tagStop",
        "inspect",
        "signal",
        "paused",
      ]);
      host.supervisor = async (target) => ({ target, pid: 78, startId: "original" });
      host.verifyStop = async () => null;
      send.mockImplementation(async (wire) => {
        const body = endpoint.receiveJson(wire);
        if (endpoint.requests.length === 5) throw new Error(secrets.apiKey);
        return { body };
      });
      await expect(stop()).rejects.toThrow("E2B stop unverified");
      await expect(stop()).rejects.toThrow();
      endpoint.done();
    }));

  it("fences a late transport after an authority loss during inspection", () =>
    scoped(async () => {
      const { stop, send, endpoint } = fixture(["inspect"]);
      const check = vi.fn(async () => {
        if (send.mock.calls.length) throw new Error("lost");
      });
      await expect(stop({ ...target, check })).rejects.toThrow();
      endpoint.done();
    }));

  it("rejects duplicate and copied lookup results, including a second page", () =>
    scoped(async () => {
      for (const sandboxID of ["sb7", "sb8"]) {
        const { work, send, endpoint } = fixture(["lookup", "lookupNext"]);
        send.mockImplementation(async (wire) => {
          const body = endpoint.receiveJson(wire);
          if (endpoint.requests.length === 1) return { body, nextToken: "page7" };
          return {
            body: [
              {
                sandboxID,
                metadata: {
                  "capybara-sandbox-name": e2bAllocationMarker(TEST_E2B_MARKERS, allocationId),
                },
              },
            ],
          };
        });
        await expect(work({ method: "report" }).dispatch()).rejects.toThrow();
        endpoint.done();
      }
    }));
  it("refuses an unrelated supervisor and stale receipt for the same sandbox", () =>
    scoped(async () => {
      const other = { ...target, obligation: { kind: "shutdown" as const } };
      const { host, stop, endpoint } = fixture(["inspect", "inspect", "inspect", "tagStop"]);
      host.supervisor = async () => ({ target: other, pid: 78, startId: "original" });
      await expect(stop()).rejects.toThrow();
      host.supervisor = async () => ({ target });
      host.verifyStop = async () => ({
        target: other,
        admissionFenced: true,
        descendantsExited: true,
      });
      await expect(stop()).rejects.toThrow();
      endpoint.done();
    }));
  it("rejects a different sandbox in a connect response before any policy change", () =>
    scoped(async () => {
      const { host, work, endpoint } = fixture(["paused", "connect"]);
      host.route.send = async (wire) => {
        const reply = endpoint.receiveJson(wire);
        return {
          body: endpoint.requests.length === 2 ? { sandboxID: "sb8", state: "running" } : reply,
        };
      };
      await expect(work({ method: "resume" }).dispatch()).rejects.toThrow();
      endpoint.done();
    }));
  it("retains disk bytes through shutdown and retry while requiring cold-stop proof", () =>
    scoped(async () => {
      const shutdown = { ...target, obligation: { kind: "shutdown" as const } };
      const { host, stop, endpoint } = fixture(["inspect", "pause", "paused", "paused"]);
      const files = new Map([["a.txt", "ok\n"]]);
      host.route.send = async (wire) => {
        if (JSON.parse(wire).method === "DELETE") files.clear();
        return { body: endpoint.receiveJson(wire) };
      };
      host.verifyStop = async () => null;
      await expect(stop(shutdown)).rejects.toThrow();
      host.verifyStop = async () => ({
        target: shutdown,
        admissionFenced: true,
        descendantsExited: true,
      });
      expect((await stop(shutdown)).target).toBe(shutdown);
      endpoint.done();
      expect(files.get("a.txt")).toBe("ok\n");
    }));

  it("rejects unsupported obligations and an expired or substituted invocation without I/O", () =>
    scoped(async () => {
      const { send, work, stop } = fixture([]);
      await expect(
        stop({ ...target, obligation: { kind: "stopService", service: "demo.echo" } }),
      ).rejects.toThrow();
      const { transport, step } = work(exec);
      await expect(transport.dispatch(work(exec).call, step)).rejects.toThrow();
      const { dispatch, call } = work(exec);
      call.check.mockRejectedValue(new Error("revoked"));
      await expect(dispatch()).rejects.toThrow();
      await expect(
        work({ method: "readFile", path: "/workspace/../escape", maxBytes: 3 }).dispatch(),
      ).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    }));
  it("drops a changed supervisor binding before the next signal", () =>
    scoped(async () => {
      const { host, stop, endpoint } = fixture(["inspect"]);
      const changed = { ...target, obligation: { ...target.obligation } };
      host.supervisor = async (original) => {
        Object.assign(changed.obligation, { tag: randomUUID() });
        return { target: original, pid: 78, startId: "original" };
      };
      await expect(stop(changed)).rejects.toThrow();
      endpoint.done();
    }));
  it("does not substitute a PID returned for a different process", () =>
    scoped(async () => {
      const { host, work, endpoint } = fixture(["inspect", "inspect", "exec"]);
      host.route.send = async (wire) => {
        const body = endpoint.receiveJson(wire);
        return { body: endpoint.requests.length === 3 ? { event: { start: { pid: 79 } } } : body };
      };
      await expect(work(exec).dispatch()).rejects.toThrow();
      endpoint.done();
    }));

  it("stops the tree before escalating to a still-live recorded PID and verifies again", () =>
    scoped(async () => {
      const { stop, host, endpoint } = fixture([
        "inspect",
        "inspect",
        "tagStop",
        "inspect",
        "signal",
      ]);
      const trace: string[] = [];
      host.supervisor = async (target) => {
        trace.push("binding");
        return { target, pid: 78, startId: "original" };
      };
      host.verifyProcess = async (_binding, pid, actualTag, _signal, expectedStart) => {
        trace.push("live");
        return pid === 78 && actualTag === tag && expectedStart === "original";
      };
      host.verifyStop = async (target) => {
        trace.push("proof");
        if (endpoint.requests.length === 3) return null;
        return { target, descendantsExited: true, admissionFenced: true };
      };
      expect((await stop()).target).toBe(target);
      expect(trace).toEqual(["binding", "proof", "binding", "live", "proof"]);
      endpoint.done();
    }));
  it("refuses a reused PID with the same tag and a different process start identity", () =>
    scoped(async () => {
      const { stop, host, endpoint } = fixture(["inspect", "inspect", "tagStop"]);
      host.supervisor = async (target) => ({ target, pid: 78, startId: "original" });
      host.verifyStop = async () => null;
      host.verifyProcess = async (_binding, pid, actualTag, _signal, expectedStart) =>
        pid === 78 &&
        actualTag === tag &&
        (expectedStart === undefined || expectedStart === "replacement");
      await expect(stop()).rejects.toThrow();
      endpoint.done();
    }));

  it("skips PID fallback when the supervisor already proved exit", () =>
    scoped(async () => {
      const { stop, host, endpoint } = fixture(["inspect", "inspect", "tagStop"]);
      host.supervisor = async (target) => ({ target, pid: 78, startId: "original" });
      expect((await stop()).target).toBe(target);
      endpoint.done();
    }));
  it.each(["paused", "rebound", "restarted"] as const)(
    "refuses PID fallback after the sandbox is %s",
    (mode) =>
      scoped(async () => {
        const { stop, host, endpoint } = fixture([
          "inspect",
          "inspect",
          "tagStop",
          ...(mode === "paused" ? ["paused" as const] : []),
        ]);
        host.supervisor = async (target) => ({
          target,
          startId:
            mode === "restarted" && endpoint.requests.length === 3 ? "replacement" : "original",
          pid: mode === "rebound" && endpoint.requests.length === 3 ? 79 : 78,
        });
        host.verifyStop = async () => null;
        await expect(stop()).rejects.toThrow();
        endpoint.done();
      }),
  );
  it("limits the whole attempt to ten seconds even if verification ignores abort", () =>
    scoped(async () => {
      const { stop, host, endpoint } = fixture(["inspect", "inspect", "tagStop"]);
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let received: AbortSignal | undefined;
      host.verifyStop = async (_target, signal) => {
        received = signal;
        entered();
        return new Promise(() => {});
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        host.supervisor = async (target) => {
          vi.advanceTimersByTime(4000);
          return { target };
        };
        const attempt = stop();
        await Promise.race([started, attempt]);
        vi.advanceTimersByTime(5999);
        expect(received?.aborted).toBe(false);
        vi.advanceTimersByTime(1);
        expect(received?.aborted).toBe(true);
        await expect(attempt).rejects.toThrow("E2B stop unverified");
        expect(host.recordFailure).toHaveBeenCalledExactlyOnceWith("aborted");
        endpoint.done();
      } finally {
        vi.useRealTimers();
      }
    }));
  it("checks authority before serializing credentials and records only safe failure categories", () =>
    scoped(async () => {
      const { host, work, send } = fixture([]);
      const stringify = vi.spyOn(JSON, "stringify");
      try {
        const { call, dispatch } = work(exec);
        call.check.mockRejectedValue(new Error(secrets.apiKey));
        await expect(dispatch()).rejects.toThrow("E2B dispatch failed");
        const serialized = stringify.mock.calls.some(
          ([x]) => x?.headers?.["X-API-Key"] === secrets.apiKey,
        );
        expect(serialized).toBe(false);
      } finally {
        stringify.mockRestore();
      }
      expect(host.recordFailure).toHaveBeenCalledExactlyOnceWith("check");
      expect(send).not.toHaveBeenCalled();
    }));
  it("keeps inspection errors private even when recording fails", () =>
    scoped(async () => {
      const { host, stop, send } = fixture([]);
      host.recordFailure = vi.fn(() => {
        throw new Error(secrets.envdToken);
      });
      send.mockRejectedValue(new Error(secrets.apiKey));
      await expect(stop()).rejects.toThrow("E2B stop unverified");
      expect(host.recordFailure).toHaveBeenCalledExactlyOnceWith("inspect");
    }));
});

it("refuses an extra field in a work Start reply", () =>
  scoped(async () => {
    const { host, work, endpoint } = fixture(["inspect", "inspect", "exec"]);
    host.route.send = async (wire) => {
      const body = endpoint.receiveJson(wire);
      return { body: endpoint.requests.length === 3 ? { ...(body as object), extra: true } : body };
    };
    await expect(work(exec).dispatch()).rejects.toThrow();
    endpoint.done();
  }));

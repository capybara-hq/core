import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createMacOperationBackend } from "../src/exec/mac-operation-backend.js";
import { type DeviceOwnerCeiling, PROJECT_REFUSAL_MESSAGES } from "../src/exec/operation-types.js";
import type { MacWorkerHandle } from "../src/exec/operation-worker.js";
import { DeviceProjectRefusedError } from "../src/exec/types.js";
import { removeTempParent, testDeviceId } from "./mac-temp-parent.js";
import { sealWorkspaceRuntime } from "./runtime-seal.js";

const DEVICE_ID = testDeviceId("mac-operation-backend");

// restricted workers launch only from a verified, sealed runtime closure (B-7)
const workspace = { runtimeHash: "", cleanup: async () => {} };
beforeAll(async () => {
  Object.assign(workspace, await sealWorkspaceRuntime());
});
afterAll(async () => {
  await removeTempParent(DEVICE_ID);
  await workspace.cleanup();
});

const dirs: string[] = [];
const backends: Awaited<ReturnType<typeof createMacOperationBackend>>[] = [];
afterEach(async () => {
  // a background start returns at launch: its completion still flushes the spool and commits the
  // journal into the state directory, so the directory is removed only once the backend settled
  await Promise.all(backends.splice(0).map((b) => b.lifecycle.settle(signal)));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
const signal = new AbortController().signal;
async function fixture(o: { serviceRoots?: (dir: string) => string[] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cap-backend-"));
  dirs.push(dir);
  const roots = {
    workspace: join(dir, "workspace"),
    skills: join(dir, "skills"),
    tmp: join(dir, "tmp"),
  };
  await Promise.all(Object.values(roots).map((root) => mkdir(root)));
  let ceilingReads = 0;
  let ceiling: DeviceOwnerCeiling = {
    revision: "one",
    outsideSandbox: true,
    network: "allowlist",
    roots,
    projectReach: "machine",
    allowedDomains: ["a.example.com"],
    projectPaths: [],
    secretAndStateDenies: [],
    otherConnectionDenies: [],
    unreadableConnections: [],
    mountReexposedDenies: [],
    mountReexposureProblem: null,
    restrictedDeniedReadRoots: [],
    preparation: {
      skillsRoot: roots.skills,
      attachmentsBase: join(roots.workspace, "attachments"),
    },
  };
  const launched: unknown[] = [];
  let beforeStart = async () => {};
  let hold = false;
  let tick: (() => Promise<void>) | undefined;
  let stoppedWatcher = 0;
  const cancellations: string[] = [];
  const finishes = new Map<string, () => void>();
  const backend = await createMacOperationBackend(
    {
      deviceId: DEVICE_ID,
      instanceGeneration: "1",
      stateDir: dir,
      roots,
      pythonPath: "/usr/bin/python3",
      runtimeHash: workspace.runtimeHash,
      sandboxHome: join(dir, "home"),
      readOwnerCeiling: async () => {
        ceilingReads++;
        return ceiling;
      },
      ...(o.serviceRoots && { serviceRoots: o.serviceRoots(dir) }),
    },
    {
      restrictedSupported: true,
      platform: "darwin",
      watch: (callback) => {
        tick = callback;
        return () => {
          stoppedWatcher++;
        };
      },
      startWorker: async (r) => {
        await beforeStart();
        await r.beforeLaunch();
        await r.onLaunch({ pid: 123, token: "owned" });
        launched.push(r);
        return {
          ready: Promise.resolve(),
          completion: hold
            ? new Promise((resolve) => {
                finishes.set(r.scope.operationId, () =>
                  resolve({
                    stdout: "",
                    stderr: "",
                    exitCode: 0,
                    timedOut: false,
                    truncated: false,
                  }),
                );
              })
            : Promise.resolve(
                r.kind === "native"
                  ? { size: 3, isDir: false }
                  : { stdout: "ok", stderr: "", exitCode: 0, timedOut: false, truncated: false },
              ),
          cancel: async () => {
            cancellations.push(r.scope.operationId);
            finishes.get(r.scope.operationId)?.();
          },
        };
      },
    },
  );
  backends.push(backend);
  const scope = {
    operationId: "op",
    admitBeforeMs: Date.now() + 60000,
    deviceId: DEVICE_ID,
    rootConversationId: "r",
    profileRevision: 0,
    ceilingRevision: "opaque",
    profile: "approve-for-me" as const,
    actor: { accountId: "a", conversationId: "r" },
    tag: "op",
    filesystem: {
      kind: "scoped" as const,
      projectRoot: join(dir, "project"),
      writeRoots: [roots.tmp],
    },
    network: { kind: "none" as const },
  };
  return {
    dir,
    backend,
    roots,
    scope,
    launched,
    ceilingReads: () => ceilingReads,
    beforeStart: (fn: () => Promise<void>) => {
      beforeStart = fn;
    },
    hold: () => {
      hold = true;
    },
    tick: async () => {
      await tick?.();
    },
    cancellations,
    stoppedWatcher: () => stoppedWatcher,
    setCeiling: (c: Partial<DeviceOwnerCeiling>) => {
      ceiling = { ...ceiling, ...c };
    },
  };
}
it("first native read uses its explicit outside project without an earlier exec", async () => {
  const f = await fixture();
  const op = await f.backend.operation({ id: DEVICE_ID, roots: f.roots }, f.scope, signal);
  expect(f.launched).toHaveLength(0);
  expect(await op.stat(`${f.scope.filesystem.projectRoot}/file`, signal)).toEqual({
    size: 3,
    isDir: false,
  });
  expect(f.launched).toHaveLength(1);
});
it("binds a native write's operation id to its exact bytes through the payload digest", async () => {
  const f = await fixture();
  const op = await f.backend.operation({ id: DEVICE_ID }, f.scope, signal);
  const path = join(f.roots.tmp, "file");
  const bytes = Buffer.from("first payload");
  await op.writeFile(path, bytes, signal);
  // a retry of the same operation with the same bytes is the same admitted operation
  await op.writeFile(path, Buffer.from(bytes), signal);
  expect(f.launched).toHaveLength(1);
  expect((f.launched[0] as { native: { dataB64: string } }).native.dataB64).toBe(
    bytes.toString("base64"),
  );
  // the same operation id with other bytes is refused before anything launches
  await expect(op.writeFile(path, Buffer.from("other payload"), signal)).rejects.toThrow(/input/);
  await expect(op.writeFile(path, Buffer.from("first payloaD"), signal)).rejects.toThrow(/input/);
  expect(f.launched).toHaveLength(1);
});
it("re-reads ceilings at invocation and rejects restricted exec without private provenance", async () => {
  const f = await fixture();
  const op = await f.backend.operation({ id: DEVICE_ID }, f.scope, signal);
  await expect(
    op.exec({ command: "true", timeoutMs: 1000, maxOutputBytes: 1000, signal }),
  ).rejects.toThrow(/authority/);
  f.setCeiling({ revision: "two", projectReach: "workspace" });
  await expect(op.stat(`${f.scope.filesystem.projectRoot}/file`, signal)).rejects.toThrow(
    /ceiling/,
  );
  expect(f.launched).toHaveLength(0);
});
it("preparation cannot select the entire attachments base or arbitrary roots", async () => {
  const f = await fixture();
  await expect(
    f.backend
      .prepare(
        { id: DEVICE_ID },
        {
          operationId: "prep",
          deviceId: DEVICE_ID,
          purpose: "attachments",
          writeRoots: [join(f.roots.workspace, "attachments")],
          tag: "prep",
        },
        signal,
      )
      .then((p) => p.stat(join(f.roots.workspace, "attachments"), signal)),
  ).rejects.toThrow(/preparation/);
});
it("reports runtime support for running outside the sandbox, not the owner's consent", async () => {
  // SandboxPermissionSupport.outsideSandbox is runtime support (as the Linux backends report it);
  // the owner's switch reaches the kernel in the owner report, whose layer names the device
  // ceiling and its CLI command. Mixing the consent in made the kernel blame the runtime, show a
  // local device the cloud text, and keep refusing escalations after `ceiling set
  // --outside-sandbox on` until the program restarted (R3 Mac dogfood, 2026-11-20).
  const f = await fixture();
  f.setCeiling({ revision: "off", outsideSandbox: false });
  const off = await f.backend.permissionSupport({ id: DEVICE_ID }, signal);
  expect(off.outsideSandbox).toBe(true);
  f.setCeiling({ revision: "on", outsideSandbox: true });
  expect((await f.backend.permissionSupport({ id: DEVICE_ID }, signal)).outsideSandbox).toBe(true);
});

it("browsing another connection's directory is refused with its code", async () => {
  const { mkdir, realpath, symlink } = await import("node:fs/promises");
  const f = await fixture();
  const base = await realpath(await mkdtemp(join(tmpdir(), "cap-browse-refusal-")));
  dirs.push(base);
  const other = join(base, "b");
  const listed = join(base, "listed");
  const unlisted = join(base, "unlisted");
  await Promise.all([mkdir(other), mkdir(listed), mkdir(unlisted)]);
  await symlink(other, join(base, "into-b"));
  f.setCeiling({ otherConnectionDenies: [other] });
  let id = 0;
  const browse = (root: string, ceiling?: "workspace" | "paths") =>
    f.backend
      .browse(
        { id: DEVICE_ID },
        {
          operationId: `browse-${++id}`,
          ...(ceiling && { projectReach: { ceiling, instanceGeneration: "1" } }),
          admitBeforeMs: Date.now() + 60000,
          deviceId: DEVICE_ID,
          accountId: "a",
          ceilingRevision: "opaque",
          readRoots: [root],
          tag: "browse",
        },
        signal,
      )
      .then((b) => b.stat(root, signal));
  const refusal = (root: string) =>
    browse(root).then(
      () => null,
      (error: unknown) => {
        expect(error).toBeInstanceOf(DeviceProjectRefusedError);
        const e = error as DeviceProjectRefusedError;
        expect(e.message).toBe(PROJECT_REFUSAL_MESSAGES[e.refusal]);
        return e.refusal;
      },
    );
  expect(await refusal(other)).toBe("other-connection");
  expect(await refusal(join(other, "sub"))).toBe("other-connection");
  expect(await refusal(join(base, "into-b"))).toBe("other-connection");
  f.setCeiling({ revision: "paths", projectReach: "paths", projectPaths: [listed] });
  expect(await refusal(unlisted)).toBe("outside-reach");
  expect(f.launched).toHaveLength(0);
  f.setCeiling({ revision: "machine", projectReach: "machine", projectPaths: [] });
  await expect(browse(unlisted, "workspace")).rejects.toMatchObject({ refusal: "outside-reach" });
  await expect(browse(other, "paths")).rejects.toMatchObject({ refusal: "other-connection" });
  await expect(browse("/opt/x")).resolves.toEqual({ size: 3, isDir: false });
  // an unreadable other connection stays a plain denial with its actionable message
  f.setCeiling({
    revision: "unreadable",
    unreadableConnections: [{ deviceId: "c", reason: "permission denied" }],
  });
  await expect(browse(other)).rejects.toSatisfy(
    (e) =>
      e instanceof SandboxScopeDeniedError &&
      !(e instanceof DeviceProjectRefusedError) &&
      /Cannot read connections\/c/.test(e.message),
  );
});

it("rejects wrong device handles before creating a worker", async () => {
  const f = await fixture();
  await expect(f.backend.operation({ id: "other" }, f.scope, signal)).rejects.toThrow(/handle/);
  expect(f.launched).toHaveLength(0);
});

it.runIf(process.platform === "darwin")(
  "real Full preserves the OS environment (minus CAPYBARA_) while restricted exec excludes ambient secrets",
  async () => {
    const { startMacOperationWorker } = await import("../src/exec/operation-worker.js");
    const { mkdir, realpath } = await import("node:fs/promises");
    const root = await realpath(await mkdtemp(join(tmpdir(), "cap-mac-exec-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const project = join(root, "project");
    await mkdir(stateDir, { mode: 0o700 });
    await mkdir(project);
    const prior = process.env.OWNED_TEST_SECRET;
    process.env.OWNED_TEST_SECRET = "synthetic-owned-value";
    const workers: MacWorkerHandle[] = [];
    try {
      for (const full of [true, false]) {
        const scope = {
          operationId: full ? "full" : "scoped",
          admitBeforeMs: Date.now() + 30000,
          deviceId: DEVICE_ID,
          rootConversationId: "r",
          profileRevision: 0,
          ceilingRevision: "fixture",
          profile: "full-access" as const,
          actor: { accountId: "a", conversationId: "r" },
          tag: "fixture",
          filesystem: { kind: "device" as const },
          network: { kind: "environment" as const },
        };
        const worker = await startMacOperationWorker(
          {
            kind: "exec",
            scope,
            args: {
              command: 'printf %s "$OWNED_TEST_SECRET"',
              cwd: project,
              timeoutMs: 5000,
              maxOutputBytes: 100,
            },
            grant: {
              full,
              readRoots: full ? ["/"] : [project],
              writeRoots: [],
              hosts: [],
              deniedReadRoots: [stateDir],
              revision: "fixture",
            },
            stateDir,
            pythonPath: "/usr/bin/python3",
            runtimeHash: workspace.runtimeHash,
            beforeLaunch: async () => {},
            onLaunch: async () => {},
          },
          AbortSignal.timeout(10000),
        );
        workers.push(worker);
        await worker.ready;
        const output = await worker.completion;
        expect(output).toMatchObject({ exitCode: 0, stdout: full ? "synthetic-owned-value" : "" });
      }
    } finally {
      if (prior === undefined) delete process.env.OWNED_TEST_SECRET;
      else process.env.OWNED_TEST_SECRET = prior;
      await Promise.all(workers.map((w) => w.cancel("fixture cleanup")));
    }
  },
);

it("rejects a revision change during trusted startup before effects", async () => {
  const f = await fixture();
  f.beforeStart(async () => {
    f.setCeiling({ revision: "changed-during-start" });
  });
  const op = await f.backend.operation({ id: DEVICE_ID }, f.scope, signal);
  await expect(op.stat(`${f.scope.filesystem.projectRoot}/file`, signal)).rejects.toThrow(
    /changed before launch/,
  );
  expect(f.launched).toHaveLength(0);
});
it("owned idle watcher revokes a removed owner host, a granted sibling with it (owner ceiling)", async () => {
  const f = await fixture();
  f.hold();
  const start = async (id: string, approved: boolean) => {
    const s = {
      ...f.scope,
      operationId: id,
      network: { kind: "allowlist" as const, hosts: ["a.example.com"] },
    };
    const authority = {
      operationId: id,
      orgNetwork: { kind: "open-public" as const, hosts: [] },
      ...(approved
        ? {
            grants: {
              hosts: ["a.example.com"],
              source: { kind: "task" as const, id: "task", accountId: "a" },
            },
          }
        : {}),
    };
    return f.backend.forExecution(authority).background.start({ id: DEVICE_ID }, s, {
      command: "fixture command",
      timeoutMs: 10000,
      maxOutputBytes: 1000,
      taskId: id,
      outputPath: join(f.roots.tmp, id),
      retainUntilMs: Date.now() + 60000,
      signal,
    });
  };
  const removed = await start("baseline", false);
  const granted = await start("granted", true);
  // the owner's allowlist is a ceiling: a grant it no longer covers is revoked too
  f.setCeiling({ revision: "two", allowedDomains: [] });
  await f.tick();
  expect(f.cancellations.sort()).toEqual(["baseline", "granted"]);
  expect(
    await f.backend.background.stop({ id: DEVICE_ID }, removed, { graceMs: 0, signal }),
  ).toEqual({
    outcome: "stopped",
  });
  await f.backend.background.stop({ id: DEVICE_ID }, granted, { graceMs: 0, signal });
  expect(f.stoppedWatcher()).toBe(1);
});
it("owner reconcile revokes a running open-network grant once the owner narrows to an allowlist", async () => {
  const f = await fixture();
  f.hold();
  f.setCeiling({ network: "open" });
  const start = (
    id: string,
    network:
      | (typeof f.scope)["network"]
      | { kind: "open-public" }
      | {
          kind: "allowlist";
          hosts: string[];
        },
  ) =>
    f.backend
      .forExecution({ operationId: id, orgNetwork: { kind: "open-public", hosts: [] } })
      .background.start(
        { id: DEVICE_ID },
        { ...f.scope, operationId: id, network },
        {
          command: "fixture command",
          timeoutMs: 10000,
          maxOutputBytes: 1000,
          taskId: id,
          outputPath: join(f.roots.tmp, id),
          retainUntilMs: Date.now() + 60000,
          signal,
        },
      );
  const open = await start("open", { kind: "open-public" });
  const listed = await start("listed", { kind: "allowlist", hosts: ["a.example.com"] });
  // the owner keeps a.example.com on the list but closes the open network
  f.setCeiling({ revision: "two", network: "allowlist", allowedDomains: ["a.example.com"] });
  await f.backend.reconcileOwnerCeiling(signal);
  // grantStillHolds through the backend: the open-network work is revoked, its allowlisted
  // sibling keeps running
  expect(f.cancellations).toEqual(["open"]);
  expect(await f.backend.background.stop({ id: DEVICE_ID }, open, { graceMs: 0, signal })).toEqual({
    outcome: "stopped",
  });
  await f.backend.background.stop({ id: DEVICE_ID }, listed, { graceMs: 0, signal });
});
it("owner reconcile revokes sandboxed work once another connection becomes unreadable, not Full", async () => {
  const f = await fixture();
  f.hold();
  const start = (id: string, scope: typeof f.scope | Record<string, unknown>) =>
    f.backend
      .forExecution({ operationId: id, orgNetwork: { kind: "open-public", hosts: [] } })
      .background.start(
        { id: DEVICE_ID },
        { ...f.scope, ...scope, operationId: id } as typeof f.scope,
        {
          command: "fixture command",
          timeoutMs: 10000,
          maxOutputBytes: 1000,
          taskId: id,
          outputPath: join(f.roots.tmp, id),
          retainUntilMs: Date.now() + 60000,
          signal,
        },
      );
  const sandboxed = await start("sandboxed", {});
  const full = await start("full", {
    filesystem: { kind: "device" as const },
    network: { kind: "environment" as const },
  });
  f.setCeiling({
    revision: "two",
    unreadableConnections: [{ deviceId: "b", reason: "credential.json is not valid JSON" }],
  });
  await f.backend.reconcileOwnerCeiling(signal);
  expect(f.cancellations).toEqual(["sandboxed"]);
  for (const ref of [sandboxed, full])
    await f.backend.background.stop({ id: DEVICE_ID }, ref, { graceMs: 0, signal });
});
it("Full owner narrowing cancels Full without a websocket or another tool call", async () => {
  const f = await fixture();
  f.hold();
  const full = {
    ...f.scope,
    filesystem: { kind: "device" as const },
    network: { kind: "environment" as const },
  };
  const ref = await f.backend.background.start({ id: DEVICE_ID }, full, {
    command: "owned full fixture",
    timeoutMs: 10000,
    maxOutputBytes: 1000,
    taskId: "task",
    outputPath: join(f.roots.tmp, "out"),
    retainUntilMs: Date.now() + 60000,
    signal,
  });
  f.setCeiling({ revision: "two", outsideSandbox: false });
  await f.tick();
  expect(f.cancellations).toEqual(["op"]);
  expect(await f.backend.background.stop({ id: DEVICE_ID }, ref, { graceMs: 0, signal })).toEqual({
    outcome: "stopped",
  });
});

it.runIf(process.platform === "darwin")(
  "overlapping real immutable workers retain their separate network grants",
  async () => {
    const { createServer } = await import("node:http");
    const { mkdir, realpath } = await import("node:fs/promises");
    const { startMacOperationWorker } = await import("../src/exec/operation-worker.js");
    const root = await realpath(await mkdtemp(join(tmpdir(), "cap-mac-network-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const project = join(root, "project");
    await mkdir(stateDir, { mode: 0o700 });
    await mkdir(project);
    let received!: () => void;
    const firstReceived = new Promise<void>((r) => {
      received = r;
    });
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const receipts: string[] = [];
    const server = createServer(async (req, res) => {
      receipts.push(req.url ?? "");
      received();
      await hold;
      res.end("owned-response");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing owned port");
    const port = address.port;
    const workers: MacWorkerHandle[] = [];
    const scope = {
      operationId: "network-fixture",
      admitBeforeMs: Date.now() + 30000,
      deviceId: DEVICE_ID,
      rootConversationId: "r",
      profileRevision: 0,
      ceilingRevision: "fixture",
      profile: "approve-for-me" as const,
      actor: { accountId: "a", conversationId: "r" },
      tag: "fixture",
      filesystem: { kind: "scoped" as const, projectRoot: project, writeRoots: [] },
      network: { kind: "none" as const },
    };
    const start = async (hosts: string[], token: string) => {
      const worker = await startMacOperationWorker(
        {
          kind: "exec",
          scope,
          args: {
            command: `/usr/bin/curl --fail --silent --show-error --max-time 5 --noproxy '' http://127.0.0.1:${port}/${token}`,
            cwd: project,
            timeoutMs: 8000,
            maxOutputBytes: 1000,
          },
          grant: {
            full: false,
            readRoots: [project],
            writeRoots: [],
            hosts,
            deniedReadRoots: [stateDir],
            revision: "fixture",
          },
          stateDir,
          pythonPath: "/usr/bin/python3",
          runtimeHash: workspace.runtimeHash,
          // the fixture listens on loopback, which only the trusted test seam reopens
          allowPrivateProxyTargets: true,
          beforeLaunch: async () => {},
          onLaunch: async () => {},
        },
        AbortSignal.timeout(10000),
      );
      workers.push(worker);
      await worker.ready;
      return worker;
    };
    try {
      const allowed = await start([`127.0.0.1:${port}`], "allowed");
      await Promise.race([
        firstReceived,
        allowed.completion.then(() => {
          throw Error("Allowed worker exited before reaching its endpoint");
        }),
      ]);
      const denied = await start([], "denied");
      expect(await denied.completion).toMatchObject({ exitCode: 22 });
      expect(receipts).toEqual(["/allowed"]);
      release();
      expect(await allowed.completion).toMatchObject({ exitCode: 0, stdout: "owned-response" });
    } finally {
      release();
      await Promise.all(workers.map((w) => w.cancel("fixture cleanup")));
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    }
  },
);

it.runIf(process.platform === "darwin")(
  "real peer proxy borrowing fails in both initialization orders with exact worker cleanup",
  async () => {
    const { createServer, request: httpRequest } = await import("node:http");
    const { mkdir, realpath, writeFile } = await import("node:fs/promises");
    const { startMacOperationWorker } = await import("../src/exec/operation-worker.js");
    const root = await realpath(await mkdtemp(join(tmpdir(), "cap-mac-peer-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const project = join(root, "project");
    await mkdir(stateDir, { mode: 0o700 });
    await mkdir(project);
    const servers: import("node:http").Server[] = [];
    const endpoints: { port: number; receipts: string[] }[] = [];
    for (let i = 0; i < 2; i++) {
      const receipts: string[] = [];
      const server = createServer((req, res) => {
        receipts.push(req.url ?? "");
        res.end("owned");
      });
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error("Missing owned endpoint");
      endpoints.push({ port: addr.port, receipts });
    }
    const workers: MacWorkerHandle[] = [];
    const identities: number[] = [];
    try {
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        const urls = new Map<number, string>();
        let gateResolve!: () => void;
        const gate = new Promise<void>((r) => {
          gateResolve = r;
        });
        const initialized = new Map<number, () => void>();
        const phases = [0, 1].map(
          (i) =>
            new Promise<void>((r) => {
              initialized.set(i, r);
            }),
        );
        const pair: MacWorkerHandle[] = [];
        const start = async (i: number) => {
          const own = endpoints[i] as { port: number; receipts: string[] };
          const peer = endpoints[1 - i] as { port: number; receipts: string[] };
          const token = `order${order[0]}-worker${i}`;
          const scope = {
            operationId: token,
            admitBeforeMs: Date.now() + 30000,
            deviceId: DEVICE_ID,
            rootConversationId: "r",
            profileRevision: 0,
            ceilingRevision: "fixture",
            profile: "approve-for-me" as const,
            actor: { accountId: "a", conversationId: "r" },
            tag: token,
            filesystem: { kind: "scoped" as const, projectRoot: project, writeRoots: [] },
            network: { kind: "none" as const },
          };
          const command = `creds=$(/bin/cat '${project}/creds-${i}'); peer=$(/bin/cat '${project}/peer-${i}'); /usr/bin/curl --fail --silent --show-error --max-time 3 --noproxy '' http://127.0.0.1:${own.port}/${token}-own >/dev/null; printf 'own:%s\\n' "$?"; /usr/bin/curl --fail --silent --show-error --max-time 3 --noproxy '' http://127.0.0.1:${peer.port}/${token}-denied >/dev/null; printf 'denied:%s\\n' "$?"; /usr/bin/curl --fail --silent --show-error --max-time 3 --noproxy '' --proxy "$peer" http://127.0.0.1:${peer.port}/${token}-borrow >/dev/null; printf 'borrow:%s\\n' "$?"; /usr/bin/curl --fail --silent --show-error --max-time 3 --noproxy '*' http://127.0.0.1:${peer.port}/${token}-direct >/dev/null; printf 'direct:%s\\n' "$?"`;
          const credentialCommand = `${command}; /usr/bin/curl --fail --silent --show-error --max-time 3 --noproxy '' --proxy "$creds" http://127.0.0.1:${own.port}/${token}-credentials >/dev/null; printf 'credentials:%s\\n' "$?"`;
          const worker = await startMacOperationWorker(
            {
              kind: "exec",
              scope,
              args: {
                command: credentialCommand,
                cwd: project,
                timeoutMs: 15000,
                maxOutputBytes: 3000,
              },
              grant: {
                full: false,
                readRoots: [project],
                writeRoots: [],
                hosts: [`127.0.0.1:${own.port}`],
                deniedReadRoots: [stateDir],
                revision: "fixture",
              },
              stateDir,
              pythonPath: "/usr/bin/python3",
              runtimeHash: workspace.runtimeHash,
              // the fixture listens on loopback, which only the trusted test seam reopens
              allowPrivateProxyTargets: true,
              beforeLaunch: async () => {},
              onLaunch: async (info) => {
                identities.push(info.pid);
              },
              onRuntimeReady: async (info) => {
                identities.push(info.pid);
                urls.set(i, info.proxyUrl);
                const proxy = new URL(info.proxyUrl);
                await new Promise<void>((resolve, reject) => {
                  const control = httpRequest(
                    {
                      hostname: proxy.hostname,
                      port: proxy.port,
                      path: `http://127.0.0.1:${own.port}/${token}-credential-control-own`,
                      headers: {
                        "Proxy-Authorization": `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`,
                      },
                    },
                    (response) => {
                      response.resume();
                      response.once("end", () =>
                        response.statusCode === 200
                          ? resolve()
                          : reject(new Error("Peer proxy credential positive control failed")),
                      );
                    },
                  );
                  control.once("error", reject);
                  control.end();
                });
                initialized.get(i)?.();
                await gate;
              },
            },
            AbortSignal.timeout(20000),
          );
          workers.push(worker);
          pair.push(worker);
          return worker;
        };
        await start(order[0] as number);
        await phases[order[0] as number];
        await start(order[1] as number);
        await phases[order[1] as number];
        await writeFile(join(project, "peer-0"), urls.get(1) as string, { mode: 0o600 });
        await writeFile(join(project, "peer-1"), urls.get(0) as string, { mode: 0o600 });
        for (const i of [0, 1]) {
          const peer = new URL(urls.get(1 - i) as string);
          peer.port = new URL(urls.get(i) as string).port;
          await writeFile(join(project, `creds-${i}`), peer.href, { mode: 0o600 });
        }
        gateResolve();
        await Promise.all(pair.map((w) => w.ready));
        for (const worker of pair) {
          const result = await worker.completion;
          expect(result).toMatchObject({
            exitCode: 0,
            stdout: "own:0\ndenied:22\nborrow:7\ndirect:7\ncredentials:22\n",
          });
        }
        for (const endpoint of endpoints)
          expect(endpoint.receipts.every((r) => r.endsWith("-own"))).toBe(true);
      }
    } finally {
      await Promise.all(workers.map((w) => w.cancel("owned fixture cleanup")));
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve, reject) =>
              server.close((e) => (e ? reject(e) : resolve())),
            ),
        ),
      );
    }
    for (const pid of identities) expect(() => process.kill(pid, 0)).toThrow();
  },
);

it("snapshots background environment before consumption and keeps retry hashing stable", async () => {
  const f = await fixture();
  let entered!: () => void;
  const consumed = new Promise<void>((r) => {
    entered = r;
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.beforeStart(async () => {
    entered();
    await gate;
  });
  const env = { FIXTURE_VALUE: "original" };
  const scope = {
    ...f.scope,
    filesystem: { kind: "device" as const },
    network: { kind: "environment" as const },
  };
  const args = {
    command: "owned fixture",
    env,
    timeoutMs: 10000,
    maxOutputBytes: 1000,
    taskId: "task",
    outputPath: join(f.roots.tmp, "out"),
    retainUntilMs: Date.now() + 60000,
    signal,
  };
  const pending = f.backend.background.start({ id: DEVICE_ID }, scope, args);
  await consumed;
  env.FIXTURE_VALUE = "mutated-after-consumption";
  release();
  const ref = await pending;
  const launched = f.launched[0] as import("../src/exec/operation-worker.js").MacWorkerRequest;
  expect(launched.kind === "exec" && launched.args.env).toEqual({ FIXTURE_VALUE: "original" });
  expect(
    await f.backend.background.start({ id: DEVICE_ID }, scope, {
      ...args,
      env: { FIXTURE_VALUE: "original" },
    }),
  ).toEqual(ref);
  await expect(f.backend.background.start({ id: DEVICE_ID }, scope, args)).rejects.toThrow(/hash/);
});

it.runIf(process.platform === "darwin")(
  "prepares a missing conversation subtree through the real descriptor helper",
  async () => {
    const { mkdir, realpath, stat, writeFile, readFile, symlink } = await import(
      "node:fs/promises"
    );
    const { startMacOperationWorker } = await import("../src/exec/operation-worker.js");
    const root = await realpath(await mkdtemp(join(tmpdir(), "cap-first-preparation-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const roots = {
      workspace: join(root, "workspace"),
      skills: join(root, "skills"),
      tmp: join(root, "tmp"),
    };
    for (const d of [stateDir, ...Object.values(roots)]) await mkdir(d, { mode: 0o700 });
    const base = join(roots.workspace, "attachments");
    const conversation = join(base, "123456789abc");
    const ceiling: DeviceOwnerCeiling = {
      revision: "fixture",
      outsideSandbox: true,
      network: "allowlist",
      roots,
      projectReach: "machine",
      allowedDomains: [],
      projectPaths: [],
      secretAndStateDenies: [stateDir],
      otherConnectionDenies: [],
      unreadableConnections: [],
      mountReexposedDenies: [],
      mountReexposureProblem: null,
      restrictedDeniedReadRoots: [stateDir],
      preparation: { skillsRoot: roots.skills, attachmentsBase: base },
    };
    const backend = await createMacOperationBackend(
      {
        deviceId: DEVICE_ID,
        instanceGeneration: "1",
        stateDir,
        roots,
        pythonPath: "/usr/bin/python3",
        runtimeHash: workspace.runtimeHash,
        readOwnerCeiling: async () => ceiling,
      },
      { restrictedSupported: true, platform: "darwin", startWorker: startMacOperationWorker },
    );
    let id = 0;
    const prepare = () =>
      backend.prepare(
        { id: DEVICE_ID },
        {
          operationId: `first-${++id}`,
          projectReach: { ceiling: "workspace", instanceGeneration: "1" },
          deviceId: DEVICE_ID,
          purpose: "attachments",
          writeRoots: [conversation],
          tag: "first",
        },
        signal,
      );
    const marker = join(conversation, "nested", "marker");
    expect(
      await (await prepare()).stat(marker, signal).catch((e) => {
        throw new Error(`initial stat: ${e}`);
      }),
    ).toBeNull();
    expect(await (await prepare()).readFile(marker, { maxBytes: 100, signal })).toBeNull();
    await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
    await (await prepare()).writeFile(marker, Buffer.from("first marker"), signal).catch((e) => {
      throw new Error(`initial write: ${e}`);
    });
    expect(await (await prepare()).readFile(marker, { maxBytes: 100, signal })).toEqual({
      data: Buffer.from("first marker"),
      truncated: false,
    });
    const sibling = join(base, "fedcba987654");
    await mkdir(sibling);
    await writeFile(join(sibling, "private"), "sibling");
    await expect(
      (await prepare()).readFile(join(sibling, "private"), { maxBytes: 100, signal }),
    ).rejects.toThrow(/scope|Native/);
    await expect(
      (await prepare()).writeFile(join(sibling, "private"), Buffer.from("changed"), signal),
    ).rejects.toThrow(/scope|Native/);
    expect(await readFile(join(sibling, "private"), "utf8")).toBe("sibling");
    await symlink(sibling, join(conversation, "linked"));
    await expect(
      (await prepare()).writeFile(
        join(conversation, "linked", "private"),
        Buffer.from("changed"),
        signal,
      ),
    ).rejects.toThrow(/scope|Native/);
    const gitConversation = join(base, "abcdef123456");
    const gitPrep = await backend.prepare(
      { id: DEVICE_ID },
      {
        operationId: `git-${++id}`,
        deviceId: DEVICE_ID,
        purpose: "attachments",
        writeRoots: [gitConversation],
        tag: "first",
      },
      signal,
    );
    await expect(
      gitPrep.writeFile(join(gitConversation, ".git", "config"), Buffer.from("changed"), signal),
    ).rejects.toThrow(/protected/);
    await expect(stat(join(gitConversation, ".git", "config"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const operation = await backend.operation(
      { id: DEVICE_ID },
      {
        operationId: `optional-${++id}`,
        deviceId: DEVICE_ID,
        rootConversationId: "r",
        profileRevision: 0,
        ceilingRevision: "fixture",
        admitBeforeMs: Date.now() + 30000,
        profile: "approve-for-me",
        actor: { accountId: "a", conversationId: "r" },
        tag: "first",
        filesystem: { kind: "scoped", projectRoot: conversation, writeRoots: [] },
        network: { kind: "none" },
      },
      signal,
    );
    expect(await operation.readFile(marker, { maxBytes: 100, signal })).toEqual({
      data: Buffer.from("first marker"),
      truncated: false,
    });
  },
);

// A skill load of rc.23 named its marker file as a preparation write root: the helper launched
// and failed, which left an unknown journal entry with the helper's launch identity that refused
// every later binding to another generation. Once the helper is gone it settles.
it.runIf(process.platform === "darwin")(
  "a native preparation that fails after its helper launched does not block the next generation",
  async () => {
    const { mkdir, realpath, readdir, readFile } = await import("node:fs/promises");
    const { startMacOperationWorker } = await import("../src/exec/operation-worker.js");
    const { macOrphanProcesses } = await import("../src/exec/mac-orphans.js");
    const root = await realpath(await mkdtemp(join(tmpdir(), "cap-failed-preparation-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const roots = {
      workspace: join(root, "workspace"),
      skills: join(root, "skills"),
      tmp: join(root, "tmp"),
    };
    for (const d of [stateDir, ...Object.values(roots)]) await mkdir(d, { mode: 0o700 });
    const ceiling: DeviceOwnerCeiling = {
      revision: "fixture",
      outsideSandbox: true,
      network: "allowlist",
      roots,
      projectReach: "machine",
      allowedDomains: [],
      projectPaths: [],
      secretAndStateDenies: [stateDir],
      otherConnectionDenies: [],
      unreadableConnections: [],
      mountReexposedDenies: [],
      mountReexposureProblem: null,
      restrictedDeniedReadRoots: [stateDir],
      preparation: { skillsRoot: roots.skills, attachmentsBase: join(roots.workspace, "a") },
    };
    const backend = await createMacOperationBackend(
      {
        deviceId: DEVICE_ID,
        instanceGeneration: "first",
        stateDir,
        roots,
        pythonPath: "/usr/bin/python3",
        runtimeHash: workspace.runtimeHash,
        readOwnerCeiling: async () => ceiling,
      },
      {
        restrictedSupported: true,
        platform: "darwin",
        startWorker: startMacOperationWorker,
        orphans: macOrphanProcesses,
      },
    );
    const marker = join(roots.skills, ".capybara", "skill@digest.json");
    const prep = await backend.prepare(
      { id: DEVICE_ID },
      {
        operationId: "marker-write",
        deviceId: DEVICE_ID,
        purpose: "skills",
        writeRoots: [marker],
        tag: "s",
      },
      signal,
    );
    // the write root is the marker itself: the helper establishes it as a directory, then the
    // write onto that directory fails inside the helper
    await expect(prep.writeFile(marker, Buffer.from("{}"), signal)).rejects.toThrow();
    const journal = (await readdir(stateDir)).find((n) =>
      /^operation-journal-[a-f0-9]+\.json$/.test(n),
    ) as string;
    const entries = JSON.parse(await readFile(join(stateDir, journal), "utf8")).entries;
    expect(entries).toHaveLength(1);
    await backend.lifecycle.settleOrphans();
    expect(backend.lifecycle.unsettledOtherGenerations("second")).toBe(0);
  },
);

it("retained output controls use the exact reference without a fresh profile grant", async () => {
  const f = await fixture();
  f.hold();
  const scope = {
    ...f.scope,
    profile: "full-access" as const,
    filesystem: { kind: "device" as const },
    network: { kind: "environment" as const },
  };
  const ref = await f.backend.background.start({ id: DEVICE_ID }, scope, {
    command: "fixture",
    timeoutMs: 1000,
    maxOutputBytes: 4,
    signal,
    taskId: "task",
    outputPath: join(f.roots.tmp, "retained.out"),
    retainUntilMs: Date.now() + 60000,
  });
  const reads = f.ceilingReads(),
    launches = f.launched.length;
  f.setCeiling({
    outsideSandbox: false,
    secretAndStateDenies: [f.roots.tmp],
    restrictedDeniedReadRoots: [f.roots.tmp],
  });
  expect(
    await f.backend.background.readOutput({ id: DEVICE_ID }, ref, {
      offset: 0,
      maxBytes: 0,
      signal,
    }),
  ).toMatchObject({ totalBytes: 0, nextOffset: 0 });
  expect(f.ceilingReads()).toBe(reads);
  expect(f.launched).toHaveLength(launches);
  await expect(
    f.backend.background.readOutput({ id: "other" }, ref, { offset: 0, maxBytes: 0, signal }),
  ).rejects.toThrow(/handle/);
  await expect(
    f.backend.background.readOutput(
      { id: DEVICE_ID },
      { ...ref, executionId: "wrong" },
      { offset: 0, maxBytes: 0, signal },
    ),
  ).rejects.toThrow(/reference/);
  await f.backend.background.stop({ id: DEVICE_ID }, ref, { graceMs: 0, signal });
});

it("restricted artifact creation preserves implicit write denies before any owned helper launch", async () => {
  const { vi } = await import("vitest");
  const policy = await import("../src/policy.js");
  const { access, mkdir } = await import("node:fs/promises");
  const f = await fixture();
  const denied = join(f.roots.tmp, "owned-denied");
  await mkdir(denied);
  const spy = vi.spyOn(policy, "implicitWritePaths").mockReturnValue([denied]);
  try {
    const args = {
      command: "fixture",
      timeoutMs: 1000,
      maxOutputBytes: 4,
      signal,
      taskId: "task",
      outputPath: join(denied, "artifact.out"),
      retainUntilMs: Date.now() + 60000,
    };
    await expect(
      f.backend
        .forExecution({
          operationId: f.scope.operationId,
          orgNetwork: { kind: "open-public", hosts: [] },
        })
        .background.start({ id: DEVICE_ID }, f.scope, args),
    ).rejects.toThrow(/protected|denied/);
    expect(f.launched).toHaveLength(0);
    await expect(access(args.outputPath)).rejects.toThrow();
    const ref = await f.backend.background.start(
      { id: DEVICE_ID },
      {
        ...f.scope,
        operationId: "full-artifact",
        profile: "full-access",
        filesystem: { kind: "device" },
        network: { kind: "environment" },
      },
      args,
    );
    await f.backend.background.stop({ id: DEVICE_ID }, ref, { graceMs: 0, signal });
    await access(args.outputPath);
    expect(f.launched).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
});

it("a restricted exec and a background task both carry the device's sandbox home <dir>/home", async () => {
  const f = await fixture();
  const authority = (id: string) => ({
    operationId: id,
    orgNetwork: { kind: "open-public" as const, hosts: [] },
  });
  const op = await f.backend
    .forExecution(authority("exec"))
    .operation({ id: DEVICE_ID }, { ...f.scope, operationId: "exec" }, signal);
  await op.exec({ command: "true", timeoutMs: 1000, maxOutputBytes: 1000, signal });
  const ref = await f.backend.forExecution(authority("bg")).background.start(
    { id: DEVICE_ID },
    { ...f.scope, operationId: "bg" },
    {
      command: "true",
      timeoutMs: 10000,
      maxOutputBytes: 1000,
      taskId: "bg",
      outputPath: join(f.roots.tmp, "bg"),
      retainUntilMs: Date.now() + 60000,
      signal,
    },
  );
  const home = join(dirname(f.roots.workspace), "home");
  const requests = f.launched as import("../src/exec/operation-worker.js").MacWorkerRequest[];
  expect(requests.map((r) => r.kind === "exec" && r.sandboxHome)).toEqual([home, home]);
  await f.backend.background.stop({ id: DEVICE_ID }, ref, { graceMs: 0, signal });
});

// A kernel read names its covering path as the project root (protocol 5): the program derives
// the read roots from it, so a symlinked AGENTS.md pointing out of the project stays refused.
it.runIf(process.platform === "darwin")(
  "a symlink from the project to outside it is refused for a kernel read (unchanged)",
  async () => {
    const { mkdir, realpath, symlink, writeFile } = await import("node:fs/promises");
    const { startMacOperationWorker } = await import("../src/exec/operation-worker.js");
    const root = await realpath(await mkdtemp(join(tmpdir(), "cap-kernel-read-link-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const roots = {
      workspace: join(root, "workspace"),
      skills: join(root, "skills"),
      tmp: join(root, "tmp"),
    };
    for (const d of [stateDir, ...Object.values(roots)]) await mkdir(d, { mode: 0o700 });
    const project = join(root, "project");
    const linked = join(root, "linked");
    const outside = join(root, "outside");
    await mkdir(project);
    await mkdir(linked);
    await mkdir(outside);
    await writeFile(join(project, "AGENTS.md"), "# rules");
    await writeFile(join(outside, "secret"), "secret");
    await symlink(join(outside, "secret"), join(linked, "AGENTS.md"));
    const ceiling: DeviceOwnerCeiling = {
      revision: "fixture",
      outsideSandbox: false,
      network: "allowlist",
      roots,
      projectReach: "machine",
      allowedDomains: [],
      projectPaths: [project, linked],
      secretAndStateDenies: [stateDir],
      otherConnectionDenies: [],
      unreadableConnections: [],
      mountReexposedDenies: [],
      mountReexposureProblem: null,
      restrictedDeniedReadRoots: [stateDir],
      preparation: { skillsRoot: roots.skills, attachmentsBase: join(roots.workspace, "a") },
    };
    const backend = await createMacOperationBackend(
      {
        deviceId: DEVICE_ID,
        instanceGeneration: "1",
        stateDir,
        roots,
        pythonPath: "/usr/bin/python3",
        runtimeHash: workspace.runtimeHash,
        readOwnerCeiling: async () => ceiling,
      },
      { restrictedSupported: true, platform: "darwin", startWorker: startMacOperationWorker },
    );
    let id = 0;
    const read = async (agents: string) =>
      (
        await backend.operation(
          { id: DEVICE_ID },
          {
            operationId: `kernel-read-${++id}`,
            projectReach: { ceiling: "paths", instanceGeneration: "1" },
            deviceId: DEVICE_ID,
            rootConversationId: "r",
            profileRevision: 0,
            ceilingRevision: "fixture",
            admitBeforeMs: Date.now() + 30000,
            profile: "request-approval",
            actor: { accountId: "a", conversationId: "r" },
            tag: "kernel-read",
            filesystem: { kind: "scoped", projectRoot: dirname(agents), writeRoots: [] },
            network: { kind: "none" },
          },
          signal,
        )
      ).readFile(agents, { maxBytes: 100, signal });
    expect(await read(join(project, "AGENTS.md"))).toEqual({
      data: Buffer.from("# rules"),
      truncated: false,
    });
    await expect(read(join(linked, "AGENTS.md"))).rejects.toThrow();
  },
);

it("an agent operation can neither read nor write the device services' profile, code and installs", async () => {
  // the machine-wide install cache (plugins#311) sits outside the device directory
  const f = await fixture({
    serviceRoots: (dir) => [
      join(dir, "svc"),
      join(dir, "svc-files"),
      join(dir, "svc-install"),
      join(dir, "home-cache", ".install-cache"),
    ],
  });
  const svc = join(f.dir, "svc");
  const code = join(f.dir, "svc-files");
  const install = join(f.dir, "svc-install");
  const cache = join(f.dir, "home-cache", ".install-cache");
  // machine reach: everything off the deny list is readable, and both directories are write
  // roots here (the owner ceiling allows them), so only the grant's denies keep them out
  const scope = {
    ...f.scope,
    operationId: "svc-op",
    filesystem: {
      kind: "scoped" as const,
      projectRoot: f.dir,
      writeRoots: [svc, code, install, cache],
    },
  };
  const op = await f.backend
    .forExecution({ operationId: "svc-op", orgNetwork: { kind: "open-public", hosts: [] } })
    .operation({ id: DEVICE_ID }, scope, signal);
  await expect(
    op.readFile(join(svc, "browser", "profile", "Cookies"), { maxBytes: 10, signal }),
  ).rejects.toThrow(/outside this operation scope/);
  await expect(
    op.writeFile(join(code, "browser", "main.js"), Buffer.from("evil"), signal),
  ).rejects.toThrow(/outside this operation scope/);
  await expect(
    op.writeFile(join(install, "browser.browser", "chrome"), Buffer.from("evil"), signal),
  ).rejects.toThrow(/outside this operation scope/);
  await expect(
    op.readFile(join(cache, "scope", "browser.browser", "manifests", "k"), {
      maxBytes: 10,
      signal,
    }),
  ).rejects.toThrow(/outside this operation scope/);
  await expect(
    op.writeFile(join(cache, "scope", "browser.browser", "x"), Buffer.from("evil"), signal),
  ).rejects.toThrow(/outside this operation scope/);
  // a sandboxed exec's grant denies both (the worker turns each into read and write denies)
  await op.exec({ command: "true", timeoutMs: 1000, maxOutputBytes: 1000, signal });
  const request = f.launched.at(-1) as import("../src/exec/operation-worker.js").MacWorkerRequest;
  expect(request.grant.deniedReadRoots).toEqual(
    expect.arrayContaining([svc, code, install, cache]),
  );
});

it("intersects the generation-bound reach with owner paths before native or escalated work", async () => {
  const f = await fixture();
  const handle = { id: DEVICE_ID };
  const projectReach = { ceiling: "paths" as const, instanceGeneration: "1" };
  const scope = { ...f.scope, projectReach };
  const op = await f.backend.operation(handle, scope, signal);
  await expect(op.stat(scope.filesystem.projectRoot, signal)).rejects.toThrow(/reach/);
  f.setCeiling({ projectPaths: [scope.filesystem.projectRoot] });
  await op.stat(scope.filesystem.projectRoot, signal);
  expect(f.launched[0]).toMatchObject({ grant: { full: false } });
  const outside = await f.backend.operation(
    handle,
    {
      ...scope,
      operationId: "outside",
      filesystem: { kind: "device" },
      network: { kind: "environment" },
    },
    signal,
  );
  await expect(outside.stat(f.roots.tmp, signal)).rejects.toThrow(/reach/);
  await expect(
    f.backend.operation(
      handle,
      {
        ...scope,
        projectReach: { ...projectReach, instanceGeneration: "2" },
      },
      signal,
    ),
  ).rejects.toThrow(/generation/);
  expect(f.launched).toHaveLength(1);
});

it("keeps narrowed background work inside runtime roots and refuses external writes", async () => {
  const f = await fixture();
  const h = { id: DEVICE_ID };
  const scope = {
    ...f.scope,
    projectReach: { ceiling: "workspace" as const, instanceGeneration: "1" },
    filesystem: { ...f.scope.filesystem, projectRoot: f.roots.workspace },
  };
  const op = await f.backend.operation(
    h,
    {
      ...scope,
      filesystem: { ...scope.filesystem, writeRoots: [f.scope.filesystem.projectRoot] },
    },
    signal,
  );
  await expect(
    op.writeFile(f.scope.filesystem.projectRoot, Buffer.from("marker"), signal),
  ).rejects.toThrow(/reach/);
  expect(f.launched).toHaveLength(0);
  const background = f.backend.forExecution({
    operationId: scope.operationId,
    orgNetwork: { kind: "open-public", hosts: [] },
  }).background;
  f.hold();
  const ref = await background.start(h, scope, {
    command: "true",
    timeoutMs: 1000,
    maxOutputBytes: 1000,
    taskId: "task",
    outputPath: join(f.roots.tmp, "log"),
    retainUntilMs: Date.now() + 60000,
    signal,
  });
  try {
    expect(f.launched[0]).toMatchObject({
      grant: {
        full: false,
        readRoots: expect.arrayContaining([f.roots.workspace, f.roots.tmp, f.roots.skills]),
      },
    });
    const [request] = f.launched as import("../src/exec/operation-worker.js").MacWorkerRequest[];
    expect(request?.grant.readRoots).not.toContain("/");
    f.setCeiling({
      revision: "two",
      projectReach: "paths",
      projectPaths: [f.scope.filesystem.projectRoot],
    });
    await f.backend.reconcileOwnerCeiling(signal);
    expect(f.cancellations).toEqual([]);
  } finally {
    await background.stop(h, ref, { graceMs: 0, signal });
  }
});

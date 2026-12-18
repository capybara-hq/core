import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { createDb, kernelDb, readExtensionPackage } from "@capybara-hq/kernel";
import { SDK_VERSION, type ToolResult } from "@capybara-hq/plugin-sdk";
import { type Runner, requestReplica, startReplica } from "../dual-replica.js";
import { createLocalAccount } from "../kernel-helpers.js";
import {
  assertArchivePaths,
  type ExecutionTier,
  type IsolatedTestKernelInput,
  isolatedPostgresOf,
  prepareIsolatedKernel,
  type RequiredStoreArchive,
  refusedStart,
  startedDespiteRefusal,
} from "./kernel.js";
import type { IsolatedReplicaStart, ObjectCommand, ToolInvocation } from "./replica-ops.js";

/** Options of {@link startIsolatedDualReplica}: those of `startIsolatedTestKernel`, plus roles. */
export interface IsolatedDualReplicaInput extends IsolatedTestKernelInput {
  /** Replace the generated isolated store with a pinned offline workspace archive. */
  requiredStoreArchive?: RequiredStoreArchive;
  /** Route the second replica to a separate listener to measure backend probes independently. */
  secondReplicaNet?: IsolatedTestKernelInput["net"];
  /** Kernel roles per replica; default `api` and `worker` on both. */
  roles?: [string[], string[]];
}

function snapshotRequiredStore(archive: RequiredStoreArchive, input: IsolatedTestKernelInput) {
  const { storage } = input;
  if (!storage || storage === true || storage.isolated !== true || !storage.s3) {
    throw new Error("A supplied required store needs isolated bootstrap storage with s3");
  }
  const { file, name, packageName, version, integrity } = archive;
  if (
    ![name, packageName, version].every((value) => typeof value === "string" && value.length > 0)
  ) {
    throw new Error("Expected required store name, packageName and version");
  }
  if (typeof file !== "string" || !isAbsolute(file) || !file.endsWith(".tgz")) {
    throw new Error("Expected an absolute .tgz path for the required store");
  }
  // The last base64 character of a 64-byte digest has only two significant bits.
  if (typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(integrity)) {
    throw new Error("Expected canonical SHA-512 integrity for the required store");
  }
  if (name === "fake-object-store" || name === "isolation-object-store") {
    throw new Error(`Reserved required store name: ${name}`);
  }
  for (const key of ["db", "redis"]) {
    if (Object.hasOwn(input.config ?? {}, key)) {
      throw new Error(`Supplied required storage does not accept config.${key}`);
    }
  }
  if (Object.hasOwn(input.admission ?? {}, name)) {
    throw new Error(`Conflicting admission for ${name}`);
  }
  if (Object.hasOwn(input.config?.extensionConfig ?? {}, name)) {
    throw new Error(`Conflicting extensionConfig for ${name}`);
  }
  return {
    mode: "supplied" as const,
    file,
    name,
    packageName,
    version,
    integrity,
    s3: { ...storage.s3 },
  };
}

/** One isolated replica: a kernel in its own child process ({@link startIsolatedDualReplica}). */
export interface IsolatedReplica {
  index: number;
  roles: string[];
  /** Its HTTP port on 127.0.0.1. */
  port: number;
  pid: number;
  /** `fetch` to this replica (`path` starts with `/`). */
  request(path: string, init?: RequestInit): Promise<Response>;
  /** Where `plugin` runs in this replica now (`executionTierOf` in the child). */
  executionTier(plugin: string): Promise<ExecutionTier>;
  /** `expectIsolated` in the child: rejects unless `plugin` runs isolated there. */
  expectIsolated(plugin: string): Promise<void>;
  /**
   * Refreshes this replica's isolated grant state for `orgId` now (the fence a revocation hint
   * triggers; isolation-load's `fenceGrant`). Works after `dropHints` too: that drops hints
   * arriving from other replicas, not this explicit fence.
   */
  fenceGrant(orgId: string): Promise<void>;
  /**
   * Drops this replica's revocation hints and periodic revalidation (isolation-load's
   * `dropHints`): only the grant epoch can then make it stop serving a revoked revision.
   */
  dropHints(): Promise<void>;
  /**
   * The hint calls this replica swallowed since `dropHints`, by host method name (e.g.
   * `fenceRevocation` for a sibling's grant revocation hint): evidence that a revision it stopped
   * serving was stopped by the grant epoch, not by a hint.
   */
  droppedHints(): Promise<string[]>;
  /**
   * Revokes the live grant of `plugin`'s revision (or only `keys` of it) through this replica's
   * admin route (`POST /api/v1/admin/extension-permissions/:name/revoke`) as the harness's super
   * admin (created on the first call); resolves with the route's answer.
   */
  revokeGrant(plugin: string, opts?: { keys?: string[]; reason?: string }): Promise<unknown>;
  /** Supplied stores accept only installed, write and read. Other controls need the generated fixture. */
  storage(
    action: "installed" | "uri" | "write" | "read" | "throttle" | "crash" | "reload" | "recover",
  ): Promise<unknown>;
  /**
   * Runs one call on this replica's kernel object storage (`StorageService`, which adds the key
   * prefix of `command.scope`) through the elected store; generated store only. Rejects with the
   * call's error message.
   */
  objects(command: ObjectCommand): Promise<unknown>;
  /**
   * Signs in on this replica as `owner` (a local account with the test password the test created),
   * creates an org through the kernel's route and switches `plugins` on in it; resolves with its id.
   */
  createOrg(owner: string, plugins: string[]): Promise<string>;
  /**
   * Calls a tool of an isolated plugin on this replica, as the runtime would for `call.orgId`
   * (under the org's scope, through the plugin's isolated lane); rejects unless the plugin runs
   * isolated here, or with the call's error message.
   */
  callTool(call: ToolInvocation): Promise<ToolResult>;
  /** SIGKILLs the replica and waits for it to exit. */
  kill(): Promise<void>;
}

/** Two isolated replicas on one database, Redis and isolation stack. */
export interface IsolatedDualReplica {
  replicas: [IsolatedReplica, IsolatedReplica];
  /** The archives' plugin names, in order. */
  plugins: readonly string[];
  /** Each archive's revision, by plugin name. */
  revisions: Readonly<Record<string, { version: string; sha512: string }>>;
  /** The shared database: its admin URL (seeding and inspecting). */
  db: { adminUrl: string };
  redisUrl: string;
  /**
   * The login of the super admin `revokeGrant` signs in as. The harness creates it on the first
   * `revokeGrant`, with a random password it keeps to itself (never returned, exported or logged):
   * a fixed one would be a super admin login on any replica a config widens past loopback.
   */
  admin: { login: string };
  /** Stops both replicas, drops the database and stops what the harness started; idempotent. */
  stop(): Promise<void>;
}

const ADMIN_LOGIN = "isolation-admin";
const STOP_TIMEOUT_MS = 15_000;

/** The revision (version and hex sha512) of a packed archive. */
async function revisionOf(
  file: string,
): Promise<{ name: string; version: string; sha512: string }> {
  const bytes = new Uint8Array(await readFile(file));
  const pkg = await readExtensionPackage(bytes, {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  return {
    name: pkg.section.name,
    version: pkg.section.version,
    sha512: createHash("sha512").update(bytes).digest("hex"),
  };
}

/** A signed-in super admin's cookies on a replica (password login, as a browser would). */
async function adminCookies(port: number, login: string, password: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-capybara-csrf": "1" },
    body: JSON.stringify({ login, password }),
  });
  if (res.status !== 200) {
    throw new Error(`super admin login answered HTTP ${res.status}: ${await res.text()}`);
  }
  await res.body?.cancel();
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/**
 * Polls `replica` until it serves no instance of `plugin` (its tier reads `not_loaded`), and
 * resolves with how long that took (from `since`, default the call); rejects naming the last tier
 * when `withinMs` passes first.
 */
export async function expectStopsServing(
  replica: Pick<IsolatedReplica, "executionTier"> & { index?: number },
  plugin: string,
  opts: {
    withinMs: number;
    pollMs?: number;
    /** When to measure from (a `performance.now()` value, e.g. before the revocation request). */
    since?: number;
  },
): Promise<number> {
  const started = opts.since ?? performance.now();
  let tier: ExecutionTier | undefined;
  for (;;) {
    tier = await replica.executionTier(plugin);
    const elapsed = performance.now() - started;
    if (tier === "not_loaded") return elapsed;
    if (elapsed > opts.withinMs) {
      throw new Error(
        `expected replica ${replica.index ?? "?"} to stop serving ${plugin} within ${opts.withinMs} ms, but it still runs it (${tier})`,
      );
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 50));
  }
}

/**
 * Starts two kernel replicas, each in its own child process, that run the given plugin archives on
 * the real isolated tier, sharing one database, one Redis and the isolation stack. Like
 * `startIsolatedTestKernel`: no fixture trust, no auto-approval (the harness records only the
 * isolated grants, before the start), no insecure loopback, a split-role RLS-enforced database,
 * and the isolation test seams from `admission` and `net`. Each child rebuilds the seams from
 * their JSON description sent in its start IPC message (never config, environment or argv) and
 * asserts `expectIsolated` for every archive before it reports ready; a start that fails on either
 * replica stops both and throws. `revokeGrant` signs in as a super admin (`admin.login`) the harness
 * creates on its first call, with a random password only the harness holds.
 */
export async function startIsolatedDualReplica(
  options: IsolatedDualReplicaInput,
): Promise<IsolatedDualReplica> {
  const { requiredStoreArchive, ...input } = options;
  if (requiredStoreArchive !== undefined) {
    // Check and use the same paths and nested maps even if the caller changes them after entry.
    input.extensions = [...input.extensions];
    if (input.admission) input.admission = structuredClone(input.admission);
    if (input.config) input.config = structuredClone(input.config);
  }
  assertArchivePaths(input.extensions);
  if (input.storage === true || (input.storage && !input.storage.isolated)) {
    throw new Error("dual replicas only support isolated bootstrap storage");
  }
  const supplied =
    requiredStoreArchive === undefined
      ? undefined
      : snapshotRequiredStore(requiredStoreArchive, input);
  const postgres = isolatedPostgresOf(input);
  const cleanups: (() => Promise<unknown>)[] = [];
  const runners: Runner[] = [];
  let stopped: Promise<void> | undefined;
  const stopRunner = async (r: Runner) => {
    if (r.child.exitCode !== null || r.child.signalCode !== null) return;
    if (r.child.connected) r.child.send({ type: "stop" });
    const timer = setTimeout(() => r.child.kill("SIGKILL"), STOP_TIMEOUT_MS);
    await r.exited;
    clearTimeout(timer);
  };
  const stop = () => {
    stopped ??= (async () => {
      await Promise.allSettled(runners.map(stopRunner));
      for (const fn of cleanups.reverse()) await fn().catch(() => {});
    })();
    return stopped;
  };
  try {
    const prepared = await prepareIsolatedKernel(input, postgres, cleanups, supplied);
    const revisions: Record<string, { version: string; sha512: string }> = {};
    if (prepared.installedRevision) {
      const { name, version, sha512 } = prepared.installedRevision;
      revisions[name] = { version, sha512 };
    }
    for (const file of prepared.config.extensions) {
      const { name, version, sha512 } = await revisionOf(file);
      revisions[name] = { version, sha512 };
    }
    // The super admin exists only once a test revokes, and its password only in this closure: a
    // fixed one would let anyone who reaches a replica's port sign in as super admin.
    let adminPassword: Promise<string> | undefined;
    const superAdmin = () => {
      adminPassword ??= (async () => {
        const password = randomBytes(24).toString("base64url");
        const raw = createDb(prepared.db.url, 2);
        try {
          await createLocalAccount(kernelDb(raw), ADMIN_LOGIN, "Isolation admin", {
            superAdmin: true,
            password,
          });
        } finally {
          await raw.destroy();
        }
        return password;
      })();
      return adminPassword;
    };
    const isolated = (net: IsolatedTestKernelInput["net"]): IsolatedReplicaStart => ({
      config: prepared.configInput,
      seams: {
        ...(prepared.seams?.admission !== undefined && { admission: prepared.seams.admission }),
        ...(net !== undefined && { net }),
      },
      plugins: prepared.plugins,
      ...(prepared.installedRevision?.mode === "supplied" && {
        requiredStore: { ...prepared.installedRevision, mode: "supplied" as const },
      }),
    });
    const roles = input.roles ?? [
      ["api", "worker"],
      ["api", "worker"],
    ];
    const resolveFrom = resolve(process.cwd());
    const started = await Promise.allSettled(
      roles.map((r, index) =>
        startReplica(
          {
            resolveFrom,
            roles: [...r],
            isolated: isolated(index === 1 ? (input.secondReplicaNet ?? input.net) : input.net),
            ...prepared.bootstrap,
          },
          index,
          false,
        ),
      ),
    );
    for (const s of started) if (s.status === "fulfilled") runners.push(s.value.runner);
    const failed = started.find((s) => s.status === "rejected");
    if (failed) throw refusedStart(prepared.refusal, (failed as PromiseRejectedResult).reason);
    if (prepared.refusal !== "") throw startedDespiteRefusal(prepared.refusal);
    const handle = (index: number): IsolatedReplica => {
      const s = started[index] as PromiseFulfilledResult<Awaited<ReturnType<typeof startReplica>>>;
      const { runner, port } = s.value;
      const ask = (op: string, ...args: unknown[]) => requestReplica(runner, op, args);
      let cookies: Promise<string> | undefined;
      return {
        index,
        roles: [...(roles[index] ?? [])],
        port,
        pid: runner.child.pid as number,
        request: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init),
        storage: (action) => ask("storage", action),
        objects: (command) => ask("objects", command),
        createOrg: async (owner, plugins) => (await ask("createOrg", owner, plugins)) as string,
        callTool: async (call) => (await ask("tool", call)) as ToolResult,
        executionTier: async (plugin) => (await ask("tier", plugin)) as ExecutionTier,
        expectIsolated: async (plugin) => {
          await ask("expectIsolated", plugin);
        },
        fenceGrant: async (orgId) => {
          await ask("fence", orgId);
        },
        dropHints: async () => {
          await ask("dropHints");
        },
        droppedHints: async () => (await ask("droppedHints")) as string[],
        async revokeGrant(plugin, opts = {}) {
          const revision = revisions[plugin];
          if (!revision) throw new Error(`${plugin} is not one of the harness's archives`);
          cookies ??= superAdmin().then((password) => adminCookies(port, ADMIN_LOGIN, password));
          const res = await fetch(
            `http://127.0.0.1:${port}/api/v1/admin/extension-permissions/${encodeURIComponent(plugin)}/revoke`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-capybara-csrf": "1",
                cookie: await cookies,
              },
              body: JSON.stringify({
                revision,
                ...(opts.keys !== undefined && { keys: opts.keys }),
                reason: opts.reason ?? "isolated harness revocation",
              }),
            },
          );
          const body = await res.text();
          if (res.status !== 200) {
            throw new Error(`revoking ${plugin} answered HTTP ${res.status}: ${body}`);
          }
          return JSON.parse(body) as unknown;
        },
        async kill() {
          if (runner.child.exitCode === null && runner.child.signalCode === null) {
            runner.child.kill("SIGKILL");
          }
          await runner.exited;
        },
      };
    };
    return {
      replicas: [handle(0), handle(1)],
      plugins: prepared.plugins,
      revisions,
      db: { adminUrl: prepared.adminUrl },
      redisUrl: prepared.redisUrl,
      admin: { login: ADMIN_LOGIN },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

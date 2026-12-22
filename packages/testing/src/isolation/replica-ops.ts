import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import {
  asPlatform,
  ExtensionHost,
  type KernelAppOptions,
  kernelAppHttp,
  StorageService,
  withOrgScope,
} from "@capybara-hq/kernel";
import {
  type BootstrapManifest,
  type ObjectStore,
  type PresignGetOptions,
  parseBootstrapManifest,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { createOrg, enableOrgExtension, type KernelApp, login } from "../kernel-helpers.js";
import { executionTierOf, expectIsolated, type IsolationSeamsInput } from "./kernel.js";

/**
 * What the isolated dual-replica harness sends a replica child in its `start` IPC message (tests
 * only, never config, environment or argv): the raw config the harness built for the shared
 * database ({@link isolatedKernelConfigInput}), the seams as their JSON description (the child
 * rebuilds the `KERNEL_ISOLATION_TEST_SEAMS` option from it with `isolationTestSeams`) and the
 * archives' plugin names.
 */
export interface IsolatedReplicaStart {
  config: Record<string, unknown>;
  seams: IsolationSeamsInput;
  plugins: string[];
  requiredStore?: RequiredStoreBinding;
}

type RequiredStoreBinding = Readonly<{
  mode: "supplied";
  name: string;
  version: string;
  sha256: string;
  sha512: string;
}>;

const generatedStore = "isolation-object-store";
type ReplicaConfigInput = Pick<IsolatedReplicaStart, "config"> & Partial<IsolatedReplicaStart>;

/** Classify the manifest first so dropping a binding cannot downgrade a supplied install. */
function validateRequiredStore(
  iso: ReplicaConfigInput,
  manifest?: BootstrapManifest,
  bootstrap?: KernelAppOptions["bootstrap"],
) {
  const parsed = manifest === undefined ? undefined : parseBootstrapManifest(manifest);
  if (parsed && "errors" in parsed) throw new Error("Invalid required store manifest");
  const required = parsed?.plugins.filter((entry) => entry.required) ?? [];
  const binding = iso.requiredStore;
  // The kernel would merge this file after preflight, changing the reviewed set of pins.
  if (bootstrap?.extraManifest !== undefined) {
    throw new Error("Required store startup cannot merge an extraManifest");
  }
  if (!required.length && binding === undefined) return;
  const [entry] = required;
  if (!entry || required.length !== 1 || entry.source !== "workspace") {
    throw new Error("Expected one required store workspace entry");
  }
  const { name } = entry;
  const flags = iso.seams?.admission?.[name];
  if (
    !Array.isArray(iso.plugins) ||
    iso.plugins.filter((plugin) => plugin === name).length !== 1 ||
    flags?.objectStoreFixture !== true ||
    Object.keys(flags).length !== 1
  ) {
    throw new Error("Required store plugin or admission mismatch");
  }
  if (name === generatedStore && binding === undefined) return;
  if (typeof bootstrap?.dir !== "string" || !isAbsolute(bootstrap.dir)) {
    throw new Error(
      "Supplied required store needs a bootstrap step with an absolute offline directory",
    );
  }
  if (
    Object.entries(iso.seams?.admission ?? {}).some(
      ([plugin, admission]) => plugin !== name && admission.objectStoreFixture,
    )
  )
    throw new Error("Ambiguous required store admission");
  if (
    name === generatedStore ||
    name === "fake-object-store" ||
    binding?.mode !== "supplied" ||
    binding.name !== name ||
    binding.version !== entry.version ||
    typeof binding.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(binding.sha256) ||
    typeof binding.sha512 !== "string" ||
    !/^[a-f0-9]{128}$/.test(binding.sha512) ||
    entry.integrity !== `sha512-${Buffer.from(binding.sha512, "hex").toString("base64")}`
  ) {
    throw new Error("Required store binding does not match its manifest");
  }
}

/**
 * Which prefixed view of the kernel's `StorageService` an {@link ObjectCommand} uses: the kernel's
 * `kernel/ORG_ID/`, a plugin's `ctx.storage` (`plugins/PLUGIN/ORG_ID/`) or `deployment/`. The kernel
 * adds the prefix; keys in commands and results are relative to it.
 */
export type ObjectScope =
  | { kind: "kernel"; orgId: string }
  | { kind: "plugin"; plugin: string; orgId: string }
  | { kind: "deployment" };

/**
 * One call on the replica's kernel object storage (`objects`). Bodies are JSON-safe: `text`
 * (UTF-8) or `pattern` (that many deterministic bytes). `holdPut` starts a write whose body sends
 * one chunk and waits for cancellation or `finishPut`; `holdGet` reads the first chunk of a download and keeps reading
 * in the background. Either resolves once its call is in flight; `hold` reports how it ended.
 */
export type ObjectCommand =
  | {
      op: "put";
      scope: ObjectScope;
      key: string;
      contentType: string;
      text?: string;
      pattern?: number;
    }
  | { op: "get"; scope: ObjectScope; key: string; range?: { start: number; end?: number } }
  | { op: "head" | "delete"; scope: ObjectScope; key: string }
  | { op: "list"; scope: ObjectScope; prefix: string; limit?: number; cursor?: string }
  | { op: "presignGet"; scope: ObjectScope; key: string; options: PresignGetOptions }
  | {
      op: "presignPut";
      scope: ObjectScope;
      key: string;
      options: { contentType: string; maxSize: number; ttlSeconds: number };
    }
  | { op: "holdPut"; scope: ObjectScope; key: string; contentType: string; hold: string }
  | { op: "holdGet"; scope: ObjectScope; key: string; hold: string }
  | { op: "finishPut"; hold: string }
  | { op: "hold"; hold: string };

/** How a held call ({@link ObjectCommand} `holdPut` / `holdGet`) stands. */
export type HeldCall =
  | { state: "pending" }
  | { state: "completed"; value: unknown }
  | { state: "failed"; error: string };

/**
 * One call of a plugin tool on a replica ({@link IsolatedReplica.callTool}): the handler the host
 * registered for the plugin's isolated instance, run under `orgId`'s scope with a tool context
 * for that org, `accountId` and `conversationId`, as the runtime would call it.
 */
export interface ToolInvocation {
  plugin: string;
  tool: string;
  input: unknown;
  orgId: string;
  accountId: string;
  conversationId: string;
}

/** The bytes of a `pattern` body: deterministic, so two replicas can compare digests. */
function patternBytes(size: number): Uint8Array {
  if (!Number.isSafeInteger(size) || size < 0 || size > 16 * 1024 * 1024) {
    throw new Error("pattern must be a size of at most 16 MiB");
  }
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
  return bytes;
}

const READ_TEXT_LIMIT = 64 * 1024;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The scoped `ObjectStore` the kernel gives `scope` (a plugin's `ctx.storage` bound to its org). */
function scopedObjects(storage: StorageService, scope: ObjectScope): ObjectStore {
  if (scope.kind === "kernel") return storage.kernel(scope.orgId);
  if (scope.kind === "deployment") return storage.deployment();
  if (scope.kind !== "plugin") throw new Error("Unknown object scope");
  const plugin = storage.forPlugin(scope.plugin);
  const org = scope.orgId;
  return {
    put: (key, body, opts) => plugin.put(org, key, body, opts),
    get: (key, opts) => plugin.get(org, key, opts),
    head: (key) => plugin.head(org, key),
    delete: (key) => plugin.delete(org, key),
    deletePrefix: (prefix) => plugin.deletePrefix(org, prefix),
    list: (prefix, opts) => plugin.list(org, prefix, opts),
    presignGet: (key, opts) => plugin.presignGet(org, key, opts),
    presignPut: (key, opts) => plugin.presignPut(org, key, opts),
  };
}

type ObservePut = (hold: string, event: "cancel" | "reject", at: number) => void;

/**
 * Runs {@link ObjectCommand}s on the kernel's `StorageService`, keeping the held calls of this
 * replica (test state in the replica child, never in the kernel).
 */
function objectCommands(storage: StorageService, observe?: ObservePut) {
  const finishes = new Map<string, () => void>();
  const holds = new Map<string, HeldCall>();
  const track = (hold: string, work: Promise<unknown>, write = false) => {
    if (holds.has(hold)) throw new Error(`hold ${hold} already exists`);
    holds.set(hold, { state: "pending" });
    void work.then(
      (value) => holds.set(hold, { state: "completed", value: value ?? null }),
      (error: unknown) => {
        if (write) observe?.(hold, "reject", performance.now());
        finishes.delete(hold);
        holds.set(hold, { state: "failed", error: message(error) });
      },
    );
  };
  return async (command: ObjectCommand): Promise<unknown> => {
    if (command.op === "finishPut") {
      const finish = finishes.get(command.hold);
      if (!finish) throw new Error("No live held write");
      finishes.delete(command.hold);
      finish();
      return true;
    }
    if (command.op === "hold") {
      const held = holds.get(command.hold);
      if (!held) throw new Error(`no hold ${command.hold}`);
      return { ...held };
    }
    const store = scopedObjects(storage, command.scope);
    switch (command.op) {
      case "put": {
        const bytes =
          command.text !== undefined
            ? new TextEncoder().encode(command.text)
            : patternBytes(command.pattern ?? -1);
        const head = await store.put(command.key, bytes, { contentType: command.contentType });
        return { head, sha256: createHash("sha256").update(bytes).digest("hex") };
      }
      case "get": {
        const item = await store.get(command.key, command.range && { range: command.range });
        if (!item) return null;
        const bytes = new Uint8Array(await new Response(item.body).arrayBuffer());
        return {
          head: item.head,
          length: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          ...(bytes.length <= READ_TEXT_LIMIT && { text: new TextDecoder().decode(bytes) }),
        };
      }
      case "head":
        return store.head(command.key);
      case "delete":
        await store.delete(command.key);
        return true;
      case "list":
        return store.list(command.prefix, {
          ...(command.limit !== undefined && { limit: command.limit }),
          ...(command.cursor !== undefined && { cursor: command.cursor }),
        });
      case "presignGet":
        return store.presignGet(command.key, command.options);
      case "presignPut":
        return store.presignPut(command.key, command.options);
      case "holdPut": {
        let pulls = 0;
        let inFlight!: () => void;
        const reached = new Promise<void>((resolve) => {
          inFlight = resolve;
        });
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        // The second pull holds the write open until the caller finishes or the host cancels.
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              if (pulls === 1) {
                controller.enqueue(patternBytes(16 * 1024));
                return;
              }
              finishes.set(command.hold, () => {
                controller.close();
                release();
              });
              inFlight();
              return released;
            },
            cancel() {
              observe?.(command.hold, "cancel", performance.now());
              finishes.delete(command.hold);
              release();
            },
          },
          { highWaterMark: 0 },
        );
        const work = store.put(command.key, body, { contentType: command.contentType });
        track(command.hold, work, true);
        await Promise.race([reached, work]);
        return { pulls };
      }
      case "holdGet": {
        const item = await store.get(command.key);
        if (!item) throw new Error(`no object at ${command.key}`);
        const reader = item.body.getReader();
        const first = await reader.read();
        if (first.done) throw new Error(`empty object at ${command.key}`);
        let length = first.value.length;
        track(
          command.hold,
          (async () => {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) return { length };
              length += chunk.value.length;
            }
          })(),
        );
        return { head: item.head, first: first.value.length };
      }
      default:
        throw new Error("Unknown object command");
    }
  };
}

/** The operations a test asks of an isolated replica child over IPC. */
export type ReplicaOp =
  | "storage"
  | "objects"
  | "createOrg"
  | "tool"
  | "tier"
  | "expectIsolated"
  | "fence"
  | "dropHints"
  | "droppedHints";

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The raw config of isolated replica `replicaId`: the harness's, with its replica id, roles, an
 * ephemeral port and a package cache of its own. Refuses a config that would auto-approve or lift
 * the loopback refusal, whoever built it.
 */
export function isolatedReplicaConfig(
  iso: ReplicaConfigInput,
  replicaId: string,
  roles: readonly string[],
  manifest?: BootstrapManifest,
  bootstrap?: KernelAppOptions["bootstrap"],
): Record<string, unknown> {
  validateRequiredStore(iso, manifest, bootstrap);
  const { config } = iso;
  const permissions = isPlainObject(config.extensionPermissions) ? config.extensionPermissions : {};
  const net = isPlainObject(config.net) ? config.net : {};
  const host = isPlainObject(config.extensionHost) ? config.extensionHost : {};
  if (permissions.autoApprove !== false || net.allowInsecureLoopback !== false) {
    throw new Error(
      "an isolated replica needs extensionPermissions.autoApprove and net.allowInsecureLoopback off",
    );
  }
  if (!isPlainObject(host.isolation) || typeof host.dir !== "string") {
    throw new Error("an isolated replica needs extensionHost.isolation and extensionHost.dir");
  }
  const http = isPlainObject(config.http) ? config.http : {};
  return {
    ...config,
    http: { ...http, port: 0, replicaId },
    roles: [...roles],
    extensionHost: { ...host, dir: join(host.dir, `replica-${replicaId}`) },
  };
}

/** The manifest pins SHA-512. The local install independently exposes SHA-256. */
function storeOwner(host: ExtensionHost, binding: RequiredStoreBinding) {
  const current = host.current(binding.name);
  if (
    !current ||
    current.name !== binding.name ||
    current.source !== "install" ||
    current.version !== binding.version ||
    current.sha256 !== binding.sha256 ||
    !current.isolated ||
    current.storageReady?.() !== true
  ) {
    throw new Error(`Required store ${binding.name} has no matching ready isolated install`);
  }
  host.assertStorageReady();
  const store = host.get<ObjectStore>("object-store@1", binding.name);
  if (
    !store ||
    current.provided.get("object-store@1") !== store ||
    host.get<ObjectStore>("object-store@1") !== store
  ) {
    throw new Error(`Required store ${binding.name} is not elected`);
  }
  return { current, store };
}

/**
 * The operations of one isolated replica on its own kernel (`app`): its tier and isolation
 * assertion, and the fence and hint seams isolation-load's replicas use (plan 1.1a: the grant
 * epoch must act alone once the hints are gone).
 */
export function replicaOps(app: KernelApp, binding?: RequiredStoreBinding, observe?: ObservePut) {
  const host = app.get(ExtensionHost);
  if (binding) storeOwner(host, binding);
  let objects: ReturnType<typeof objectCommands> | undefined;
  // the fence is a test's explicit action, so it keeps working after dropHints replaces the
  // host's hint handlers (which include this method)
  const refreshOrgIntent = host.refreshIsolatedOrgIntent.bind(host);
  /** The hint calls this replica swallowed since `dropHints`, by method name. */
  const dropped: string[] = [];
  const stringArg = (args: unknown[], name: string): string => {
    const [value] = args;
    if (typeof value !== "string" || value === "") throw new Error(`${name} must be a string`);
    return value;
  };
  const ops = {
    tier: (plugin: string) => executionTierOf({ app }, plugin),
    expectIsolated: (plugin: string) => expectIsolated({ app }, plugin),
    /**
     * Refreshes this replica's isolated org intent now (what a sibling's hint would do), also
     * after `dropHints`: that drops what arrives from elsewhere, not a test's own fence.
     */
    fence: (orgId: string) => refreshOrgIntent(orgId),
    /**
     * Drops this replica's revocation hints and periodic revalidation, so only the grant epoch can
     * make it stop serving a revoked revision: a sibling's grant revocation hint
     * (`fenceRevocation`, from `kernel.extensions.grant-revoked`), the org and catalog hints and
     * the reconcile revalidation. Each swallowed call is recorded ({@link ops.droppedHints}). The
     * grant epoch's own path (`RevisionLeases.epochChanged`) does not go through these methods.
     */
    dropHints() {
      const swallow =
        (name: string, value?: unknown) =>
        (..._: unknown[]) => {
          dropped.push(name);
          return value;
        };
      Object.assign(host, {
        fenceRevocation: swallow("fenceRevocation", Promise.resolve()),
        revokeIsolatedInvocations: swallow("revokeIsolatedInvocations"),
        refreshIsolatedOrgIntent: swallow("refreshIsolatedOrgIntent", Promise.resolve()),
        revalidateIsolatedInvocations: swallow("revalidateIsolatedInvocations", Promise.resolve()),
      });
    },
    /** The hint calls swallowed since `dropHints`, in order (a copy). */
    droppedHints: (): string[] => [...dropped],
  };
  return {
    ...ops,
    async run(op: ReplicaOp, args: unknown[]): Promise<unknown> {
      switch (op) {
        case "storage": {
          const action = Array.isArray(args) ? args[0] : undefined;
          if (
            binding &&
            (!Array.isArray(args) ||
              args.length !== 1 ||
              (action !== "installed" && action !== "write" && action !== "read"))
          ) {
            throw new Error("Expected exactly one supplied store action: installed, write or read");
          }
          return asPlatform("exercise the isolated storage fixture", async () => {
            const name = binding?.name ?? generatedStore;
            await expectIsolated({ app }, name);
            const owner = binding && storeOwner(host, binding);
            const store = owner?.store ?? host.get<ObjectStore>("object-store@1", name);
            const key = "deployment/shared";
            const checked = <T>(result: T): T => {
              if (binding) {
                const after = storeOwner(host, binding);
                if (after.current !== owner?.current || after.store !== store) {
                  throw new Error(`Required store ${name} changed during dispatch`);
                }
              }
              return result;
            };
            switch (action) {
              case "installed": {
                const current = host.current(name);
                host.assertStorageReady();
                return checked({
                  source: current?.source,
                  sha256: current?.sha256,
                  ready: current?.storageReady?.(),
                  elected: host.get<ObjectStore>("object-store@1") === store,
                  order: host
                    .instances()
                    .map((i) => i.name)
                    .filter((n) => n === name || n === "fake-storage-user"),
                });
              }
              case "write":
                return checked(
                  await store.put(key, new TextEncoder().encode("shared storage"), {
                    contentType: "text/plain",
                  }),
                ).size;
              case "uri":
                return store.uri?.(key);
              case "read": {
                const item = await store.get(key, { range: { start: 7, end: 13 } });
                return checked(item && (await new Response(item.body).text()));
              }
              case "throttle":
                return store.head("deployment/throttle");
              case "crash":
                return store.head("deployment/crash");
              case "reload": {
                const before = host.current(name);
                const after = await host.reload(name);
                return (
                  before !== after &&
                  host.current(name) === after &&
                  after.storageReady?.() === true
                );
              }
              case "recover":
                await host.converge(true);
                return host.current(name)?.storageReady?.() === true;
              default:
                throw new Error("Unknown storage fixture action");
            }
          });
        }
        case "objects": {
          // Supplied stores accept only their three fixed actions (see the storage op).
          if (binding) throw new Error("Object commands need the generated store");
          const [command] = Array.isArray(args) ? args : [];
          if (!isPlainObject(command) || typeof command.op !== "string") {
            throw new Error("Expected one object command");
          }
          objects ??= objectCommands(app.get(StorageService), observe);
          const run = objects;
          return asPlatform("exercise the kernel object storage on an isolated replica", () =>
            run(command as ObjectCommand),
          );
        }
        case "createOrg": {
          const [owner, plugins] = Array.isArray(args) ? args : [];
          if (
            typeof owner !== "string" ||
            !Array.isArray(plugins) ||
            !plugins.every((p): p is string => typeof p === "string")
          ) {
            throw new Error("Expected an owner login and the plugins to enable");
          }
          // through the kernel's own routes, as the owner (a local account with the test password)
          const req = await login({ http: kernelAppHttp(app) }, owner);
          // the slug comes from the name and is unique across the deployment
          const orgId = await createOrg(req, `Isolated replica ${randomUUID().slice(0, 8)}`);
          for (const plugin of plugins) await enableOrgExtension(req, orgId, plugin);
          return orgId;
        }
        case "tool": {
          const [call] = Array.isArray(args) ? args : [];
          if (!isPlainObject(call)) throw new Error("Expected one tool invocation");
          const { plugin, tool, input, orgId, accountId, conversationId } = call as Record<
            keyof ToolInvocation,
            unknown
          >;
          for (const [name, value] of Object.entries({
            plugin,
            tool,
            orgId,
            accountId,
            conversationId,
          })) {
            if (typeof value !== "string" || value === "") {
              throw new Error(`${name} must be a string`);
            }
          }
          const found = host.tools().find((t) => t.plugin === plugin && t.spec.name === tool);
          if (!found) throw new Error(`${String(plugin)} has no tool ${String(tool)}`);
          // the point of this op is the isolation boundary: an in-process tool proves nothing
          if (found.isolated !== true) throw new Error(`${String(plugin)} does not run isolated`);
          const callId = randomUUID();
          const meta: ToolCallContext = {
            orgId: orgId as string,
            accountId: accountId as string,
            agentId: randomUUID(),
            conversationId: conversationId as string,
            rootConversationId: conversationId as string,
            callId,
            idempotencyKey: createHash("sha256").update(callId).digest("hex"),
            signal: new AbortController().signal,
            config: undefined,
            role: "owner",
          };
          return withOrgScope(orgId as string, () => found.handler(input, meta));
        }
        case "tier":
          return ops.tier(stringArg(args, "plugin"));
        case "expectIsolated":
          return ops.expectIsolated(stringArg(args, "plugin"));
        case "fence":
          return ops.fence(stringArg(args, "orgId"));
        case "dropHints":
          return ops.dropHints();
        case "droppedHints":
          return ops.droppedHints();
        default:
          throw new Error(`unknown isolated replica operation ${String(op)}`);
      }
    },
  };
}

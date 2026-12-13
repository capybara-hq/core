import { join } from "node:path";
import { asPlatform, ExtensionHost } from "@capybara-hq/kernel";
import type { ObjectStore } from "@capybara-hq/plugin-sdk";
import type { KernelApp } from "../kernel-helpers.js";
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
}

/** The operations a test asks of an isolated replica child over IPC. */
export type ReplicaOp =
  | "storage"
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
  iso: Pick<IsolatedReplicaStart, "config">,
  replicaId: string,
  roles: readonly string[],
): Record<string, unknown> {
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

/**
 * The operations of one isolated replica on its own kernel (`app`): its tier and isolation
 * assertion, and the fence and hint seams isolation-load's replicas use (plan 1.1a: the grant
 * epoch must act alone once the hints are gone).
 */
export function replicaOps(app: KernelApp) {
  const host = app.get(ExtensionHost);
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
        case "storage":
          return asPlatform("exercise the isolated storage fixture", async () => {
            const name = "isolation-object-store";
            await expectIsolated({ app }, name);
            const store = host.get<ObjectStore>("object-store@1", name);
            const key = "deployment/shared";
            switch (args[0]) {
              case "installed": {
                const current = host.current(name);
                host.assertStorageReady();
                return {
                  source: current?.source,
                  sha256: current?.sha256,
                  ready: current?.storageReady?.(),
                  elected: host.get<ObjectStore>("object-store@1") === store,
                  order: host
                    .instances()
                    .map((i) => i.name)
                    .filter((n) => n === name || n === "fake-storage-user"),
                };
              }
              case "write":
                return (
                  await store.put(key, new TextEncoder().encode("shared storage"), {
                    contentType: "text/plain",
                  })
                ).size;
              case "uri":
                return store.uri?.(key);
              case "read": {
                const item = await store.get(key, { range: { start: 7, end: 13 } });
                return item && new Response(item.body).text();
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

import type { KernelConfig } from "../../config/schema.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { KernelLogger } from "../../log.js";
import type { BrokeredEndpointPin } from "../../net/private-endpoint-preflight.js";
import type { ExtensionAdminOps } from "../admin-ops.js";
import type { ExtraManifestTraces, MergedBootstrapManifest } from "../bootstrap-extra.js";
import type { ExtensionInstalls } from "../installs.js";
import type { ExtensionRegistry } from "../registry.js";
import type { BootstrapEntryResult } from "./types.js";

/**
 * Live adapter exposing `BootstrapService` dependencies and cross-module methods to submodules.
 * `db` and `config()` read live values so `@Transactional` contexts stay active, and cross-method
 * calls route through `BootstrapService` so `@Transactional` boundaries and `vi.spyOn` seams hold.
 */
export interface BootstrapContext {
  readonly db: KernelSchemaDb;
  readonly locks: LockService;
  readonly installs: ExtensionInstalls;
  readonly ops: ExtensionAdminOps;
  readonly outbox: Pick<OutboxService, "add" | "addMany">;
  readonly registry: ExtensionRegistry;
  readonly log: KernelLogger;
  readonly lockTtlMs: number;
  readonly brokeredPins: readonly BrokeredEndpointPin[];

  config(): KernelConfig;
  extraManifestTraces(): Promise<ExtraManifestTraces>;
  recordStarted(manifestSha256: string, extraPlugins: string[]): Promise<void>;
  recordDone(
    manifestSha256: string,
    extraSha256: string | null,
    results: BootstrapEntryResult[],
  ): Promise<void>;
  markBuiltin(name: string, builtin: boolean): Promise<void>;
  demoted(itemIds: string[]): Promise<void>;
  clearRemoved(manifest: MergedBootstrapManifest): Promise<BootstrapEntryResult[]>;
}

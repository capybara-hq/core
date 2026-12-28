import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { KernelIsolationTestSeams } from "../../lifecycle/tokens.js";
import type { NewRevisionGrant, RevisionGrant, RevisionIdentity } from "./types.js";

/**
 * Live adapter exposing `ExtensionRevisionGrants` dependencies and cross-module methods to
 * submodules. Cross-method calls route through `this` on the service instance so `@Transactional`
 * boundaries and `vi.spyOn` test seams keep working identically.
 */
export interface ExtensionRevisionGrantsHost {
  readonly db: KernelSchemaDb;
  readonly outbox: Pick<OutboxService, "add">;
  readonly appOptions: KernelIsolationTestSeams | undefined;

  get(revision: RevisionIdentity): Promise<RevisionGrant | undefined>;
  recordReporting(
    input: NewRevisionGrant,
    internal?: { superseding?: boolean },
  ): Promise<{ grant: RevisionGrant; created: boolean }>;
}

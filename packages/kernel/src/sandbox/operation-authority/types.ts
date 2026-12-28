import type { OperationRules, PermissionProfile } from "@capybara-hq/plugin-sdk";
import type {
  PermissionProfileStore,
  PermissionRoot,
} from "../../conversations/permission-profile-store.js";
import type { LiveDelegation } from "../../devices/live-delegation.js";
import type { ProjectWriteAuthority } from "../../devices/project-confirmation.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { NetworkGrants } from "../network-grants.js";
import type { ExecutionGrants } from "../operation-authority-types.js";
import type { OperationRulesService } from "../operation-rules.js";
import type { PermissionAuthorityEpochStore } from "../permission-authority-epochs.js";
import type { PermissionAuthorityLock } from "../permission-authority-lock.js";
import type { PermissionAvailabilityCause } from "../permission-availability.js";
import type { PermissionCallGrants } from "../permission-call-grants.js";
import type { PermissionCallRef, PermissionReviewSnapshot } from "../permission-call-types.js";
import type { PermissionConfigPublication } from "../permission-config-publication.js";
import type { PermissionFacts } from "../permission-facts.js";
import type { SandboxUseContext } from "../use-context.js";

export type SandboxAuthorityOperation =
  | "exec"
  | "readFile"
  | "writeFile"
  | "stat"
  | "list"
  | "scan"
  | "backgroundStart";

export interface BrowseContext {
  orgId: string;
  deviceId: string;
  accountId: string;
}

export interface SnapshotOptions {
  projectUsable?: true;
  crossing?: "site-access" | "widening";
  admission?: true;
}

/**
 * A device state for which the recorded context carries no scope and admission refuses. An
 * `unsupported` state carries its cause, from which admission renders the model's text (R9); the
 * recorded context keeps only the state and the reason.
 */
export type WithheldScope =
  | { state: "unsupported"; reason: string; cause: PermissionAvailabilityCause }
  | { state: "unprobed"; reason: string };

export interface BaseScopeInput {
  accountId: string;
  effectiveProfile: PermissionProfile;
  orgId: string;
  deviceId: string;
  root: PermissionRoot;
  holderConversationId: string;
  runId: string | undefined;
  /** A kernel read of the bound project: its root as the working root it becomes once read. */
  projectUsable?: true;
  admission?: true;
}

export type ReadDeviceFacts = Awaited<ReturnType<PermissionFacts["readDevice"]>>;

export type AdmissionGrant = NonNullable<
  Awaited<ReturnType<PermissionCallGrants["findForAdmission"]>>
>;

export interface BaseScope {
  policy: ReadDeviceFacts["policy"];
  description: ReadDeviceFacts["description"];
  workingRoot: string;
  projectRoot: string | null;
  projectWriteAuthority: ProjectWriteAuthority | undefined;
  rules: OperationRules | null;
  delegation: LiveDelegation | undefined;
  grant: ExecutionGrants | undefined;
  grantHosts: string[];
  sandbox: ReadDeviceFacts["sandbox"];
  hostCeiling: ReadDeviceFacts["hostCeiling"];
  hostRefusal: ReadDeviceFacts["hostRefusal"];
}

/**
 * Live adapter exposing `SandboxOperationAuthority` dependencies and spied/transactional seams to
 * submodules. Cross-method calls route through `this` on the service instance so `@Transactional`
 * boundaries and `vi.spyOn` test seams keep working identically.
 */
export interface OperationAuthorityHost {
  readonly callGrants: PermissionCallGrants;
  readonly publication: PermissionConfigPublication;
  readonly db: KernelDb;
  readonly txHost: TransactionHost;
  readonly profiles: PermissionProfileStore;
  readonly facts: PermissionFacts;
  readonly grants: NetworkGrants;
  readonly locks: PermissionAuthorityLock;
  readonly epochs: PermissionAuthorityEpochStore;
  readonly rules: OperationRulesService;

  isActiveMember(orgId: string, accountId: string): Promise<boolean>;
  subjectFor(ctx: SandboxUseContext): Promise<{
    orgId: string;
    deviceId: string;
    rootConversationId: string;
  }>;
  snapshot(
    ctx: SandboxUseContext,
    call: PermissionCallRef,
    signal: AbortSignal,
    captureGrant?: (grant: ExecutionGrants | undefined) => void,
    opts?: SnapshotOptions,
  ): Promise<PermissionReviewSnapshot>;
}

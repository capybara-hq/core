import { Inject, Injectable } from "@nestjs/common";
import type { PermissionContextV2 } from "../conversations/events.js";
import { PermissionProfileStore } from "../conversations/permission-profile-store.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  TransactionHost,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { KernelReadMethod, KernelReadTarget } from "./kernel-read.js";
import { NetworkGrants } from "./network-grants.js";
import {
  checkActiveMember,
  readAuthoritySnapshot,
  readPreviewLocked,
  readSubjectFor,
  readWorkingRootFor,
} from "./operation-authority/base-scope.js";
import {
  resolveBrowseScope,
  resolveKernelReadScope,
} from "./operation-authority/browse-and-read.js";
import { readPermissionContextLocked } from "./operation-authority/context.js";
import { resolveInvocationAdmission } from "./operation-authority/invocation.js";
import { buildOperationScope } from "./operation-authority/rules.js";
import type {
  BrowseContext,
  OperationAuthorityHost,
  SandboxAuthorityOperation,
  SnapshotOptions,
} from "./operation-authority/types.js";
import type { ExecutionGrants } from "./operation-authority-types.js";
import { OperationRulesService } from "./operation-rules.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionCallGrants } from "./permission-call-grants.js";
import type { PermissionCallRef, PermissionReviewSnapshot } from "./permission-call-types.js";
import { PermissionConfigPublication } from "./permission-config-publication.js";
import type { PermissionContextSubject } from "./permission-context-types.js";
import { PermissionFacts } from "./permission-facts.js";
import type { SandboxUseContext } from "./use-context.js";

export { operationRulesFor } from "./operation-authority/rules.js";
export type { SandboxAuthorityOperation } from "./operation-authority/types.js";

@Injectable()
export class SandboxOperationAuthority {
  constructor(
    @Inject(PermissionCallGrants) private readonly callGrants: PermissionCallGrants,
    @Inject(PermissionConfigPublication) private readonly publication: PermissionConfigPublication,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionProfileStore) private readonly profiles: PermissionProfileStore,
    @Inject(PermissionFacts) private readonly facts: PermissionFacts,
    @Inject(NetworkGrants) private readonly grants: NetworkGrants,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
    @Inject(OperationRulesService) private readonly rules: OperationRulesService,
  ) {}

  /** Live adapter for submodules; reads dependencies lazily and routes seams through `this`. */
  private host(): OperationAuthorityHost {
    const self = this;
    return {
      get callGrants() {
        return self.callGrants;
      },
      get publication() {
        return self.publication;
      },
      get db() {
        return self.db;
      },
      get txHost() {
        return self.txHost;
      },
      get profiles() {
        return self.profiles;
      },
      get facts() {
        return self.facts;
      },
      get grants() {
        return self.grants;
      },
      get locks() {
        return self.locks;
      },
      get epochs() {
        return self.epochs;
      },
      get rules() {
        return self.rules;
      },
      isActiveMember: (orgId, accountId) => self.isActiveMember(orgId, accountId),
      subjectFor: (ctx) => self.subjectFor(ctx),
      snapshot: (ctx, call, signal, captureGrant, opts) =>
        self.snapshot(ctx, call, signal, captureGrant, opts),
    };
  }

  /**
   * Owner project browsing has no conversation, profile, or fabricated root identity. Its read
   * root is the provider's reported home, else the workspace (the picker's base); `narrow`
   * (absolute, normalized paths, e.g. a project root) replaces it. What the device answers inside
   * a root is its rule: reads are machine-wide on a device with an owner, the whole instance on
   * one without (device model simplification design, §6.2; core#1543), so the kernel narrows
   * nothing and a refusal is the device's own.
   */
  @Transactional()
  async resolveBrowse(
    ctx: BrowseContext,
    signal: AbortSignal,
    narrow?: { readRoots: readonly string[] },
  ) {
    return this.resolveBrowseAdmission(ctx, signal, narrow);
  }

  /** {@link resolveBrowse}, with whether the device has an owner (what its intent binds). */
  @Transactional()
  async resolveBrowseAdmission(
    ctx: BrowseContext,
    signal: AbortSignal,
    narrow?: { readRoots: readonly string[] },
  ) {
    return resolveBrowseScope(this.host(), ctx, signal, narrow);
  }

  /**
   * The one actor liveness predicate of owner browsing, the recorded permission context and the
   * managed device context writer: an active account that is still a member of a live org.
   */
  async isActiveMember(orgId: string, accountId: string): Promise<boolean> {
    return checkActiveMember(this.db, orgId, accountId);
  }

  async subjectFor(ctx: SandboxUseContext) {
    return readSubjectFor(this.profiles, ctx);
  }

  async previewCall(
    ctx: SandboxUseContext,
    call: PermissionCallRef,
    signal: AbortSignal,
    crossing?: "site-access" | "widening",
  ): Promise<PermissionReviewSnapshot> {
    const subject = await this.subjectFor(ctx);
    return withTransactionFencePrelude(
      () => this.locks.acquire(subject, { kind: "admit" }),
      () => this.previewLocked(ctx, call, signal, crossing),
    );
  }

  @Transactional()
  private async previewLocked(
    ctx: SandboxUseContext,
    call: PermissionCallRef,
    signal: AbortSignal,
    crossing?: "site-access" | "widening",
  ): Promise<PermissionReviewSnapshot> {
    return readPreviewLocked(this.host(), ctx, call, signal, crossing);
  }

  @Transactional()
  async resolve(ctx: SandboxUseContext, operation: SandboxAuthorityOperation, signal: AbortSignal) {
    const f = await this.snapshot(
      ctx,
      { runId: ctx.actor.runId ?? "", callId: "" },
      signal,
      undefined,
      { admission: true },
    );
    return buildOperationScope(ctx, operation, f);
  }

  @Transactional()
  async resolveInvocation(
    ctx: SandboxUseContext,
    operation: SandboxAuthorityOperation,
    call: PermissionCallRef,
    signal: AbortSignal,
  ) {
    return resolveInvocationAdmission(this.host(), ctx, operation, call, signal);
  }

  /**
   * The scope of one kernel read (permission activation L2): the conversation's profile scope from
   * the same authority snapshot admission reads, intersected with the one path the read may reach
   * (`kernelReadCovering`). By purpose:
   * - `project_root` (Hook 1): the bound project as the working root it becomes once read (the
   *   review's fallbacks apply: a root outside the mode or above the home is refused); the root's
   *   `stat`, `AGENTS.md`, `.agents/skills/**`.
   * - `write_base` (streaming tool input spec §4.1): the working root admission decides for a tool
   *   call; `stat` and `readFile` of exactly the one path, which must lie strictly inside that
   *   working root, never the root itself (a path a `Write` reaches only by escalation gets no
   *   base).
   * - `git_root` (a device with an owner only, whose reads are machine-wide): `stat` of
   *   `<ancestor>/.git` of its directory, which may lie outside the working root.
   * The restricted `KERNEL_READ_PROFILE` whenever the runtime enforces it (the runtime then
   * enforces the read root, symlinks included); the conversation's admitted Full access only on an
   * isolated Full-only runtime; a host machine without restricted enforcement throws
   * `KernelReadUnsupported` (`kernelReadRoute`). No write roots, no hosts, never a per-call grant.
   * Called under the run's claim only (the intents check its run state).
   */
  @Transactional()
  async resolveKernelRead(
    ctx: SandboxUseContext,
    read: KernelReadTarget,
    method: KernelReadMethod,
    path: string,
    signal: AbortSignal,
  ) {
    return resolveKernelReadScope(this.host(), ctx, read, method, path, signal);
  }

  @Transactional({ propagation: "mandatory" })
  private async snapshot(
    ctx: SandboxUseContext,
    call: PermissionCallRef,
    signal: AbortSignal,
    captureGrant?: (grant: ExecutionGrants | undefined) => void,
    opts: SnapshotOptions = {},
  ): Promise<PermissionReviewSnapshot> {
    return readAuthoritySnapshot(this.host(), ctx, call, signal, captureGrant, opts);
  }

  /**
   * The base working root of the calling conversation's tree on `deviceId` (see
   * `OperationRulesService.workingPlace`): read without locks as a managed operation's held
   * evidence, and again under the complete authority subject by the managed device context
   * writer, which compares the two. Throws `conflict` when the project binding no longer matches
   * the device.
   */
  async workingRootFor(input: {
    orgId: string;
    deviceId: string;
    conversationId: string;
  }): Promise<string> {
    return readWorkingRootFor(this.profiles, this.rules, input);
  }

  /**
   * The recorded permission context of a run's next request (B1): the same base facts admission
   * reads, projected without any call, operation, grant expansion or provider effect. The caller
   * already holds the complete authority subject (platform, org, device when selected, root) in
   * this transaction; a subject those locks do not cover throws `PermissionContextSubjectChanged`.
   * A missing or inaccessible actor, root or run throws (no request is sent); a device this actor
   * cannot use is the logged access refusal; device states admission refuses are unsupported or
   * unprobed contexts without a scope.
   */
  @Transactional({ propagation: "mandatory" })
  async readContextLocked(
    input: PermissionContextSubject,
    signal: AbortSignal,
  ): Promise<PermissionContextV2> {
    return readPermissionContextLocked(this.host(), input, signal);
  }
}
